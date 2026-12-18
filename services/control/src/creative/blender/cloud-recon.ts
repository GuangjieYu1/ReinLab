/**
 * 方案 B：云端 3D 视觉测绘先验管线（零本机 PyTorch / 权重安装）。
 * 按优先级自动尝试：
 * 1) 外部已传入的点云/重建 .glb（如 DSH Skill 自主寻源或用户上传）；
 * 2) 用户自配云端 3D 重建端点（REINLAB_CLOUD_3D_ENDPOINT）；
 * 3) 云端公开 GPU Space（Meta VGGT-Omega → Naver MASt3R，带可选 HF_TOKEN）。
 * 成功拿到 3D .glb 后，用本机无头 Blender 运行 vggt_blueprints.py 标定米制坐标并投影出
 * XY 总平面 / YZ 纵剖面 / XZ 横剖面三张 2m×2m 网格蓝图；任一环节不可用时返回 null，由调用方无缝回落方案 A。
 */

import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { resolveBlenderBin } from './probe';
import type { ResolvedSpaceType } from './runner';

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const BLUEPRINTS_SCRIPT = join(HERE, 'vggt_blueprints.py');

export type Cloud3DBlueprintResult = {
  source: string;
  surveyJson: string;
  blueprints: { mime: string; base64: string; caption: string }[];
};

async function readOptionalLocalKey(name: string): Promise<string | null> {
  try {
    const raw = await readFile(join(homedir(), '.config', 'reinlab', 'local.env'), 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const eq = t.indexOf('=');
      if (eq < 0) continue;
      if (t.slice(0, eq).trim() !== name) continue;
      let v = t.slice(eq + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      return v || null;
    }
  } catch {
    // ignore missing local.env
  }
  return null;
}

async function readGradioComplete(url: string, headers: Record<string, string>, timeoutMs: number): Promise<unknown[] | null> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) return null;
  const text = await res.text();
  let lastEvent = '';
  for (const line of text.split('\n')) {
    if (line.startsWith('event:')) lastEvent = line.slice(6).trim();
    if (line.startsWith('data:')) {
      const payload = line.slice(5).trim();
      if (lastEvent === 'error') return null;
      if (lastEvent === 'complete') {
        try {
          return JSON.parse(payload) as unknown[];
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

async function tryVggtOmegaSpace(base: string, resizedJpegs: Buffer[], hfToken: string | null): Promise<{ glb: Buffer; source: string } | null> {
  const headers: Record<string, string> = {};
  if (hfToken) headers.authorization = `Bearer ${hfToken}`;
  const form = new FormData();
  resizedJpegs.forEach((buf, i) => {
    form.append('files', new Blob([new Uint8Array(buf)], { type: 'image/jpeg' }), `view_${i + 1}.jpg`);
  });
  const upRes = await fetch(`${base}/gradio_api/upload`, { method: 'POST', headers, body: form, signal: AbortSignal.timeout(30_000) });
  if (!upRes.ok) return null;
  const uploaded = (await upRes.json()) as string[];
  const fileObjs = uploaded.map((p, i) => ({
    path: p,
    orig_name: `view_${i + 1}.jpg`,
    mime_type: 'image/jpeg',
    meta: { _type: 'gradio.FileData' },
  }));

  const jsonHeaders = { ...headers, 'content-type': 'application/json' };
  const p1 = await fetch(`${base}/gradio_api/call/update_gallery_on_upload`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ data: [null, fileObjs, 1] }),
    signal: AbortSignal.timeout(25_000),
  });
  if (!p1.ok) return null;
  const { event_id: ev1 } = (await p1.json()) as { event_id?: string };
  if (!ev1) return null;
  const upd = await readGradioComplete(`${base}/gradio_api/call/update_gallery_on_upload/${ev1}`, headers, 30_000);
  const targetDir = typeof upd?.[1] === 'string' ? upd[1] : null;
  if (!targetDir) return null;

  const p2 = await fetch(`${base}/gradio_api/call/gradio_demo`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ data: [targetDir, 50, false, false, true, false, 300] }),
    signal: AbortSignal.timeout(25_000),
  });
  if (!p2.ok) return null;
  const { event_id: ev2 } = (await p2.json()) as { event_id?: string };
  if (!ev2) return null;
  const done = await readGradioComplete(`${base}/gradio_api/call/gradio_demo/${ev2}`, headers, 90_000);
  const modelObj = done?.[0] as { url?: string; path?: string } | string | null | undefined;
  const url =
    typeof modelObj === 'string'
      ? modelObj.startsWith('http') ? modelObj : `${base}/gradio_api/file=${modelObj}`
      : modelObj?.url || (modelObj?.path ? `${base}/gradio_api/file=${modelObj.path}` : null);
  if (!url) return null;
  const glbRes = await fetch(url, { headers, signal: AbortSignal.timeout(45_000) });
  if (!glbRes.ok) return null;
  return { glb: Buffer.from(await glbRes.arrayBuffer()), source: `VGGT-Omega (${base})` };
}

async function tryMast3rSpace(base: string, resizedJpegs: Buffer[], hfToken: string | null): Promise<{ glb: Buffer; source: string } | null> {
  const headers: Record<string, string> = {};
  if (hfToken) headers.authorization = `Bearer ${hfToken}`;
  const form = new FormData();
  resizedJpegs.forEach((buf, i) => {
    form.append('files', new Blob([new Uint8Array(buf)], { type: 'image/jpeg' }), `view_${i + 1}.jpg`);
  });
  const upRes = await fetch(`${base}/upload`, { method: 'POST', headers, body: form, signal: AbortSignal.timeout(30_000) });
  if (!upRes.ok) return null;
  const uploaded = (await upRes.json()) as string[];
  const fileObjs = uploaded.map((p, i) => ({
    path: p,
    orig_name: `view_${i + 1}.jpg`,
    mime_type: 'image/jpeg',
    meta: { _type: 'gradio.FileData' },
  }));
  const postRes = await fetch(`${base}/call/local_get_reconstructed_scene`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ data: [fileObjs, 1.5, 0.0, true, 0.2, false] }),
    signal: AbortSignal.timeout(25_000),
  });
  if (!postRes.ok) return null;
  const { event_id } = (await postRes.json()) as { event_id?: string };
  if (!event_id) return null;
  const done = await readGradioComplete(`${base}/call/local_get_reconstructed_scene/${event_id}`, headers, 90_000);
  const modelObj = done?.[0] as { url?: string; path?: string } | string | null | undefined;
  const url =
    typeof modelObj === 'string'
      ? modelObj.startsWith('http') ? modelObj : `${base}/file=${modelObj}`
      : modelObj?.url || (modelObj?.path ? `${base}/file=${modelObj.path}` : null);
  if (!url) return null;
  const glbRes = await fetch(url, { headers, signal: AbortSignal.timeout(45_000) });
  if (!glbRes.ok) return null;
  return { glb: Buffer.from(await glbRes.arrayBuffer()), source: `MASt3R (${base})` };
}

/** 方案 B 主入口：获取或解析云端 3D 重建 .glb，输出带标尺网格的 XY/YZ/XZ 三视图与米制 survey.json。失败返回 null 供上层回落方案 A。 */
export async function reconstructCloud3DBlueprints(input: {
  photoBuffers: Buffer[];
  spaceType: ResolvedSpaceType;
  prebuiltPointCloudGlb?: Buffer | null;
  prebuiltSource?: string;
}): Promise<Cloud3DBlueprintResult | null> {
  let glbBuf: Buffer | null = input.prebuiltPointCloudGlb ?? null;
  let source = input.prebuiltSource ?? 'external-cloud-3d-glb';

  if (!glbBuf) {
    if (input.photoBuffers.length < 3) return null;
    // 取 4–6 张重叠视角清晰图缩到 768px 传给云端 GPU（避免 OOM 与慢上传）
    const picked =
      input.photoBuffers.length <= 6
        ? input.photoBuffers
        : Array.from({ length: 6 }, (_, k) => input.photoBuffers[Math.floor((k * (input.photoBuffers.length - 1)) / 5)]!);
    const resized: Buffer[] = [];
    for (const raw of picked) {
      try {
        const b = await sharp(raw, { failOn: 'none' }).rotate().resize({ width: 768, height: 768, fit: 'inside' }).jpeg({ quality: 86 }).toBuffer();
        resized.push(b);
      } catch {
        // skip invalid image
      }
    }
    if (resized.length < 3) return null;

    const hfToken = await readOptionalLocalKey('HF_TOKEN');
    const customEndpoint = await readOptionalLocalKey('REINLAB_CLOUD_3D_ENDPOINT');
    const attempts: (() => Promise<{ glb: Buffer; source: string } | null>)[] = [];
    if (customEndpoint) {
      const clean = customEndpoint.replace(/\/+$/, '');
      attempts.push(() => tryVggtOmegaSpace(clean, resized, hfToken));
      attempts.push(() => tryMast3rSpace(clean, resized, hfToken));
    }
    attempts.push(() => tryVggtOmegaSpace('https://facebook-vggt-omega.hf.space', resized, hfToken));
    attempts.push(() => tryMast3rSpace('https://naver-mast3r.hf.space', resized, hfToken));

    for (const fn of attempts) {
      try {
        const got = await fn();
        if (got && got.glb.byteLength > 4096) {
          glbBuf = got.glb;
          source = got.source;
          break;
        }
      } catch {
        // 当前云端重建节点不可用，尝试下一个兜底节点
      }
    }
  }

  if (!glbBuf) return null;

  const blenderBin = await resolveBlenderBin();
  if (!blenderBin) return null;

  const dir = await mkdtemp(join(tmpdir(), 'reinlab-cloud3d-'));
  try {
    const glbPath = join(dir, 'cloud_recon.glb');
    await writeFile(glbPath, glbBuf);
    await execFileAsync(
      blenderBin,
      [
        '--background',
        '--factory-startup',
        '--python',
        BLUEPRINTS_SCRIPT,
        '--',
        '--glb',
        glbPath,
        '--out-dir',
        dir,
        '--space-type',
        input.spaceType,
        '--source',
        source,
      ],
      { timeout: 60_000 },
    );
    const surveyJson = await readFile(join(dir, 'survey.json'), 'utf8');
    // 质量闸门：若云端点云因跨隔墙/视角无重叠发生碎裂（coherence_ok === false），主动丢弃并让上层回落方案 A
    try {
      const parsed = JSON.parse(surveyJson) as { coherence_ok?: boolean };
      if (parsed.coherence_ok === false) return null;
    } catch {
      return null;
    }
    const xy = await readFile(join(dir, 'ortho_xy_plan.jpg'));
    const yz = await readFile(join(dir, 'ortho_yz_section.jpg'));
    const xz = await readFile(join(dir, 'ortho_xz_section.jpg'));
    return {
      source,
      surveyJson,
      blueprints: [
        {
          mime: 'image/jpeg',
          base64: xy.toString('base64'),
          caption: `【云端 3D 测绘实测总平面图 XY（${source} · 带米制标尺网格，洋红点为实拍相机位置）】严格按此图锁死空间长宽、中央展台真实斜角与二层挑台轮廓！`,
        },
        {
          mime: 'image/jpeg',
          base64: yz.toString('base64'),
          caption: `【云端 3D 测绘实测纵剖面图 YZ（${source} · 横轴长度/纵轴高度）】严格按此图锁死建筑挑空高度、斜坡展台与端墙巨幕/壁画标高！`,
        },
        {
          mime: 'image/jpeg',
          base64: xz.toString('base64'),
          caption: `【云端 3D 测绘实测横剖面图 XZ（${source} · 横轴宽度/纵轴高度）】严格按此图锁死左右通道宽度、非对称二层观景挑台标高与屋顶弧度！`,
        },
      ],
    };
  } catch {
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
