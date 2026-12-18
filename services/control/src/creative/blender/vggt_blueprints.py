"""
将云端 3D 视觉重建（VGGT-Omega / VGGT / MASt3R / DUSt3R 等）输出的 .glb 点云/网格
在无头 Blender 中标定为真实米制坐标，并导出：
- survey.json（厅体长宽高、中央主体包围盒、重建相机位姿）
- ortho_xy_plan.jpg（2m×2m 标尺网格切顶总平面，保留岛台斜角与二层挑台轮廓）
- ortho_yz_section.jpg（纵剖面）
- ortho_xz_section.jpg（横剖面，清晰呈现二层走廊高度差与坡顶起拱）
"""

import argparse
import json
import math
import os
import sys
import bpy
import numpy as np


def parse_args():
    argv = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
    p = argparse.ArgumentParser()
    p.add_argument("--glb", required=True)
    p.add_argument("--out-dir", required=True)
    p.add_argument("--space-type", default="indoor", choices=("indoor", "outdoor"))
    p.add_argument("--source", default="cloud-3d-recon")
    return p.parse_args(argv)


def render_ortho_jpg(u, v, colors, u_range, v_range, w_px, h_px, out_path, cam_uv=None):
    img = np.full((h_px, w_px, 3), 0.07, dtype=np.float32)
    u0, u1 = u_range
    v0, v1 = v_range
    if u1 - u0 < 1e-4 or v1 - v0 < 1e-4:
        return
    step = 2 if (u1 - u0) <= 60 else 10
    for gm in range(int(math.floor(u0 / step) * step), int(math.ceil(u1 / step) * step) + 1, step):
        px = int((gm - u0) / (u1 - u0) * (w_px - 1))
        if 0 <= px < w_px:
            img[:, px, :] = (0.16, 0.20, 0.25) if gm != 0 else (0.28, 0.36, 0.45)
    for gm in range(int(math.floor(v0 / step) * step), int(math.ceil(v1 / step) * step) + 1, step):
        py = int((gm - v0) / (v1 - v0) * (h_px - 1))
        if 0 <= py < h_px:
            img[py, :, :] = (0.16, 0.20, 0.25) if gm != 0 else (0.28, 0.36, 0.45)

    mask = (u >= u0) & (u <= u1) & (v >= v0) & (v <= v1)
    if np.any(mask):
        uu = ((u[mask] - u0) / (u1 - u0) * (w_px - 1)).astype(np.int32)
        vv = ((v[mask] - v0) / (v1 - v0) * (h_px - 1)).astype(np.int32)
        img[vv, uu] = np.clip(colors[mask], 0.0, 1.0)

    if cam_uv:
        for cu, cv in cam_uv:
            px = int((cu - u0) / (u1 - u0) * (w_px - 1))
            py = int((cv - v0) / (v1 - v0) * (h_px - 1))
            for dy in range(-5, 6):
                for dx in range(-5, 6):
                    if 0 <= py + dy < h_px and 0 <= px + dx < w_px:
                        img[py + dy, px + dx] = (1.0, 0.25, 0.75)

    bimg = bpy.data.images.new("__REINLAB_ORTHO", width=w_px, height=h_px, alpha=False)
    rgba = np.ones((h_px, w_px, 4), dtype=np.float32)
    rgba[:, :, :3] = img
    bimg.pixels.foreach_set(rgba.ravel())
    bimg.filepath_raw = out_path
    bimg.file_format = "JPEG"
    bimg.save()
    bpy.data.images.remove(bimg)


def main():
    args = parse_args()
    os.makedirs(args.out_dir, exist_ok=True)
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=args.glb)

    mesh_objs = [o for o in bpy.data.objects if o.type == "MESH" and o.data and len(o.data.vertices) > 0]
    if not mesh_objs:
        raise RuntimeError("NO_MESH_IN_CLOUD_GLB")

    # 区分主点云/大网格与小相机视锥（相机视锥通常 < 100 顶点）
    main_objs = [o for o in mesh_objs if len(o.data.vertices) >= 200] or [max(mesh_objs, key=lambda o: len(o.data.vertices))]
    cam_objs = [o for o in mesh_objs if o not in main_objs and len(o.data.vertices) <= 120]

    pts_list = []
    cols_list = []
    for o in main_objs:
        mesh = o.data
        n = len(mesh.vertices)
        coords = np.empty(n * 3, dtype=np.float32)
        mesh.vertices.foreach_get("co", coords)
        pts = coords.reshape((n, 3))
        rot = np.array(o.matrix_world.to_3x3(), dtype=np.float32)
        trans = np.array(o.matrix_world.translation, dtype=np.float32)
        pts = pts @ rot.T + trans
        cols = np.full((n, 3), 0.78, dtype=np.float32)
        if mesh.color_attributes:
            ca = mesh.color_attributes[0]
            if len(ca.data) == n:
                raw_c = np.empty(n * 4, dtype=np.float32)
                ca.data.foreach_get("color", raw_c)
                cols = raw_c.reshape((n, 4))[:, :3]
        pts_list.append(pts)
        cols_list.append(cols)

    pts = np.concatenate(pts_list, axis=0)
    cols = np.concatenate(cols_list, axis=0)
    if len(pts) > 600_000:
        stride = max(1, len(pts) // 600_000)
        pts = pts[::stride]
        cols = cols[::stride]

    cams_raw = []
    for i, co in enumerate(cam_objs):
        vs = np.array([list(co.matrix_world @ v.co) for v in co.data.vertices], dtype=np.float32)
        if len(vs):
            cams_raw.append((f"cam_{i + 1}", vs.mean(axis=0)))

    z_floor = float(np.percentile(pts[:, 2], 4))
    z_ceil = float(np.percentile(pts[:, 2], 98.5))
    raw_h = max(0.05, z_ceil - z_floor)

    # 米制标定：室内优先对照相机高度差（若有明显二层机位）与典型挑空高度交叉校准；室外按典型建筑高度估算
    default_h = 10.8 if args.space_type == "indoor" else 28.0
    scale_by_ceil = default_h / raw_h
    scale = scale_by_ceil
    if args.space_type == "indoor" and len(cams_raw) >= 2:
        czs = sorted(float(c[1][2]) for c in cams_raw)
        dz_cam = czs[-1] - czs[0]
        if dz_cam > raw_h * 0.22:
            scale_by_cam = 3.6 / dz_cam
            if 0.55 < (scale_by_cam / scale_by_ceil) < 1.8:
                scale = 0.5 * (scale_by_cam + scale_by_ceil)

    pts_m = (pts - np.array([0.0, 0.0, z_floor], dtype=np.float32)) * float(scale)
    x_lo, x_hi = np.percentile(pts_m[:, 0], [2, 98])
    y_lo, y_hi = np.percentile(pts_m[:, 1], [2, 98])
    cx_m, cy_m = 0.5 * (x_lo + x_hi), 0.5 * (y_lo + y_hi)
    pts_m[:, 0] -= cx_m
    pts_m[:, 1] -= cy_m

    # 最小面积包围盒对齐主墙轴向
    best_ang, best_area = 0.0, 1e18
    sample_xy = pts_m[:: max(1, len(pts_m) // 15000), :2]
    for deg in range(-90, 90, 2):
        rad = math.radians(deg)
        ca, sa = math.cos(rad), math.sin(rad)
        rx = sample_xy[:, 0] * ca - sample_xy[:, 1] * sa
        ry = sample_xy[:, 0] * sa + sample_xy[:, 1] * ca
        area = (np.percentile(rx, 97) - np.percentile(rx, 3)) * (np.percentile(ry, 97) - np.percentile(ry, 3))
        if area < best_area:
            best_area = area
            best_ang = deg

    rad = math.radians(best_ang)
    rot2 = np.array([[math.cos(rad), -math.sin(rad)], [math.sin(rad), math.cos(rad)]], dtype=np.float32)
    pts_m[:, :2] = pts_m[:, :2] @ rot2.T
    x_p = np.percentile(pts_m[:, 0], [2, 98])
    y_p = np.percentile(pts_m[:, 1], [2, 98])
    swapped = (x_p[1] - x_p[0]) > (y_p[1] - y_p[0])
    if swapped:
        pts_m[:, :2] = np.stack([-pts_m[:, 1], pts_m[:, 0]], axis=1)

    x_p = np.percentile(pts_m[:, 0], [2, 98])
    y_p = np.percentile(pts_m[:, 1], [2, 98])
    z_p = np.percentile(pts_m[:, 2], [1, 98.5])
    mx, my = 0.5 * (x_p[0] + x_p[1]), 0.5 * (y_p[0] + y_p[1])
    pts_m[:, 0] -= mx
    pts_m[:, 1] -= my
    x_p -= mx
    y_p -= my

    cams_m = {}
    for name, c in cams_raw:
        v = (c - np.array([0.0, 0.0, z_floor], dtype=np.float32)) * float(scale)
        v[0] -= cx_m
        v[1] -= cy_m
        xy = v[:2] @ rot2.T
        if swapped:
            xy = np.array([-xy[1], xy[0]], dtype=np.float32)
        xy[0] -= mx
        xy[1] -= my
        cams_m[name] = [round(float(xy[0]), 2), round(float(xy[1]), 2), round(float(v[2]), 2)]

    # 检测是否有显著高机位相机（如二层观景走廊）
    cam_zs = [c[2] for c in cams_m.values()]
    has_upper_level = bool(cam_zs and (max(cam_zs) - min(cam_zs)) >= 2.2)

    pad = 2.0 if args.space_type == "indoor" else 8.0
    low_mask = (pts_m[:, 2] >= -0.2) & (pts_m[:, 2] <= (5.5 if args.space_type == "indoor" else z_p[1] + 2.0))
    render_ortho_jpg(
        pts_m[low_mask, 0], pts_m[low_mask, 1], cols[low_mask],
        (float(x_p[0]) - pad, float(x_p[1]) + pad), (float(y_p[0]) - pad, float(y_p[1]) + pad),
        720, 720, os.path.join(args.out_dir, "ortho_xy_plan.jpg"),
        cam_uv=[(c[0], c[1]) for c in cams_m.values()],
    )
    render_ortho_jpg(
        pts_m[:, 1], pts_m[:, 2], cols,
        (float(y_p[0]) - pad, float(y_p[1]) + pad), (-0.5, float(z_p[1]) + 1.5),
        720, 440, os.path.join(args.out_dir, "ortho_yz_section.jpg"),
        cam_uv=[(c[1], c[2]) for c in cams_m.values()],
    )
    render_ortho_jpg(
        pts_m[:, 0], pts_m[:, 2], cols,
        (float(x_p[0]) - pad, float(x_p[1]) + pad), (-0.5, float(z_p[1]) + 1.5),
        720, 440, os.path.join(args.out_dir, "ortho_xz_section.jpg"),
        cam_uv=[(c[0], c[2]) for c in cams_m.values()],
    )

    # 点云连贯度质量闸门：检测多隔墙子展区（如无重叠单图）导致的碎片化点云，避免误导大模型拉成空旷大仓库
    w_m = float(x_p[1] - x_p[0])
    l_m = float(y_p[1] - y_p[0])
    cell = 2.0 if args.space_type == "indoor" else 8.0
    nx = max(1, min(60, int(math.ceil(max(1.0, w_m) / cell))))
    ny = max(1, min(60, int(math.ceil(max(1.0, l_m) / cell))))
    low_xy = pts_m[low_mask, :2]
    if len(low_xy) > 0 and w_m > 0.5 and l_m > 0.5:
        gx = np.clip(((low_xy[:, 0] - float(x_p[0])) / w_m * nx).astype(np.int32), 0, nx - 1)
        gy = np.clip(((low_xy[:, 1] - float(y_p[0])) / l_m * ny).astype(np.int32), 0, ny - 1)
        counts = np.bincount(gx * ny + gy, minlength=nx * ny)
        xy_occupancy = float(np.sum(counts >= 25)) / float(nx * ny)
    else:
        xy_occupancy = 0.0

    coherence_reasons = []
    if float(scale) > 45.0:
        coherence_reasons.append(f"scale_too_large({scale:.1f}>45)")
    if args.space_type == "indoor" and max(w_m, l_m) > 38.0:
        coherence_reasons.append(f"indoor_span_too_wide({max(w_m, l_m):.1f}m>38m)")
    if xy_occupancy < 0.14:
        coherence_reasons.append(f"sparse_fragmented_cloud(occupancy={xy_occupancy:.2f}<0.14)")
    coherence_ok = len(coherence_reasons) == 0

    survey = {
        "source": args.source,
        "point_count": int(len(pts)),
        "calibration_scale_m_per_unit": round(float(scale), 3),
        "grid_step_m": 2 if (w_m <= 60) else 10,
        "xy_occupancy": round(xy_occupancy, 3),
        "coherence_ok": coherence_ok,
        "coherence_reasons": coherence_reasons,
        "bounds_m": {
            "width_X_m": round(w_m, 2),
            "length_Y_m": round(l_m, 2),
            "height_Z_m": round(float(z_p[1] - max(0.0, float(z_p[0]))), 2),
            "x_range": [round(float(x_p[0]), 2), round(float(x_p[1]), 2)],
            "y_range": [round(float(y_p[0]), 2), round(float(y_p[1]), 2)],
            "z_max": round(float(z_p[1]), 2),
        },
        "has_upper_level_cameras": has_upper_level,
        "reconstructed_cameras_m": cams_m,
    }
    with open(os.path.join(args.out_dir, "survey.json"), "w", encoding="utf-8") as f:
        json.dump(survey, f, indent=2, ensure_ascii=False)
    print("BLUEPRINTS_OK")


if __name__ == "__main__":
    main()
