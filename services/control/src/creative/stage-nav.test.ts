import { describe, expect, it } from 'vitest';
import type { CameraKey, StageMeta, StageObstacle, V3 } from '@reinlab/contracts';
import { planWalkablePath, retargetVaultCamera, sanitizeCastPath, springArmEye, summarizeCameraGrammar } from './stage-nav';
import { applyCameraFraming, blenderToThree, sampleDollFrames, sampleShotCameraFrames, sampleWaypointPose } from './blender/coords';
import { staleOf } from './shots';

describe('stage-nav & blender chase/waypoints', () => {
  const centralExhibit: StageObstacle = {
    name: '中央展台',
    min: [-1.2, 0, -1.2],
    max: [1.2, 1.8, 1.2],
    physics: 'rigid',
  };
  const softCurtain: StageObstacle = {
    name: '纱帘',
    min: [-1, 0, -0.2],
    max: [1, 2.4, 0.2],
    physics: 'soft',
  };

  it('planWalkablePath routes around rigid exhibit and walks straight through soft objects', () => {
    const metaRigid: StageMeta = {
      walkableZones: [{ name: '展厅地面', polygon: [[-6, -6], [6, -6], [6, 6], [-6, 6]], floorY: 0 }],
      obstacles: [centralExhibit],
      landmarks: [],
      source: 'llm',
    };
    const path = planWalkablePath([0, 0, 3.5], [0, 0, -3.5], metaRigid, { min: [-6, 0, -6], max: [6, 4, 6] });
    expect(path.length).toBeGreaterThan(2);
    // 验证任何中间拐点都在刚体展台外面
    for (const p of path.slice(1, -1)) {
      const inside = p[0] > centralExhibit.min[0] && p[0] < centralExhibit.max[0] && p[2] > centralExhibit.min[2] && p[2] < centralExhibit.max[2];
      expect(inside).toBe(false);
    }

    const metaSoft: StageMeta = {
      walkableZones: metaRigid.walkableZones,
      obstacles: [softCurtain],
      landmarks: [],
      source: 'llm',
    };
    const straight = planWalkablePath([0, 0, 2], [0, 0, -2], metaSoft);
    expect(straight).toHaveLength(2);
  });

  it('springArmEye pulls camera in before rigid wall and ignores soft objects', () => {
    const wall: StageObstacle = { name: '背墙', min: [-4, 0, 2.0], max: [4, 3.5, 2.3], physics: 'rigid' };
    const safe = springArmEye([0, 1.5, 4.0], [0, 1.4, 0], [wall], 0.35);
    expect(safe[2]).toBeLessThan(2.0);
    expect(safe[2]).toBeGreaterThan(0.5);

    const unchanged = springArmEye([0, 1.5, 4.0], [0, 1.4, 0], [softCurtain], 0.35);
    expect(unchanged).toEqual([0, 1.5, 4.0]);
  });

  it('summarizeCameraGrammar & retargetVaultCamera scale large outdoor orbit into small indoor room', () => {
    const keys: CameraKey[] = [
      { frame: 0, position: [0, 1.6, 8], target: [0, 1.4, 0] },
      { frame: 30, position: [8, 1.6, 0], target: [0, 1.4, 0] },
      { frame: 60, position: [0, 1.6, -8], target: [0, 1.4, 0] },
    ];
    const g = summarizeCameraGrammar(keys);
    expect(g.movement).toBe('环绕跟拍');
    expect(g.spanM).toBeGreaterThan(15);

    const res = retargetVaultCamera({
      keys,
      grammar: g,
      bounds: { min: [-3, 0, -3], max: [3, 3.5, 3] },
      anchorAt: [0, 0, 0],
    });
    expect(res.safeScale).toBeLessThan(0.5);
    expect(res.followMode).toBe('chase');
    expect(res.eye[0]).toBeGreaterThanOrEqual(-3);
    expect(res.eye[0]).toBeLessThanOrEqual(3);
    expect(res.eye[2]).toBeGreaterThanOrEqual(-3);
    expect(res.eye[2]).toBeLessThanOrEqual(3);
  });

  it('sampleWaypointPose & sampleShotCameraFrames chase camera smoothly around a 90-degree corner', () => {
    // 人物从 (0,0,3) 走到拐点 (0,0,0) 再右转走到 (3,0,0)
    const doll = {
      at: [0, 0, 3] as V3,
      waypoints: [[0, 0, 0] as V3],
      to: [3, 0, 0] as V3,
      facing: 90,
      ownsRootMotion: false,
    };
    const pStart = sampleWaypointPose(doll, 0.05);
    const pEnd = sampleWaypointPose(doll, 0.72);
    expect(Math.abs(pStart.yawDeg)).toBeLessThan(15); // 初始向 -Z（0°）
    expect(Math.abs(pEnd.yawDeg - 90)).toBeLessThan(15); // 拐弯后向 +X（90°）

    const dollFrames = sampleDollFrames(doll, 4, 10);
    expect(dollFrames.length).toBe(40);
    const endThree = blenderToThree(dollFrames[dollFrames.length - 1]!.location);
    expect(endThree[0]).toBeCloseTo(3, 1);
    expect(endThree[2]).toBeCloseTo(0, 1);

    // chase 机位初始在人物正后方 +2m (0, 1.5, 5)；人物右转至 +X 并走到 (3,0,0) 后，机位应绕到人物背后 -X 方向约 (1, 1.5, 0)
    const camFrames = sampleShotCameraFrames(
      {
        eye: [0, 1.5, 5],
        target: [0, 1.3, 3],
        fov: 48,
        followEntityId: 'p1',
        followMode: 'chase',
      },
      4,
      null,
      10,
      16 / 9,
      doll,
    );
    const finalCamThree = blenderToThree(camFrames[camFrames.length - 1]!.location);
    expect(finalCamThree[0]).toBeCloseTo(1, 0);
    expect(finalCamThree[2]).toBeCloseTo(0, 0);
  });

  it('sampleWaypointPose pauses at WaypointStop and turns toward lookAt exhibit before continuing', () => {
    // 从西 (-4,0,0) 走到东 (+4,0,0)，在中点 (0,0,0) 停顿 2 秒转头看向北侧展台 (0, 1.4, -3)（朝向 0°）
    const doll = {
      at: [-4, 0, 0] as V3,
      waypoints: [{ at: [0, 0, 0] as V3, lookAt: [0, 1.4, -3] as V3, pauseSec: 2.0 }],
      to: [4, 0, 0] as V3,
      facing: 90,
      ownsRootMotion: false,
    };
    const pWalk1 = sampleWaypointPose(doll, 0.15, 10);
    expect(pWalk1.walking).toBe(true);
    expect(Math.abs(pWalk1.yawDeg - 90)).toBeLessThan(10); // 向东走 (+X = 90°)

    const pPause = sampleWaypointPose(doll, 0.46, 10);
    expect(pPause.walking).toBe(false);
    expect(pPause.pos[0]).toBeCloseTo(0, 1);
    // 分层表演：身体自然转向展品，头颈补足剩余转角使总视线精准对准北侧展品 (-Z = 0°)
    expect(pPause.yawDeg).toBeLessThan(45);
    expect(Math.abs(pPause.headYawDeg)).toBeGreaterThan(10);
    expect(Math.abs(pPause.yawDeg + pPause.headYawDeg)).toBeLessThan(8);

    const pWalk2 = sampleWaypointPose(doll, 0.75, 10);
    expect(pWalk2.walking).toBe(true);
    expect(pWalk2.pos[0]).toBeGreaterThan(0.5);
    expect(Math.abs(pWalk2.yawDeg - 90)).toBeLessThan(15); // 继续向东走
  });

  it('springArmEye prefers lateral slide around narrow pillar over slamming into back of head', () => {
    // 主角在 (0, 1.4, 0)，机位在正后方 (0, 1.5, 2.6)；背后 0.85m 处有一根 0.5m 宽窄柱子，左右通道完全畅通
    const pillar: StageObstacle = { name: '窄柱', min: [-0.25, 0, 0.85], max: [0.25, 3.5, 1.15], physics: 'rigid' };
    const safe = springArmEye([0, 1.5, 2.6], [0, 1.4, 0], [pillar], 0.35);
    const dist = Math.hypot(safe[0], safe[2]);
    // 侧滑避开柱子后仍保持舒适跟拍距离（> 1.5m）且横向偏移避开柱体
    expect(dist).toBeGreaterThan(1.5);
    expect(Math.abs(safe[0])).toBeGreaterThan(0.4);
  });

  it('sampleShotCameraFrames supports lead reverse-tracking, framing offset, Steadicam damping, and DOF focusDistance', () => {
    const doll = {
      at: [0, 0, 4] as V3,
      waypoints: [{ at: [0, 0, 0] as V3, lookAt: [2, 2.6, 0] as V3, pauseSec: 1.5 }],
      to: [0, 0, -4] as V3,
      facing: 0,
      ownsRootMotion: false,
    };
    // 即使初始 eye 在人物背后 (0, 1.6, 6.2)，lead 模式自动镜像到人物斜前方（Z < 4）拍正脸
    const leadFrames = sampleShotCameraFrames(
      {
        eye: [0, 1.6, 6.2],
        target: [0, 1.4, 4],
        fov: 48,
        followEntityId: 'p1',
        followMode: 'lead',
        framing: 'left_third',
        damping: 0.72,
      },
      6,
      null,
      12,
      16 / 9,
      doll,
    );
    const startCamThree = blenderToThree(leadFrames[0]!.location);
    expect(startCamThree[2]).toBeLessThan(3.0); // 位于人物前方（-Z 方向）
    expect(leadFrames[0]!.focusDistance).toBeGreaterThan(1.0);
    expect(leadFrames[0]!.focusDistance).toBeLessThan(5.0);

    // 三分线构图偏移：left_third 把 target 往相机右侧移
    const framed = applyCameraFraming([0, 1.5, 3], [0, 1.4, 0], 48, 16 / 9, 'left_third');
    expect(framed.target[0]).toBeGreaterThan(0.3);

    // 速度耦合步态 + 仰视展品 headPitchDeg > 0
    const dFrames = sampleDollFrames(doll, 6, 12);
    expect(dFrames[dFrames.length - 1]!.stridePhase).toBeGreaterThan(Math.PI * 4);
    expect(dFrames.some((f) => f.headPitchDeg > 8)).toBe(true);
  });

  it('staleOf suppresses obsolete whitebox version warning when place uses blenderScene', () => {
    const shot: any = {
      id: 's1',
      placeId: 'p1',
      whiteboxVersion: 1,
      cast: [],
    };
    const docWithBlender: any = {
      entities: [{ id: 'p1', kind: 'place', name: '展厅', place: { blenderScene: { version: 2 } } }],
      whiteboxes: [{ placeId: 'p1', version: 2, prims: [], updatedAt: '' }],
    };
    const docWhiteboxOnly: any = {
      entities: [{ id: 'p1', kind: 'place', name: '展厅', place: {} }],
      whiteboxes: [{ placeId: 'p1', version: 2, prims: [], updatedAt: '' }],
    };
    expect(staleOf(shot, docWithBlender, null, new Map())).toEqual([]);
    expect(staleOf(shot, docWhiteboxOnly, null, new Map())).toEqual(['白模出了第 2 版']);
  });

  it('sanitizeCastPath routes around L-shaped void and snaps blocked stops on real navGrid', () => {
    // 构造 10×10 网格（0..10m），L 形走廊：左翼 X∈[0..4], Z∈[0..10]；底翼 X∈[0..10], Z∈[6..10]；右上角 X∈[4..10], Z∈[0..6] 为展厅外空域
    const nx = 10, nz = 10;
    const packed = Buffer.alloc(Math.ceil((nx * nz) / 8));
    for (let iz = 0; iz < nz; iz += 1) {
      for (let ix = 0; ix < nx; ix += 1) {
        const walkable = ix < 4 || iz >= 6;
        if (walkable) {
          const idx = iz * nx + ix;
          packed[idx >> 3] |= 1 << (idx & 7);
        }
      }
    }
    const navGrid = { minX: 0, minZ: 0, cellM: 1, nx, nz, floorY: 0, walkableB64: packed.toString('base64') };
    const meta: StageMeta = { walkableZones: [], obstacles: [], landmarks: [], source: 'auto_bounds', navGrid };
    const res = sanitizeCastPath({
      at: [1.5, 0, 1.5], // 左上角室内
      waypoints: [{ at: [5.2, 0, 5.2], lookAt: [5, 1.4, 2], pauseSec: 1.0 }], // 稍微落进右上角空域
      to: [8.5, 0, 8.5], // 右下角底翼
      stageMeta: meta,
    });
    expect(res.snappedCount).toBeGreaterThanOrEqual(1);
    expect(res.detouredLegs).toBeGreaterThanOrEqual(1);
    // 验证所有输出拐点全部落在真实 L 形室内（绝不穿过右上角空域）
    const checkWalk = (p: V3) => {
      const ix = Math.floor(p[0]);
      const iz = Math.floor(p[2]);
      return ix < 4 || iz >= 6;
    };
    expect(checkWalk(res.at)).toBe(true);
    expect(res.to && checkWalk(res.to)).toBe(true);
    for (const w of res.waypoints ?? []) {
      const pt = Array.isArray(w) ? w : w.at;
      expect(checkWalk(pt)).toBe(true);
    }
  });
});
