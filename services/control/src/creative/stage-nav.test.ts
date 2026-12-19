import { describe, expect, it } from 'vitest';
import type { CameraKey, StageMeta, StageObstacle, V3 } from '@reinlab/contracts';
import { planWalkablePath, retargetVaultCamera, sanitizeCastPath, springArmEye, summarizeCameraGrammar } from './stage-nav';
import { blenderToThree, sampleDollFrames, sampleShotCameraFrames, sampleWaypointPose } from './blender/coords';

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
    expect(Math.abs(pPause.yawDeg)).toBeLessThan(12); // 停下时转头看北侧展品 (-Z = 0°)

    const pWalk2 = sampleWaypointPose(doll, 0.75, 10);
    expect(pWalk2.walking).toBe(true);
    expect(pWalk2.pos[0]).toBeGreaterThan(0.5);
    expect(Math.abs(pWalk2.yawDeg - 90)).toBeLessThan(15); // 继续向东走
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
