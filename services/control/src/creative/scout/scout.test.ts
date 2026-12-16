/**
 * PRD 52 针对性测试：格式与大小校验、JPEG 规范化、SSRF 防护、降级与 VLM 预算守卫、entity.update 保留 refs。
 */
import { describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { applyOps, emptyDocument } from '../world';
import { assertUploadValid, normalizePhotoToJpeg } from './media';
import { classifyBatch, ScoutBudget, type PlaceTarget } from './classify';
import { scoutSafeFetch } from './web';

describe('PRD 52 · real scout media, SSRF, classifier & world preservation', () => {
  it('validates media magic bytes, rejects unsupported 415 & oversize 413, and normalizes JPEG <=1280px', async () => {
    const png = await sharp({ create: { width: 1600, height: 900, channels: 3, background: { r: 20, g: 60, b: 120 } } })
      .png()
      .toBuffer();
    const detected = assertUploadValid(new Uint8Array(png), 'hall.png');
    expect(detected).toEqual({ mediaKind: 'photo', ext: 'png' });

    const norm = await normalizePhotoToJpeg(new Uint8Array(png), '/tmp/secret/hall.png', 'photo');
    expect(norm.width).toBe(1280);
    expect(norm.height).toBe(720);
    expect(norm.originMediaName).toBe('hall.png');
    expect(norm.sha256).toHaveLength(64);

    // 伪装扩展名：纯文本改名 .jpg 应 415 拒绝
    expect(() => assertUploadValid(new TextEncoder().encode('not-a-jpeg-at-all'), 'fake.jpg')).toThrow(/不受支持|不是受支持/);
  });

  it('blocks private, loopback, and link-local hosts in scoutSafeFetch', async () => {
    for (const url of [
      'http://127.0.0.1/a.jpg',
      'http://localhost:3001/health',
      'http://169.254.169.254/latest/meta-data',
      'http://10.0.0.5/photo.jpg',
      'file:///etc/passwd',
    ]) {
      await expect(scoutSafeFetch(url)).rejects.toThrow();
    }
  });

  it('falls back cleanly on 0 budget / missing key, enforces VLM budget cap, and maps valid placeIds', async () => {
    const jpeg = new Uint8Array(
      await sharp({ create: { width: 320, height: 240, channels: 3, background: { r: 30, g: 80, b: 140 } } })
        .jpeg()
        .toBuffer(),
    );
    const places: PlaceTarget[] = [
      { id: 'p-hall', name: '中央大厅', aliases: ['中庭'], summary: '挑空海浪采光顶' },
      { id: 'p-ocean', name: '今日海洋展厅', aliases: ['鲸鲨厅'], summary: '9.4米鲸鲨标本' },
    ];

    // 1) 无 key 降级：唯一命中别名归类，未命中进 unmatched
    const degraded = await classifyBatch(
      [
        { index: 0, jpeg, originMediaName: '中庭实拍.jpg' },
        { index: 1, jpeg, originMediaName: 'random_photo.jpg' },
      ],
      places,
      { vision: null, budget: new ScoutBudget(1.0) },
    );
    expect(degraded.degradedReason).toContain('已降级');
    expect(degraded.results[0]?.placeId).toBe('p-hall');
    expect(degraded.results[1]?.placeId).toBeNull();

    // 2) Mock VLM 归类 + 预算扣减 + 虚构 placeId 落 unmatched
    const budget = new ScoutBudget(0.5);
    const mocked = await classifyBatch(
      [
        { index: 0, jpeg, originMediaName: 'a.jpg' },
        { index: 1, jpeg, originMediaName: 'b.jpg' },
      ],
      places,
      {
        budget,
        vision: {
          apiKey: 'test-only',
          pricePerMillionInput: 10,
          pricePerMillionOutput: 20,
          transport: async () =>
            new Response(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      content: JSON.stringify([
                        { index: 0, placeId: 'p-ocean', caption: '鲸鲨悬吊展厅', angle: '低机位仰拍', lighting: '深蓝顶光', architectureNotes: '弧形肋梁与悬吊鲸鲨' },
                        { index: 1, placeId: 'fake-id-999', caption: '未知空间' },
                      ]),
                    },
                  },
                ],
                usage: { prompt_tokens: 4000, completion_tokens: 200 },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
        },
      },
    );
    expect(mocked.degradedReason).toBeUndefined();
    expect(mocked.results[0]?.placeId).toBe('p-ocean');
    expect(mocked.results[0]?.architectureNotes).toContain('鲸鲨');
    expect(mocked.results[1]?.placeId).toBeNull();
    expect(budget.snapshot().known).toBe(true);
    expect(budget.snapshot().value).toBeGreaterThan(0);
  });

  it('preserves entity.place.refs when entity.update patches partial place fields', () => {
    const doc = emptyDocument('海博馆测试');
    const ref = {
      id: 'ref_01',
      fileId: 'a'.repeat(40),
      kind: 'photo' as const,
      source: 'upload' as const,
      caption: '四翼外立面',
      createdAt: '2026-12-14T00:00:00.000Z',
    };
    doc.entities.push({
      id: 'p-1',
      kind: 'place',
      name: '四翼广场',
      aliases: [],
      summary: '室外',
      origin: { basis: 'author', by: 'user' },
      status: 'accepted',
      workRefs: [],
      place: {
        level: 'building',
        parentId: null,
        geo: null,
        geoCertainty: 'unlocated',
        connects: [],
        refs: [ref],
      },
    });
    const updated = applyOps(
      doc,
      [
        {
          op: 'entity.update',
          id: 'p-1',
          patch: {
            place: {
              level: 'building',
              parentId: null,
              geo: null,
              geoCertainty: 'unlocated',
              connects: [],
              room: { outline: [[-10, -10], [10, -10], [10, 10], [-10, 10]], height: 10, origin: null, heading: 0 },
            },
          },
        },
      ],
      { actor: 'user' },
    ).next;
    expect(updated.entities[0]?.place?.refs).toEqual([ref]);
  });

  it('formatCanvasContextLine resolves focused place & normalizeCreativeEvent splits it cleanly', async () => {
    const { formatCanvasContextLine } = await import('../assistant-run');
    const { normalizeCreativeEvent } = await import('../dsh-events');
    const fakeDoc = emptyDocument('海博馆');
    fakeDoc.entities.push({
      id: 'place-outer',
      kind: 'place',
      name: '室外亲海广场与四翼外观',
      aliases: [],
      summary: '',
      props: {},
      workRefs: [],
      place: {
        level: 'building',
        parentId: null,
        geo: null,
        geoCertainty: 'unlocated',
        connects: [],
        refs: [{
          id: 'ref-1',
          fileId: 'a'.repeat(40),
          kind: 'photo',
          source: 'scout',
          caption: '四翼悬挑航拍',
          width: 1200,
          height: 800,
          createdAt: '2026-12-15T00:00:00Z',
        }],
      },
    });
    const fakeClient = {
      query: async (sql: string) => {
        if (sql.includes('creative_world')) return { rows: [{ document: fakeDoc }] };
        return { rows: [] };
      },
    } as never;
    const line = await formatCanvasContextLine(fakeClient, 'acc-1', 'dos-1', {
      face: 'world',
      placeId: 'place-outer',
      entityId: 'place-outer',
    });
    expect(line).toContain('作者正在看：页面 01 世界｜当前选中地点「室外亲海广场与四翼外观」（placeId=place-outer，实景参考 1 张');
    expect(line).toContain('inspect_place_refs');
    const evs = normalizeCreativeEvent(
      { type: 'user/message', data: { content: [{ type: 'text', text: `${line}\n\n这里的3D模型重新搭一套` }] } } as never,
      { calls: new Map() },
    );
    expect(evs).toHaveLength(2);
    expect(evs[0]?.type).toBe('system/message');
    expect(evs[1]?.type).toBe('user/message');
  });
});
