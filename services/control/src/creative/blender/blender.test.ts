import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  blenderLensMmToThreeFov,
  blenderToThree,
  sampleDollFrames,
  sampleShotCameraFrames,
  threeCameraToBlender,
  threeFacingToBlenderRotZ,
  threeFovToBlenderLensMm,
  threeToBlender,
} from './coords';
import { validateBlenderScript } from './guard';
import { probeBlender } from './probe';
import { execBlenderPython, runBlenderBuild } from './runner';
import { buildPlaceBlenderScene } from './service';
import { ApiFailure } from '../../api/errors';
import { Database } from '../../db/database';
import { applyMigrations } from '../../db/migrate';
import { applyOps, emptyDocument } from '../world';
import type { CreativeDocument } from '../world';
import pg from 'pg';

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));

describe('PRD 51 Batch 1 · Blender coords, guard & real build', () => {
  it('converts Three.js Y-up <-> Blender Z-up coordinates, facing & FOV accurately', () => {
    expect(threeToBlender([1, 2, 3])).toEqual([1, -3, 2]);
    expect(blenderToThree(threeToBlender([1.5, 4.2, -7.8]))).toEqual([1.5, 4.2, -7.8]);
    expect(threeFacingToBlenderRotZ(0)).toBeCloseTo(0, 6);
    expect(threeFacingToBlenderRotZ(90)).toBeCloseTo(-Math.PI / 2, 6);

    // PRD 51 §2 示例：垂直 60°、16:9 对应约 17.54 mm
    const lens60 = threeFovToBlenderLensMm(60, 16 / 9);
    expect(lens60).toBeCloseTo(17.54, 1);
    expect(blenderLensMmToThreeFov(lens60, 16 / 9)).toBeCloseTo(60, 4);

    // 相机朝向 + 正俯视奇异角不崩溃且保持正交基
    const cam = threeCameraToBlender([0, 2, 5], [0, 1, 0], 45);
    expect(cam.location).toEqual([0, -5, 2]);
    const topDown = threeCameraToBlender([0, 10, 0], [0, 0, 0], 50);
    expect(topDown.location).toEqual([0, -0, 10]);
    expect(topDown.lensMm).toBeGreaterThan(15);
  });

  it('save_world / save_stage 局部改地点时不丢已有 place.blenderScene', () => {
    const document = emptyDocument('测试');
    const placeId = 'place-blender';
    const scene = {
      blendFileId: 'a'.repeat(40),
      previewGlbFileId: 'b'.repeat(40),
      scriptFileId: 'c'.repeat(40),
      checkFileId: 'd'.repeat(40),
      version: 3,
      baseVersion: 2,
      updatedAt: '2026-12-14T00:00:00.000Z',
      sourcePolyCount: 999,
      previewPolyCount: 500,
      bounds: { min: [0, 0, 0] as [number, number, number], max: [2, 3, 4] as [number, number, number] },
      previewMaxBytes: 16 * 1024 * 1024,
      previewBytes: 1234,
    };
    document.entities.push({
      id: placeId,
      kind: 'place',
      name: '带原件的房间',
      aliases: [],
      origin: { basis: 'author', by: 'user' },
      status: 'accepted',
      workRefs: [],
      place: {
        level: 'room',
        parentId: null,
        geo: null,
        geoCertainty: 'unlocated',
        connects: [],
        room: { outline: [[-2, -2], [2, -2], [2, 2], [-2, 2]], height: 3, origin: null, heading: 0 },
        blenderScene: scene,
      },
    });

    const partial = applyOps(
      document,
      [
        {
          op: 'entity.update',
          id: placeId,
          // save_world 只带局部 place，不带 blenderScene
          patch: {
            place: {
              level: 'room',
              parentId: null,
              geo: null,
              geoCertainty: 'unlocated',
              connects: [],
              room: { outline: [[-3, -3], [3, -3], [3, 3], [-3, 3]], height: 3.2, origin: null, heading: 0 },
            },
          },
        },
      ],
      { actor: 'user' },
    ).next;
    expect(partial.entities[0]?.place?.blenderScene).toEqual(scene);

    const staged = applyOps(
      partial,
      [
        {
          op: 'place.room.set',
          placeId,
          room: { outline: [[-4, -4], [4, -4], [4, 4], [-4, 4]], height: 2.8, origin: null, heading: 0 },
        },
      ],
      { actor: 'user' },
    ).next;
    expect(staged.entities[0]?.place?.blenderScene).toEqual(scene);
  });

  it('allows clean bpy/bmesh scripts and blocks forbidden modules/builtins/bpy.ops', async () => {
    await expect(
      validateBlenderScript(`
import bpy, bmesh, math
bpy.context.scene.unit_settings.system = 'METRIC'
bpy.ops.mesh.primitive_cube_add(size=2, location=(0, 0, 1))
mesh = bpy.data.meshes.new("Extra")
obj = bpy.data.objects.new("Extra", mesh)
bpy.context.scene.collection.objects.link(obj)
values = []
values.append(1)
`),
    ).resolves.toBeUndefined();

    await expect(validateBlenderScript(`import subprocess\nsubprocess.run(['id'])`)).rejects.toThrow(/不允许导入模块/);
    await expect(validateBlenderScript(`import os\nos.system('ls')`)).rejects.toThrow(/不允许导入模块/);
    await expect(validateBlenderScript(`open('/etc/passwd').read()`)).rejects.toThrow(/危险内置/);
    await expect(validateBlenderScript(`import bpy\nbpy.ops.wm.save_as_mainfile(filepath='/tmp/x.blend')`)).rejects.toThrow(/不允许/);
    await expect(validateBlenderScript(`import bpy as b\nb.ops.wm.quit_blender()`)).rejects.toThrow(/不允许/);
    await expect(validateBlenderScript(`from bpy import ops\nops.wm.quit_blender()`)).rejects.toThrow(/不允许/);
    await expect(validateBlenderScript(`import bpy\no = bpy.ops\no.render.render()`)).rejects.toThrow(/不允许/);
    await expect(validateBlenderScript(`import bpy\nbpy.ops.image.open(filepath='/tmp/x.png')`)).rejects.toThrow(/不允许/);
    await expect(validateBlenderScript(`import bpy\nbpy.data.libraries.load('/tmp/x.blend')`)).rejects.toThrow(/受限属性|不允许/);
    await expect(validateBlenderScript(`import bpy\nprint(bpy.context.preferences.filepaths)`)).rejects.toThrow(/不允许/);
    await expect(validateBlenderScript(`x = ().__class__.__bases__[0].__subclasses__()`)).rejects.toThrow(/受限属性/);
    await expect(validateBlenderScript(`x = __builtins__['__import__']('os')`)).rejects.toThrow(/双下划线|危险/);
  });

  it(
    'runs real headless Blender: create -> edit dual-track (.blend + preview.glb + check.jpg) and rejects over-budget proxy',
    async () => {
      const { status } = await probeBlender(true);
      if (!status.available) {
        console.warn('Skipping real Blender test: Blender not installed:', status.reason);
        return;
      }

      // 1) create: 建一个带门窗与标志性弧顶的博物馆大厅模型
      const createScript = `
import bpy, math

# 地面 12m x 8m
bpy.ops.mesh.primitive_cube_add(size=1, location=(0, 0, -0.1))
floor = bpy.context.active_object
floor.name = "Hall_Floor"
floor.scale = (12.0, 8.0, 0.2)

# 银白流线弧形拱顶（柱体模拟）
bpy.ops.mesh.primitive_cylinder_add(vertices=48, radius=4.2, depth=11.0, location=(0, 0, 4.2), rotation=(0, math.radians(90), 0))
roof = bpy.context.active_object
roof.name = "Wave_Roof"
mat = bpy.data.materials.new("SilverMetal")
mat.use_nodes = True
bsdf = mat.node_tree.nodes.get("Principled BSDF")
if bsdf:
    bsdf.inputs["Base Color"].default_value = (0.82, 0.88, 0.94, 1.0)
    bsdf.inputs["Metallic"].default_value = 0.65
    bsdf.inputs["Roughness"].default_value = 0.28
roof.data.materials.append(mat)

# 不对称门框（验收锚点）
bpy.ops.mesh.primitive_cube_add(size=1, location=(-3.5, 3.8, 1.4))
door = bpy.context.active_object
door.name = "Asymmetric_Door"
door.scale = (1.6, 0.25, 2.8)
`;
      const created = await runBlenderBuild({ mode: 'create', script: createScript });
      expect(created.blendBytes.byteLength).toBeGreaterThan(20_000);
      expect(created.previewGlbBytes.byteLength).toBeGreaterThan(1_000);
      expect(created.checkJpgBytes.byteLength).toBeGreaterThan(2_000);
      expect(created.sourcePolyCount).toBeGreaterThan(50);
      expect(created.previewPolyCount).toBeGreaterThan(50);
      expect(created.bounds.max[0] - created.bounds.min[0]).toBeGreaterThan(8);

      // 2) edit: 增量添加一个悬吊鲸鲨体块，确认未编辑物体仍在（总面数增长）
      const editScript = `
import bpy
assert bpy.data.objects.get("Hall_Floor") is not None, "Hall_Floor must be preserved"
assert bpy.data.objects.get("Wave_Roof") is not None, "Wave_Roof must be preserved"
bpy.ops.mesh.primitive_uv_sphere_add(segments=32, ring_count=16, radius=1.2, location=(0, 0, 3.2))
whale = bpy.context.active_object
whale.name = "Whale_Shark"
whale.scale = (3.8, 1.0, 0.85)
`;
      const edited = await runBlenderBuild({
        mode: 'edit',
        baseBlendBytes: created.blendBytes,
        script: editScript,
      });
      expect(edited.sourcePolyCount).toBeGreaterThan(created.sourcePolyCount);
      expect(edited.previewGlbBytes.byteLength).toBeGreaterThan(created.previewGlbBytes.byteLength);

      // 3) 超预算上限拒绝发布（不破坏前面已产出数据）
      await expect(
        runBlenderBuild({
          mode: 'create',
          script: createScript,
          previewMaxBytes: 1024, // 刻意压低到 1 KiB 触发超限
        }),
      ).rejects.toThrow(/超过上限|PREVIEW_TOO_LARGE/);

      // 4) Batch 2 真实渲染测试：用刚生成的全精度 .blend + 走位人偶 + 运镜关键帧渲染 1s 24fps 视频与单帧校验图
      const workDir = await mkdtemp(join(tmpdir(), 'reinlab-blender-test-render-'));
      try {
        const blendPath = join(workDir, 'scene.blend');
        const specPath = join(workDir, 'spec.json');
        const outDir = join(workDir, 'out');
        await writeFile(blendPath, edited.blendBytes);

        const camFrames = sampleShotCameraFrames(
          { eye: [-4.5, 1.7, 4.5], target: [0, 2.2, 0], fov: 48, end: { eye: [-2.0, 2.1, 3.5], target: [0, 2.8, 0] } },
          1, // 1 秒 = 24 帧，快速真实验证
          null,
          24,
          16 / 9,
        );
        const dollFrames = sampleDollFrames({ at: [-1.5, 0, 2.0], to: [0.5, 0, 0.5], facing: 15, ownsRootMotion: false }, 1, 24);
        expect(camFrames).toHaveLength(24);
        expect(dollFrames).toHaveLength(24);

        await writeFile(
          specPath,
          JSON.stringify({
            engine: 'eevee',
            output: 'video',
            fps: 24,
            width: 640,
            height: 360,
            samples: 4,
            cameraFrames: camFrames,
            cast: [
              {
                name: 'LinXi',
                heightM: 1.68,
                color: [0.12, 0.25, 0.42],
                pose: 'walk',
                motion: { kind: 'mannequin' },
                frames: dollFrames,
              },
            ],
          }),
          'utf8',
        );

        const { bin } = await probeBlender();
        const r = await execBlenderPython({
          bin: bin!,
          driverScript: join(HERE, 'render_shot.py'),
          driverArgs: ['--blend', blendPath, '--spec', specPath, '--out-dir', outDir],
          workDir,
          timeoutMs: 90_000,
        });
        expect(r.exitCode).toBe(0);
        const poster = await stat(join(outDir, 'frames', 'f_0001.jpg'));
        const last = await stat(join(outDir, 'frames', 'f_0024.jpg'));
        expect(poster.size).toBeGreaterThan(2_000);
        expect(last.size).toBeGreaterThan(2_000);

        const mp4Path = join(outDir, 'previz.mp4');
        await execFileAsync('ffmpeg', [
          '-y',
          '-framerate',
          '24',
          '-i',
          join(outDir, 'frames', 'f_%04d.jpg'),
          '-c:v',
          'libx264',
          '-pix_fmt',
          'yuv420p',
          mp4Path,
        ]);
        const mp4Stat = await stat(mp4Path);
        expect(mp4Stat.size).toBeGreaterThan(5_000);
      } finally {
        await rm(workDir, { recursive: true, force: true });
      }
    },
    120_000,
  );
});


describe('PRD 51 Batch 1 · 发布版本冲突与失败保留旧版', () => {
  const admin = new pg.Pool({
    connectionString: process.env.TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55432/reinlab_test',
    max: 2,
  });
  const pool = new pg.Pool({
    connectionString: process.env.TEST_DATABASE_URL_APP ?? 'postgres://reinlab_app@127.0.0.1:55432/reinlab_test',
    max: 2,
  });
  const account = randomUUID();
  const dossier = randomUUID();
  const placeId = randomUUID();
  const priorBlendId = 'a'.repeat(40);
  let db: Database | null = null;
  let assetsDir = '';
  let priorDir = '';

  beforeAll(async () => {
    try {
      await admin.query('select 1');
    } catch {
      console.warn('Skipping Blender publish DB test: PostgreSQL not available.');
      return;
    }
    await applyMigrations(admin, resolve('infra/supabase/migrations'));
    assetsDir = await mkdtemp(join(tmpdir(), 'reinlab-blender-assets-'));
    priorDir = process.env.REINLAB_CREATIVE_ASSETS ?? '';
    process.env.REINLAB_CREATIVE_ASSETS = assetsDir;
    db = new Database(pool);
    await admin.query("insert into account(id,display_name) values($1,'BlenderTest')", [account]);
    await admin.query(
      "insert into dossier(id,account_id,bench,title,workspace_path) values($1::uuid,$2,'creative','Blender 测试',$3)",
      [dossier, account, `/data/dossiers/${dossier}`],
    );

    const document = emptyDocument('Blender 测试');
    document.entities.push({
      id: placeId,
      kind: 'place',
      name: '测试大厅',
      aliases: [],
      origin: { basis: 'author', by: 'user' },
      status: 'accepted',
      workRefs: [],
      place: {
        level: 'room',
        parentId: null,
        geo: null,
        geoCertainty: 'unlocated',
        connects: [],
        room: { outline: [[-4, -4], [4, -4], [4, 4], [-4, 4]], height: 3, origin: null, heading: 0 },
        blenderScene: {
          blendFileId: priorBlendId,
          previewGlbFileId: 'b'.repeat(40),
          scriptFileId: 'c'.repeat(40),
          checkFileId: 'd'.repeat(40),
          version: 1,
          baseVersion: 0,
          updatedAt: new Date().toISOString(),
          sourcePolyCount: 120,
          previewPolyCount: 100,
          bounds: { min: [-4, 0, -4], max: [4, 3, 4] },
          previewMaxBytes: 16 * 1024 * 1024,
          previewBytes: 5000,
        },
      },
    });
    await admin.query(
      'insert into creative_world(account_id,dossier_id,revision,document) values($1,$2,3,$3::jsonb)',
      [account, dossier, JSON.stringify(document)],
    );
    await mkdir(join(assetsDir, account, dossier), { recursive: true });
    const blendBytes = Buffer.from('BLENDER-v300-test');
    await writeFile(join(assetsDir, account, dossier, `${priorBlendId}.bin`), blendBytes);
    await admin.query(
      `insert into creative_image_file(account_id,dossier_id,file_id,mime,bytes,width,height)
       values($1,$2,$3,'application/octet-stream',$4,null,null)`,
      [account, dossier, priorBlendId, blendBytes.byteLength],
    );
  }, 60_000);

  afterAll(async () => {
    if (assetsDir) {
      if (priorDir) process.env.REINLAB_CREATIVE_ASSETS = priorDir;
      else delete process.env.REINLAB_CREATIVE_ASSETS;
      await rm(assetsDir, { recursive: true, force: true }).catch(() => undefined);
    }
    if (db) {
      await admin.query('delete from account where id=$1', [account]).catch(() => undefined);
    }
    await admin.end().catch(() => undefined);
    await pool.end().catch(() => undefined);
  }, 30_000);

  const currentDocument = async (): Promise<CreativeDocument> => {
    const row = (
      await admin.query<{ document: CreativeDocument }>(
        'select document from creative_world where account_id=$1 and dossier_id=$2',
        [account, dossier],
      )
    ).rows[0];
    return row!.document;
  };

  const fakeBuild = () => ({
    blendBytes: new Uint8Array(Buffer.from('BLENDER-v300-fake')),
    previewGlbBytes: new Uint8Array(Buffer.from('glTF-fake-preview')),
    checkJpgBytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]),
    sourcePolyCount: 42,
    previewPolyCount: 30,
    previewBytes: 18,
    bounds: { min: [-1, 0, -1] as [number, number, number], max: [1, 2, 1] as [number, number, number] },
    engine: 'BLENDER_EEVEE',
  });

  it('expectedVersion 过期回 409，且不启动 Blender、不覆盖旧版', async () => {
    if (!db) return;
    let called = 0;
    await expect(
      buildPlaceBlenderScene(
        { db, runBuild: async () => { called += 1; throw new Error('should not run'); } },
        { account, dossier, placeId, mode: 'edit', expectedVersion: 0, script: 'import bpy' },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'BLENDER_VERSION_CONFLICT' });
    expect(called).toBe(0);
    const doc = await currentDocument();
    expect(doc.entities.find((e) => e.id === placeId)?.place?.blenderScene?.version).toBe(1);
  });

  it('create 遇到已有场景回 409（即使 expectedVersion 写成当前版本）', async () => {
    if (!db) return;
    await expect(
      buildPlaceBlenderScene(
        { db, runBuild: async () => fakeBuild() },
        { account, dossier, placeId, mode: 'create', expectedVersion: 1, script: 'import bpy' },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'BLENDER_VERSION_CONFLICT' });
    const doc = await currentDocument();
    expect(doc.entities.find((e) => e.id === placeId)?.place?.blenderScene?.blendFileId).toBe(priorBlendId);
  });

  it('超预算/执行失败保留上一版指针与统计；成功后版本 +1 并派生 URL', async () => {
    if (!db) return;
    await expect(
      buildPlaceBlenderScene(
        { db, runBuild: async () => { throw new ApiFailure('PREVIEW_TOO_LARGE', 422, '代理超限'); } },
        { account, dossier, placeId, mode: 'edit', expectedVersion: 1, script: 'import bpy' },
      ),
    ).rejects.toMatchObject({ status: 422, code: 'PREVIEW_TOO_LARGE' });

    let doc = await currentDocument();
    let scene = doc.entities.find((e) => e.id === placeId)?.place?.blenderScene;
    expect(scene?.version).toBe(1);
    expect(scene?.blendFileId).toBe(priorBlendId);
    expect(scene?.sourcePolyCount).toBe(120);

    const result = await buildPlaceBlenderScene(
      { db, runBuild: async () => fakeBuild() },
      { account, dossier, placeId, mode: 'edit', expectedVersion: 1, script: 'import bpy\n# edit' },
    );
    expect(result.blenderScene.version).toBe(2);
    expect(result.blenderScene.baseVersion).toBe(1);
    expect(result.blenderScene.previewGlbUrl).toMatch(/^\/v1\/creative\/assets\/files\//);
    expect(result.blenderScene.checkUrl).toMatch(/^\/v1\/creative\/assets\/files\//);
    expect(result.blenderScene.blendDownloadUrl).toBe(`/v1/creative/worlds/${dossier}/places/${placeId}/blender/download`);

    doc = await currentDocument();
    scene = doc.entities.find((e) => e.id === placeId)?.place?.blenderScene;
    expect(scene?.version).toBe(2);
    expect(scene?.sourcePolyCount).toBe(42);
    expect(scene?.previewPolyCount).toBe(30);
  }, 30_000);
});

describe('sampleShotCameraFrames · camera follow', () => {
  it('track 模式随人物位移同步平移，look 模式保持机位原地转向盯人', () => {
    const doll = { at: [0, 0, 0] as [number, number, number], to: [4, 0, -2] as [number, number, number], ownsRootMotion: false };
    const trackFrames = sampleShotCameraFrames(
      { eye: [0, 1.6, 3], target: [0, 1.3, 0], fov: 45, followEntityId: 'e1', followMode: 'track' },
      2,
      null,
      10,
      16 / 9,
      doll,
    );
    expect(trackFrames).toHaveLength(20);
    // t=0: Three [0, 1.6, 3] -> Blender [0, -3, 1.6]; t=1: Three [4, 1.6, 1] -> Blender [4, -1, 1.6]
    expect(trackFrames[0]!.location[0]).toBeCloseTo(0, 4);
    expect(trackFrames[0]!.location[1]).toBeCloseTo(-3, 4);
    expect(trackFrames[19]!.location[0]).toBeCloseTo(4, 4);
    expect(trackFrames[19]!.location[1]).toBeCloseTo(-1, 4);

    const lookFrames = sampleShotCameraFrames(
      { eye: [0, 1.6, 3], target: [0, 1.3, 0], fov: 45, followEntityId: 'e1', followMode: 'look' },
      2,
      null,
      10,
      16 / 9,
      doll,
    );
    // look 模式机位不动，但朝向随人物旋转（前向向量发生明显变化）
    expect(lookFrames[0]!.location).toEqual(lookFrames[19]!.location);
    const fwd = (f: typeof lookFrames[number]) => [-f.matrix3[0][2], -f.matrix3[1][2], -f.matrix3[2][2]] as const;
    const f0 = fwd(lookFrames[0]!), f1 = fwd(lookFrames[19]!);
    expect(f0[0] * f1[0] + f0[1] * f1[1] + f0[2] * f1[2]).toBeLessThan(0.85);
  });
});
