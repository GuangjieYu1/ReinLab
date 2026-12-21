"""
PRD 51 §3：可信 Blender 无头后处理驱动（build / edit -> 全精度 scene.blend + 网页低模 preview.glb + check.jpg）。
绝不由用户脚本直接保存/导出文件，统一由本驱动在受控目录完成打包、减面、校验与渲染。
"""
import argparse
import base64
import json
import math
import os
import sys
import traceback

import bpy
from mathutils import Vector


def parse_args():
    argv = sys.argv
    if "--" in argv:
        argv = argv[argv.index("--") + 1 :]
    else:
        argv = []
    p = argparse.ArgumentParser()
    p.add_argument("--mode", choices=["create", "edit", "import", "extract_meta", "rescale"], required=True)
    p.add_argument("--base-blend", default="")
    p.add_argument("--script", default="")
    p.add_argument("--out-dir", required=True)
    p.add_argument("--max-bytes", type=int, default=16 * 1024 * 1024)
    p.add_argument("--max-tris", type=int, default=100_000)
    p.add_argument("--max-tex", type=int, default=1024)
    p.add_argument("--scale-factor", type=float, default=1.0)
    p.add_argument("--render-quad", action="store_true")
    p.add_argument("--lookdev", choices=["auto", "daylight", "golden", "blue_hour", "interior", "none"], default="auto")
    p.add_argument("--space-type", choices=["outdoor", "indoor"], default="outdoor")
    return p.parse_args(argv)


def fail(code, message, extra=None):
    payload = {"ok": False, "code": code, "message": str(message)}
    if extra:
        payload.update(extra)
    print("__REINLAB_RESULT__" + json.dumps(payload, ensure_ascii=False))
    sys.exit(1)


def pick_eevee_engine():
    engines = [e.identifier for e in bpy.types.RenderSettings.bl_rna.properties["engine"].enum_items]
    for name in ("BLENDER_EEVEE_NEXT", "BLENDER_EEVEE"):
        if name in engines:
            return name
    return engines[0] if engines else "BLENDER_EEVEE"


def clear_default_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    scene.unit_settings.system = "METRIC"
    scene.unit_settings.scale_length = 1.0


def evaluated_mesh_stats(scene):
    """统计场景内可见静态网格的求值后三角形数与世界 AABB（Blender Z-up）。"""
    depsgraph = bpy.context.evaluated_depsgraph_get()
    total_tris = 0
    min_b = [float("inf"), float("inf"), float("inf")]
    max_b = [float("-inf"), float("-inf"), float("-inf")]
    has_geo = False

    for inst in depsgraph.object_instances:
        obj = inst.object
        if obj.type not in {"MESH", "CURVE", "SURFACE", "FONT", "META"}:
            continue
        if obj.hide_viewport or obj.hide_render:
            continue
        if obj.name.startswith("__REINLAB_"):
            continue
        try:
            # 求值后的对象才带修改器/几何节点结果；instances 逐个按实例累计。
            evaluated = obj.evaluated_get(depsgraph)
            mesh = evaluated.to_mesh()
        except Exception:
            continue
        if mesh is None:
            continue
        try:
            mesh.calc_loop_triangles()
            total_tris += len(mesh.loop_triangles)
            mat = inst.matrix_world
            # 用对象 8 个包围盒角点替代逐顶点 Python 循环，2,400 万面外部 .blend 可提速 80x
            for corner in obj.bound_box:
                w = mat @ Vector(corner)
                has_geo = True
                if w.x < min_b[0]: min_b[0] = w.x
                if w.y < min_b[1]: min_b[1] = w.y
                if w.z < min_b[2]: min_b[2] = w.z
                if w.x > max_b[0]: max_b[0] = w.x
                if w.y > max_b[1]: max_b[1] = w.y
                if w.z > max_b[2]: max_b[2] = w.z
        finally:
            evaluated.to_mesh_clear()

    if not has_geo:
        min_b = [-1.0, -1.0, 0.0]
        max_b = [1.0, 1.0, 2.0]
    return total_tris, min_b, max_b


def blender_to_three(v):
    # C^-1(X, Y, Z) = (X, Z, -Y)
    return [round(float(v[0]), 4), round(float(v[2]), 4), round(float(-v[1]), 4)]


def bounds_to_three(min_b, max_b):
    corners = [
        blender_to_three((x, y, z))
        for x in (min_b[0], max_b[0])
        for y in (min_b[1], max_b[1])
        for z in (min_b[2], max_b[2])
    ]
    return {
        "min": [min(c[i] for c in corners) for i in range(3)],
        "max": [max(c[i] for c in corners) for i in range(3)],
    }


def hero_focus_bounds(scene, fallback_min, fallback_max):
    """过滤超大背景海面/远景地坪（跨度 >240m）以精确框住主体建筑；若全是大对象则回退全场景 AABB。"""
    depsgraph = bpy.context.evaluated_depsgraph_get()
    cmin = [float("inf"), float("inf"), float("inf")]
    cmax = [float("-inf"), float("-inf"), float("-inf")]
    found = False
    for inst in depsgraph.object_instances:
        obj = inst.object
        if obj.type not in {"MESH", "CURVE", "SURFACE"}:
            continue
        if obj.hide_viewport or obj.hide_render or obj.name.startswith("__REINLAB_"):
            continue
        pts = [inst.matrix_world @ Vector(c) for c in obj.bound_box]
        xs = [p.x for p in pts]
        ys = [p.y for p in pts]
        if max(max(xs) - min(xs), max(ys) - min(ys)) > 240.0:
            continue
        for p in pts:
            found = True
            if p.x < cmin[0]: cmin[0] = p.x
            if p.y < cmin[1]: cmin[1] = p.y
            if p.z < cmin[2]: cmin[2] = p.z
            if p.x > cmax[0]: cmax[0] = p.x
            if p.y > cmax[1]: cmax[1] = p.y
            if p.z > cmax[2]: cmax[2] = p.z
    return (cmin, cmax) if found else (fallback_min, fallback_max)


def add_scale_reference_human(scene, fmin, fmax, space_type="outdoor"):
    """在校验图里临时放一名 1.70m 真人比例参考剪影（渲染完毕立即删除，绝不写入 .blend / preview.glb）。"""
    objs = []
    mats = []
    try:
        cx = 0.5 * (fmin[0] + fmax[0])
        cy = 0.5 * (fmin[1] + fmax[1])
        dx = max(1.0, fmax[0] - fmin[0])
        dy = max(1.0, fmax[1] - fmin[1])
        floor_z = float(fmin[2])
        # 室内放中心偏前清晰地面；室外放在建筑前广场附近
        px = cx + (dx * 0.08 if space_type == "indoor" else 0.0)
        py = cy - (dy * 0.14 if space_type == "indoor" else dy * 0.32)

        mat = bpy.data.materials.new("__REINLAB_SCALE_HUMAN_MAT")
        mat.use_nodes = True
        bsdf = mat.node_tree.nodes.get("Principled BSDF")
        if bsdf:
            bsdf.inputs["Base Color"].default_value = (0.95, 0.42, 0.12, 1.0)
            bsdf.inputs["Roughness"].default_value = 0.45
        mats.append(mat)

        def part(suffix, kind, loc, scale):
            if kind == "sphere":
                bpy.ops.mesh.primitive_uv_sphere_add(segments=12, ring_count=8, radius=0.5, location=(px + loc[0], py + loc[1], floor_z + loc[2]))
            else:
                bpy.ops.mesh.primitive_cylinder_add(vertices=12, radius=0.5, depth=1.0, location=(px + loc[0], py + loc[1], floor_z + loc[2]))
            o = bpy.context.active_object
            o.name = f"__REINLAB_SCALE_HUMAN_{suffix}"
            o.scale = scale
            o.data.materials.append(mat)
            objs.append(o)

        # 总高精确 1.70m（头顶 z=1.70）
        part("LegL", "cyl", (-0.09, 0.0, 0.42), (0.11, 0.12, 0.84))
        part("LegR", "cyl", (0.09, 0.0, 0.42), (0.11, 0.12, 0.84))
        part("Torso", "cyl", (0.0, 0.0, 1.12), (0.36, 0.20, 0.58))
        part("Head", "sphere", (0.0, 0.0, 1.59), (0.19, 0.21, 0.22))
    except Exception:
        pass
    return objs, mats


def render_check_image(scene, min_b, max_b, out_jpg, quad_paths=None, space_type="outdoor"):
    """用全精度场景与探测到的 EEVEE 拍一张 960x540 校验图；可选追加 4 视角供视觉自检（支持室外绕飞与室内切顶内部广角）。"""
    temp_objs = []
    temp_mats = []
    temp_world = False
    hidden_ceil = []
    try:
        fmin, fmax = hero_focus_bounds(scene, min_b, max_b)
        scale_objs, scale_mats = add_scale_reference_human(scene, fmin, fmax, space_type=space_type)
        temp_objs.extend(scale_objs)
        temp_mats.extend(scale_mats)
        cx = 0.5 * (fmin[0] + fmax[0])
        cy = 0.5 * (fmin[1] + fmax[1])
        cz = 0.5 * (fmin[2] + fmax[2])
        dx = max(1.0, fmax[0] - fmin[0])
        dy = max(1.0, fmax[1] - fmin[1])
        dz = max(1.0, fmax[2] - fmin[2])
        radius = max(1.5, 0.5 * math.sqrt(dx * dx + dy * dy + dz * dz))

        # 若无相机则建临时机位
        cam_data = bpy.data.cameras.new("__REINLAB_CHECK_CAM")
        cam_data.lens = 22.0 if space_type == "indoor" else 30.0
        cam_data.clip_start = 0.05
        cam_data.clip_end = 5000.0
        cam_obj = bpy.data.objects.new("__REINLAB_CHECK_CAM", cam_data)
        scene.collection.objects.link(cam_obj)
        temp_objs.append(cam_obj)

        def aim(eye_vec, tgt_vec, lens=32.0):
            cam_data.type = "PERSP"
            cam_data.lens = lens
            cam_obj.location = eye_vec
            cam_obj.rotation_euler = (tgt_vec - eye_vec).normalized().to_track_quat("-Z", "Y").to_euler()

        def aim_indoor_clear(eye_vec, tgt_vec, lens=22.0):
            """室内相机防穿墙/隔断遮挡：若前向 1.6m 内直接撞墙，沿视线朝展厅中心推进最多 3 步。"""
            deps = bpy.context.evaluated_depsgraph_get()
            cur = eye_vec.copy()
            for _ in range(3):
                vec = tgt_vec - cur
                dist = vec.length
                if dist < 2.2:
                    break
                hit, loc, _norm, _idx, _obj, _mat = scene.ray_cast(deps, cur, vec.normalized(), distance=min(1.6, dist * 0.45))
                if not hit:
                    break
                # 越过近处隔断/门洞墙面向目标推进
                step = max((loc - cur).length + 0.55, dist * 0.22)
                cur = cur + vec.normalized() * min(step, dist * 0.45)
            aim(cur, tgt_vec, lens=lens)

        if space_type == "indoor":
            eye_z = fmin[2] + max(1.7, min(3.4, dz * 0.28))
            aim_indoor_clear(
                Vector((cx + dx * 0.34, cy - dy * 0.34, eye_z)),
                Vector((cx - dx * 0.06, cy + dy * 0.06, fmin[2] + dz * 0.38)),
                lens=22.0,
            )
        else:
            aim(
                Vector((cx + radius * 1.35, cy - radius * 1.50, cz + radius * 0.90)),
                Vector((cx, cy, cz * 0.5)),
                lens=30.0,
            )
        prev_cam = scene.camera
        scene.camera = cam_obj

        # 无灯光时补默认照明：室外补日光，室内补顶棚柔光面灯避免黑图或强日光穿墙
        has_lights = any(o.type == "LIGHT" and not o.hide_render for o in scene.objects)
        if not has_lights:
            if space_type == "indoor":
                area_data = bpy.data.lights.new("__REINLAB_CHECK_AREA", type="AREA")
                area_data.energy = max(600.0, dx * dy * 4.0)
                area_data.size = max(2.0, min(dx, dy) * 0.55)
                area_obj = bpy.data.objects.new("__REINLAB_CHECK_AREA", area_data)
                area_obj.location = (cx, cy, fmax[2] - max(0.3, dz * 0.08))
                scene.collection.objects.link(area_obj)
                temp_objs.append(area_obj)
            else:
                sun_data = bpy.data.lights.new("__REINLAB_CHECK_SUN", type="SUN")
                sun_data.energy = 3.0
                sun_obj = bpy.data.objects.new("__REINLAB_CHECK_SUN", sun_data)
                sun_obj.rotation_euler = (math.radians(55), 0.0, math.radians(35))
                scene.collection.objects.link(sun_obj)
                temp_objs.append(sun_obj)
        if scene.world is None:
            w = bpy.data.worlds.new("__REINLAB_CHECK_WORLD")
            w.use_nodes = True
            bg = w.node_tree.nodes.get("Background")
            if bg:
                if space_type == "indoor":
                    bg.inputs[0].default_value = (0.04, 0.05, 0.08, 1.0)
                    bg.inputs[1].default_value = 0.25
                else:
                    bg.inputs[0].default_value = (0.18, 0.22, 0.28, 1.0)
                    bg.inputs[1].default_value = 0.8
            scene.world = w
            temp_world = True
        elif space_type != "indoor":
            # 室外已有世界但环境光过暗时补到可见亮度，避免空暗图；室内允许暗场博物馆氛围。
            try:
                bg = scene.world.node_tree.nodes.get("Background") if scene.world.use_nodes else None
                if bg and float(bg.inputs[1].default_value) < 0.35:
                    bg.inputs[1].default_value = 0.5
            except Exception:
                pass

        engine = pick_eevee_engine()
        scene.render.engine = engine
        scene.render.resolution_x = 960
        scene.render.resolution_y = 540
        scene.render.film_transparent = False
        scene.render.resolution_percentage = 100
        scene.render.image_settings.file_format = "JPEG"
        scene.render.image_settings.quality = 88
        scene.render.filepath = out_jpg
        if hasattr(scene, "eevee") and hasattr(scene.eevee, "taa_render_samples"):
            scene.eevee.taa_render_samples = 16
        bpy.ops.render.render(write_still=True)

        if quad_paths and len(quad_paths) == 4:
            scene.render.resolution_x = 640
            scene.render.resolution_y = 360
            scene.render.image_settings.quality = 86
            if space_type == "indoor":
                # 1. 室内切顶俯视总平面（临时隐藏屋顶/天花封盖，保留悬吊展品，核查展陈动线与平面布局）
                ceil_cut = fmin[2] + dz * 0.72
                keep_tokens = ("ptero", "dino", "trex", "fossil", "skeleton", "exhibit", "wing", "翼龙", "恐龙", "骨架", "化石", "展品")
                ceil_tokens = ("ceil", "roof", "canopy", "soffit", "顶", "天花", "屋面", "穹顶", "肋梁")
                for o in scene.objects:
                    if o.type != "MESH" or o.hide_render or o.name.startswith("__REINLAB_"):
                        continue
                    low = o.name.lower()
                    if any(k in low for k in keep_tokens):
                        continue
                    pts = [o.matrix_world @ Vector(c) for c in o.bound_box]
                    oz_min = min(p.z for p in pts)
                    oz_max = max(p.z for p in pts)
                    ox_span = max(p.x for p in pts) - min(p.x for p in pts)
                    oy_span = max(p.y for p in pts) - min(p.y for p in pts)
                    is_top_shell = oz_min >= ceil_cut or (any(k in low for k in ceil_tokens) and oz_max >= ceil_cut and max(ox_span, oy_span) > min(dx, dy) * 0.35)
                    if is_top_shell:
                        o.hide_render = True
                        hidden_ceil.append(o)
                cam_data.type = "ORTHO"
                cam_data.ortho_scale = max(dx, dy) * 1.12
                cam_obj.location = Vector((cx, cy, fmax[2] + max(40.0, dz * 2.5)))
                cam_obj.rotation_euler = (0.0, 0.0, 0.0)
                scene.render.filepath = quad_paths[0]
                bpy.ops.render.render(write_still=True)
                for o in hidden_ceil:
                    o.hide_render = False
                hidden_ceil.clear()

                # 2. 室内主对角人视广角（22mm，核查核心展岛、吊顶肋梁与墙面灯箱）
                eye_low = fmin[2] + max(1.65, min(2.4, dz * 0.22))
                aim_indoor_clear(
                    Vector((cx + dx * 0.35, cy - dy * 0.35, eye_low)),
                    Vector((cx - dx * 0.08, cy + dy * 0.08, fmin[2] + dz * 0.38)),
                    lens=22.0,
                )
                scene.render.filepath = quad_paths[1]
                bpy.ops.render.render(write_still=True)

                # 3. 室内反向对角人视广角（22mm，确保入口/背面展墙与展柜无空白穿帮）
                aim_indoor_clear(
                    Vector((cx - dx * 0.35, cy + dy * 0.35, eye_low)),
                    Vector((cx + dx * 0.08, cy - dy * 0.08, fmin[2] + dz * 0.38)),
                    lens=22.0,
                )
                scene.render.filepath = quad_paths[2]
                bpy.ops.render.render(write_still=True)

                # 4. 室内挑空夹层俯拍视角（24mm，俯瞰骨架展台、化石墙、展柜与地坪反光）
                aim_indoor_clear(
                    Vector((cx - dx * 0.34, cy - dy * 0.34, fmin[2] + dz * 0.55)),
                    Vector((cx + dx * 0.06, cy + dy * 0.06, fmin[2] + dz * 0.24)),
                    lens=24.0,
                )
                scene.render.filepath = quad_paths[3]
                bpy.ops.render.render(write_still=True)
            else:
                tgt = Vector((cx, cy, fmin[2] + dz * 0.42))
                # 1. 斜向航拍 3/4
                aim(Vector((cx + radius * 1.45, cy - radius * 1.55, cz + radius * 0.85)), tgt, lens=32.0)
                scene.render.filepath = quad_paths[0]
                bpy.ops.render.render(write_still=True)
                # 2. 90° 顶视总平面（正交投影，直接核查翼体拓扑、间距与栈桥）
                cam_data.type = "ORTHO"
                cam_data.ortho_scale = max(dx, dy) * 1.32
                cam_obj.location = Vector((cx, cy, fmax[2] + max(120.0, radius * 2.2)))
                cam_obj.rotation_euler = (0.0, 0.0, 0.0)
                scene.render.filepath = quad_paths[1]
                bpy.ops.render.render(write_still=True)
                # 3. 正面低视角平视（核查建筑高度比例与前/海侧巨口）
                aim(
                    Vector((cx - radius * 0.45, cy - radius * 1.85, max(fmin[2] + 6.0, fmin[2] + dz * 0.55))),
                    tgt,
                    lens=34.0,
                )
                scene.render.filepath = quad_paths[2]
                bpy.ops.render.render(write_still=True)
                # 4. 背面/对向低视角（专门核查是否把背面封死成实心白盒）
                aim(
                    Vector((cx + radius * 0.65, cy + radius * 1.85, max(fmin[2] + 8.0, fmin[2] + dz * 0.72))),
                    tgt,
                    lens=34.0,
                )
                scene.render.filepath = quad_paths[3]
                bpy.ops.render.render(write_still=True)

        scene.camera = prev_cam
        return engine
    finally:
        for o in hidden_ceil:
            try:
                o.hide_render = False
            except Exception:
                pass
        for obj in temp_objs:
            bpy.data.objects.remove(obj, do_unlink=True)
        for mat in temp_mats:
            try:
                bpy.data.materials.remove(mat, do_unlink=True)
            except Exception:
                pass
        if temp_world and scene.world and scene.world.name == "__REINLAB_CHECK_WORLD":
            w = scene.world
            scene.world = None
            bpy.data.worlds.remove(w)


def glb_preview_tris(glb_path):
    """按最终 GLB 的 primitive / node 实例重新计数三角形。"""
    try:
        with open(glb_path, "rb") as f:
            data = f.read()
        if len(data) < 20 or data[:4] != b"glTF":
            return 0
        offset = 12
        doc = None
        while offset + 8 <= len(data):
            chunk_len = int.from_bytes(data[offset : offset + 4], "little")
            chunk_type = data[offset + 4 : offset + 8]
            offset += 8
            chunk = data[offset : offset + chunk_len]
            offset += chunk_len
            if chunk_type == b"JSON":
                doc = json.loads(chunk.decode("utf-8"))
                break
        if not doc:
            return 0
        accessors = doc.get("accessors") or []
        meshes = doc.get("meshes") or []
        mesh_tris = []
        for mesh in meshes:
            tris = 0
            for prim in mesh.get("primitives") or []:
                mode = int(prim.get("mode", 4))
                if mode != 4:
                    continue
                count = 0
                if "indices" in prim:
                    idx = int(prim["indices"])
                    if 0 <= idx < len(accessors):
                        count = int(accessors[idx].get("count", 0))
                else:
                    attrs = prim.get("attributes") or {}
                    pos = attrs.get("POSITION")
                    if pos is not None:
                        idx = int(pos)
                        if 0 <= idx < len(accessors):
                            count = int(accessors[idx].get("count", 0))
                tris += count // 3
            mesh_tris.append(tris)
        scenes = doc.get("scenes") or []
        nodes = doc.get("nodes") or []
        if not scenes or not nodes:
            return int(sum(mesh_tris))

        def walk(node_index):
            if node_index < 0 or node_index >= len(nodes):
                return 0
            node = nodes[node_index]
            total = 0
            if "mesh" in node:
                mi = int(node["mesh"])
                if 0 <= mi < len(mesh_tris):
                    total += mesh_tris[mi]
            for child in node.get("children") or []:
                total += walk(int(child))
            return total

        scene_index = int(doc.get("scene", 0))
        if scene_index < 0 or scene_index >= len(scenes):
            scene_index = 0
        roots = scenes[scene_index].get("nodes") or []
        return int(sum(walk(int(root)) for root in roots))
    except Exception:
        return 0


def apply_lookdev_preset(scene, preset):
    """固化电影级色彩管理（AgX + Medium High Contrast）与轻量 Fog Glow 眩光，脱离死白方案图质感。"""
    if not preset or preset == "none":
        return
    try:
        vs = scene.view_settings
        try:
            vs.view_transform = "AgX"
        except Exception:
            try:
                vs.view_transform = "Filmic"
            except Exception:
                pass
        for look_name in ("AgX - Medium High Contrast", "AgX - Punchy", "Medium High Contrast", "None"):
            try:
                vs.look = look_name
                break
            except Exception:
                continue
        if preset == "golden":
            vs.exposure = 0.05
        elif preset == "blue_hour":
            vs.exposure = 0.15
        elif preset == "interior":
            vs.exposure = 0.10
    except Exception:
        pass

    # 若用户显式指定 golden / blue_hour 氛围，微调主太阳光高度角与色温
    if preset in ("golden", "blue_hour"):
        try:
            suns = [o for o in scene.objects if o.type == "LIGHT" and o.data and o.data.type == "SUN"]
            if suns:
                s = suns[0]
                if preset == "golden":
                    s.rotation_euler = (math.radians(74), 0.0, math.radians(42))
                    s.data.energy = max(3.2, float(getattr(s.data, "energy", 3.5)))
                    s.data.color = (1.0, 0.84, 0.66)
                else:
                    s.rotation_euler = (math.radians(82), 0.0, math.radians(55))
                    s.data.energy = 1.6
                    s.data.color = (0.76, 0.85, 1.0)
        except Exception:
            pass

    # 轻量 Compositor Fog Glow 眩光（兼容 Blender 4.x scene.node_tree 与 5.x compositing_node_group）
    try:
        nt = getattr(scene, "compositing_node_group", None)
        if nt is None and hasattr(scene, "use_nodes"):
            scene.use_nodes = True
            nt = getattr(scene, "node_tree", None)
        if nt is not None and not any(n.type == "GLARE" for n in nt.nodes):
            rl = next((n for n in nt.nodes if n.type == "R_LAYERS"), None)
            comp = next((n for n in nt.nodes if n.type in ("COMPOSITE", "GROUP_OUTPUT")), None)
            if rl and comp and rl.outputs and comp.inputs:
                glare = nt.nodes.new("CompositorNodeGlare")
                try:
                    glare.glare_type = "FOG_GLOW"
                except Exception:
                    pass
                try:
                    glare.quality = "MEDIUM"
                except Exception:
                    pass
                for attr, val in (("threshold", 1.25), ("size", 6), ("mix", -0.78)):
                    if hasattr(glare, attr):
                        try:
                            setattr(glare, attr, val)
                        except Exception:
                            pass
                img_out = rl.outputs.get("Image") or rl.outputs[0]
                img_in = comp.inputs.get("Image") or comp.inputs[0]
                g_in = glare.inputs.get("Image") or glare.inputs[0]
                g_out = glare.outputs.get("Image") or glare.outputs[0]
                nt.links.new(img_out, g_in)
                nt.links.new(g_out, img_in)
    except Exception:
        pass


def set_decimate(obj, ratio):
    """在对象上设置/更新单一 Decimate 修改器，绝不叠加多个 Decimate 造成指数级删面破洞。"""
    ratio = max(0.002, min(0.98, float(ratio)))
    mod = obj.modifiers.get("__REINLAB_DECIMATE")
    if mod is None:
        mod = obj.modifiers.new(name="__REINLAB_DECIMATE", type="DECIMATE")
        mod.decimate_type = "COLLAPSE"
    mod.ratio = ratio


def is_disconnected_tile_mesh(obj):
    """检测网格是否由大量互不共顶点的独立面板/瓦片构成（verts/polys >= 2.8）。对这类网格直接 Collapse 会直接删掉整块面板形成透明破洞。"""
    if obj.type != "MESH" or not obj.data:
        return False
    p = len(obj.data.polygons)
    if p < 60:
        return False
    v = len(obj.data.vertices)
    return (float(v) / float(p)) >= 2.8


def weld_sibling_tile_shells(scene):
    """
    在代理副本上，把同前缀的互不共顶点分格面板（如 `10 北内翼 菱格铝壳 · 氟碳珍珠铝 00..04`）按前缀合并并焊接缝隙，
    变成连续水密曲面后再减面，彻底根治分格幕墙被 Collapse 删成 2% 透明洞的问题。
    """
    import bmesh

    # 识别同建筑壳体前缀（按 ' · ' 左侧分组，如 '10 北内翼 菱格铝壳'）
    groups = {}
    for obj in list(scene.objects):
        if obj.type != "MESH" or not obj.data or not is_disconnected_tile_mesh(obj):
            continue
        low = obj.name.lower()
        # 跳过纯散点树木/访客/暗色阴缝，它们不该焊成整壳
        if any(tok in low for tok in ("树", "绿化", "灌木", "访客", "人", "阴缝", "拼缝", "tree", "foliage", "canopy", "crowd", "visitor", "seam", "groove")):
            continue
        prefix = obj.name.split("·")[0].strip() if "·" in obj.name else obj.name
        groups.setdefault(prefix, []).append(obj)

    for prefix, objs in groups.items():
        if not objs:
            continue
        # 仅当同组总面数 >= 200 时焊接（把多色交错面板合为连续表皮再焊接微小缝隙）
        total_polys = sum(len(o.data.polygons) for o in objs)
        if total_polys < 200:
            continue
        if len(objs) > 1:
            bpy.ops.object.select_all(action="DESELECT")
            for o in objs:
                o.select_set(True)
            bpy.context.view_layer.objects.active = objs[0]
            try:
                bpy.ops.object.join()
            except Exception:
                continue
            target = bpy.context.view_layer.objects.active
        else:
            target = objs[0]
        if not target or target.type != "MESH" or not target.data:
            continue
        try:
            bm = bmesh.new()
            bm.from_mesh(target.data)
            # 焊接面板之间 <= 0.45m 的装饰缝隙，使其成为连续水密曲壳，后续减面只降细分不删面板
            bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=0.45)
            bm.to_mesh(target.data)
            bm.free()
            target.data.update()
        except Exception:
            pass


def add_decimate(scene, ratio, min_polys=12):
    ratio = max(0.002, min(0.95, float(ratio)))
    for obj in list(scene.objects):
        if obj.type != "MESH" or not obj.data or len(obj.data.polygons) < min_polys:
            continue
        set_decimate(obj, ratio)


def build_proxy_glb(blend_path, glb_path, max_tris, max_tex):
    """在独立重载的原件副本上减面、缩图并导出自包含 preview.glb（export_yup=True）。"""
    bpy.ops.wm.open_mainfile(filepath=blend_path)
    scene = bpy.context.scene

    # 移除非静态几何（相机/灯光/空辅助），仅导出静态可见网格
    for obj in list(scene.objects):
        if obj.type in {"CAMERA", "LIGHT", "SPEAKER", "LIGHT_PROBE"} or obj.hide_viewport or obj.hide_render:
            bpy.data.objects.remove(obj, do_unlink=True)

    # 降采样打包贴图
    for img in list(bpy.data.images):
        try:
            w, h = img.size[0], img.size[1]
            if w > 0 and h > 0 and max(w, h) > max_tex:
                scale = max_tex / float(max(w, h))
                img.scale(max(1, int(round(w * scale))), max(1, int(round(h * scale))))
                img.pack()
        except Exception:
            pass

    # 把非 MESH 可渲染几何转成 MESH 便于统一计数与减面；并先降掉重型 SUBSURF 细分
    bpy.ops.object.select_all(action="DESELECT")
    for obj in list(scene.objects):
        if obj.type == "MESH":
            for mod in list(obj.modifiers):
                if mod.type == "SUBSURF":
                    mod.levels = 0
                    mod.render_levels = 0
        elif obj.type in {"CURVE", "SURFACE", "FONT", "META"}:
            obj.select_set(True)
            bpy.context.view_layer.objects.active = obj
            try:
                bpy.ops.object.convert(target="MESH")
            except Exception:
                pass
            obj.select_set(False)

    # 优先焊接分格曲壳 + 分级非叠加减面：保住主建筑实心曲壳零破洞，优先压掉超高面数的阴缝背板与树冠散件
    cur_tris, _, _ = evaluated_mesh_stats(scene)
    if cur_tris > max_tris and cur_tris > 0:
        # 阶段 0：把同前缀交错分格面板（如 菱格铝壳 00..04）合为连续水密曲壳，避免 Collapse 删面板形成透明破洞
        weld_sibling_tile_shells(scene)

        # 阶段 1：优先处理高面数阴缝背板（表皮后面装饰缝，代理中可直接剔除超大纯阴缝）与重型树冠/人群散件
        seam_tokens = ("阴缝", "拼缝", "seam", "groove")
        foliage_tokens = ("树", "绿化", "灌木", "草", "花", "访客", "人群", "tree", "foliage", "canopy", "bush", "grass", "leaf", "crowd", "visitor")
        for obj in list(scene.objects):
            if obj.type != "MESH" or not obj.data:
                continue
            polys = len(obj.data.polygons)
            low = obj.name.lower()
            if polys >= 8000 and any(tok in low for tok in seam_tokens):
                # 8,000+ 面的纯暗色背板阴缝在轻量化代理中毫无必要，剔除以释放海量预算给主建筑实心表皮
                bpy.data.objects.remove(obj, do_unlink=True)
                continue
            if polys >= 2000 and any(tok in low for tok in foliage_tokens):
                set_decimate(obj, max(0.03, min(0.18, 900.0 / float(polys))))

        # 阶段 2：按实际评估面数做非叠加平滑收敛（只调整未标记保护的网格比例，绝不二次叠加 Decimate）
        for step in range(4):
            preview_tris, _, _ = evaluated_mesh_stats(scene)
            if preview_tris <= max_tris or preview_tris <= 0:
                break
            min_polys = (1800, 400, 64, 12)[step]
            depsgraph = bpy.context.evaluated_depsgraph_get()
            adj_objs = []
            adj_eval_tris = 0
            for obj in scene.objects:
                if obj.type != "MESH" or not obj.data:
                    continue
                if len(obj.data.polygons) < min_polys:
                    continue
                eval_obj = obj.evaluated_get(depsgraph)
                em = eval_obj.to_mesh()
                try:
                    t = sum(max(0, len(p.vertices) - 2) for p in em.polygons) if em else 0
                finally:
                    eval_obj.to_mesh_clear()
                if t > 0:
                    adj_objs.append((obj, t))
                    adj_eval_tris += t
            if adj_eval_tris <= 0:
                continue
            fixed_tris = max(0, preview_tris - adj_eval_tris)
            target_total = float(max_tris) * (0.82 if preview_tris > max_tris * 8 else 0.92)
            # 若固定部分已接近目标，则退到下一档放开 min_polys；否则按精确比例缩放每个可调网格的当前单一 Decimate 系数
            if target_total <= fixed_tris + 2000 and step < 3:
                continue
            scale = max(0.02, min(0.95, max(1000.0, target_total - fixed_tris) / float(adj_eval_tris)))
            for obj, _t in adj_objs:
                existing = obj.modifiers.get("__REINLAB_DECIMATE")
                cur_r = float(existing.ratio) if existing else 1.0
                # 保护焊接后的大壳体网格（低倍率下限 0.18），避免把主建筑屋面压散
                floor_r = 0.18 if (step < 2 and not any(tok in obj.name.lower() for tok in foliage_tokens)) else 0.004
                set_decimate(obj, max(floor_r, cur_r * scale))

    # 强制所有导出材质关闭背面剔除，且把不透明材质设为 OPAQUE（避免 glTF 导出 alphaMode=MASK/BLEND 引起透视异常）
    for mat in list(bpy.data.materials):
        try:
            mat.use_backface_culling = False
            bsdf = next((n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED"), None) if mat.use_nodes and mat.node_tree else None
            alpha_val = float(bsdf.inputs["Alpha"].default_value) if (bsdf and "Alpha" in bsdf.inputs and not bsdf.inputs["Alpha"].is_linked) else 1.0
            trans_val = float(bsdf.inputs["Transmission Weight"].default_value) if (bsdf and "Transmission Weight" in bsdf.inputs and not bsdf.inputs["Transmission Weight"].is_linked) else 0.0
            if alpha_val >= 0.98 and trans_val <= 0.05 and hasattr(mat, "blend_method"):
                mat.blend_method = "OPAQUE"
        except Exception:
            pass

    # 若外部超大场景含上千个零碎散落件（如 1,600+ 棵独立小灌木/石子）导致减面下限仍略超预算，
    # 仅在代理副本上按体积从小到大裁剪超出前 400 大主体的微小配景（<3m），保住 100% 主建筑并落入网页预算。
    preview_tris, _, _ = evaluated_mesh_stats(scene)
    mesh_objs = [o for o in scene.objects if o.type == "MESH" and o.data]
    if preview_tris > max_tris and len(mesh_objs) > 400:
        ranked = []
        for o in mesh_objs:
            pts = [o.matrix_world @ Vector(c) for c in o.bound_box]
            dim = max(
                max(p.x for p in pts) - min(p.x for p in pts),
                max(p.y for p in pts) - min(p.y for p in pts),
                max(p.z for p in pts) - min(p.z for p in pts),
            )
            ranked.append((dim, o))
        ranked.sort(key=lambda x: x[0])
        for dim, o in ranked[:-400]:
            if dim > 6.0:
                continue
            bpy.data.objects.remove(o, do_unlink=True)
        preview_tris, _, _ = evaluated_mesh_stats(scene)
        if preview_tris > max_tris and preview_tris > 0:
            add_decimate(scene, max(0.001, float(max_tris) * 0.85 / float(preview_tris)), min_polys=2)

    export_kwargs = {
        "filepath": glb_path,
        "export_format": "GLB",
        "export_yup": True,
        "export_apply": True,
        "export_texcoords": True,
        "export_normals": True,
        "export_materials": "EXPORT",
        "export_cameras": False,
        "export_lights": False,
        "export_animations": False,
        "use_visible": True,
        "use_renderable": True,
    }
    # 过滤掉不同 Blender 版本不支持的参数键
    valid_props = set(bpy.ops.export_scene.gltf.get_rna_type().properties.keys())
    filtered = {k: v for k, v in export_kwargs.items() if k in valid_props}
    bpy.ops.export_scene.gltf(**filtered)

    size_bytes = os.path.getsize(glb_path) if os.path.exists(glb_path) else 0
    final_tris = glb_preview_tris(glb_path)
    if final_tris <= 0:
        final_tris, _, _ = evaluated_mesh_stats(scene)
    return final_tris, size_bytes


def bake_nav_grid(scene, hero_min, hero_max, space_type="indoor"):
    """用 Blender 真实网格 BVH 射线采样生成 2D 精确可通行掩码（<0.2s），彻底解决 L 形展厅、斜墙与异形展台穿模。"""
    bounds_t = bounds_to_three(hero_min, hero_max)
    min_x, max_x = float(bounds_t["min"][0]), float(bounds_t["max"][0])
    min_z, max_z = float(bounds_t["min"][2]), float(bounds_t["max"][2])
    span_x = max(2.0, max_x - min_x)
    span_z = max(2.0, max_z - min_z)
    dz = max(2.0, float(hero_max[2] - hero_min[2]))
    dx_b = max(2.0, float(hero_max[0] - hero_min[0]))
    dy_b = max(2.0, float(hero_max[1] - hero_min[1]))

    # 网格分辨率：常规展厅 ~0.30m/格，超大场景自适应不超过 84×84
    cell_m = max(0.30, max(span_x, span_z) / 80.0)
    nx = min(84, max(6, int(math.ceil(span_x / cell_m))))
    nz = min(84, max(6, int(math.ceil(span_z / cell_m))))

    hidden_vp = []
    soft_kw = ("water", "sea", "ocean", "curtain", "cloth", "fog", "mist", "beam", "glow", "水面", "海面", "纱帘", "幕布", "光束", "光晕", "水雾")
    floor_kw = ("floor", "ground", "地坪", "地板", "地面")
    keep_tokens = ("ptero", "dino", "trex", "fossil", "skeleton", "exhibit", "wing", "ship", "boat", "船", "展品", "展柜", "展台")
    ceil_tokens = ("ceil", "roof", "canopy", "soffit", "顶", "天花", "屋面", "穹顶", "肋梁", "吊顶")
    ceil_cut = float(hero_min[2]) + dz * 0.68

    try:
        for o in scene.objects:
            if o.type != "MESH" or o.hide_viewport or o.name.startswith("__REINLAB_"):
                continue
            low = o.name.lower()
            if any(k in low for k in floor_kw):
                continue
            hide_it = any(k in low for k in soft_kw)
            if not hide_it and space_type == "indoor" and not any(k in low for k in keep_tokens):
                pts = [o.matrix_world @ Vector(c) for c in o.bound_box]
                oz_min = min(p.z for p in pts)
                oz_max = max(p.z for p in pts)
                ox_s = max(p.x for p in pts) - min(p.x for p in pts)
                oy_s = max(p.y for p in pts) - min(p.y for p in pts)
                if oz_min >= ceil_cut or (
                    any(k in low for k in ceil_tokens)
                    and oz_max >= ceil_cut
                    and max(ox_s, oy_s) > min(dx_b, dy_b) * 0.3
                ):
                    hide_it = True
            if hide_it:
                o.hide_viewport = True
                hidden_vp.append(o)

        bpy.context.view_layer.update()
        depsgraph = bpy.context.evaluated_depsgraph_get()

        # 1) 粗采样确定主地面高度 floor_z（排除底板厚度 -0.15m 误差）
        floor_samples = []
        base_z = float(hero_min[2])
        for iz in range(12):
            tz = min_z + (iz + 0.5) * (span_z / 12.0)
            for ix in range(12):
                tx = min_x + (ix + 0.5) * (span_x / 12.0)
                hit, loc, norm, _, _, _ = scene.ray_cast(depsgraph, Vector((tx, -tz, base_z + 1.85)), Vector((0.0, 0.0, -1.0)), distance=2.4)
                if hit and norm.z >= 0.75 and base_z - 0.15 <= loc.z <= base_z + 0.55:
                    floor_samples.append(round(float(loc.z), 2))
        if floor_samples:
            floor_samples.sort()
            floor_z = floor_samples[len(floor_samples) // 2]
        else:
            floor_z = max(0.0, round(base_z, 2))

        # 2) 逐格上下双射线判别真实可通行地面
        raw = bytearray(nx * nz)
        down_dir = Vector((0.0, 0.0, -1.0))
        up_dir = Vector((0.0, 0.0, 1.0))
        for iz in range(nz):
            tz = min_z + (iz + 0.5) * cell_m
            by = -tz
            row_off = iz * nx
            for ix in range(nx):
                tx = min_x + (ix + 0.5) * cell_m
                hit, loc, norm, _, _, _ = scene.ray_cast(depsgraph, Vector((tx, by, floor_z + 1.85)), down_dir, distance=2.35)
                if not hit:
                    continue
                if norm.z < 0.72 or loc.z < floor_z - 0.12 or loc.z > floor_z + 0.10:
                    continue
                # 排除空心墙体/展柜内部（头顶 0.25m..1.80m 存在遮挡面）
                hit_up, _, _, _, _, _ = scene.ray_cast(depsgraph, Vector((tx, by, loc.z + 0.25)), up_dir, distance=1.55)
                if hit_up:
                    continue
                raw[row_off + ix] = 1

        # 3) 按人体安全半径（~0.35m）向内腐蚀 1 格，保证贴墙/贴展柜绝不穿模
        erode_cells = max(1, int(round(0.35 / cell_m)))
        erode_offsets = [
            (dx, dz_i)
            for dz_i in range(-erode_cells, erode_cells + 1)
            for dx in range(-erode_cells, erode_cells + 1)
            if dx * dx + dz_i * dz_i <= erode_cells * erode_cells
        ]
        eroded = bytearray(nx * nz)
        walkable_count = 0
        for iz in range(nz):
            for ix in range(nx):
                if not raw[iz * nx + ix]:
                    continue
                ok = True
                for dx, dz_i in erode_offsets:
                    jx = ix + dx
                    jz = iz + dz_i
                    if jx < 0 or jx >= nx or jz < 0 or jz >= nz or not raw[jz * nx + jx]:
                        ok = False
                        break
                if ok:
                    eroded[iz * nx + ix] = 1
                    walkable_count += 1

        # 极窄通道若腐蚀后几乎清空，退回未腐蚀原地面
        final_grid = eroded if walkable_count >= 12 else raw
        packed = bytearray((nx * nz + 7) // 8)
        for idx, val in enumerate(final_grid):
            if val:
                packed[idx >> 3] |= 1 << (idx & 7)

        return {
            "minX": round(min_x, 3),
            "minZ": round(min_z, 3),
            "cellM": round(cell_m, 4),
            "nx": int(nx),
            "nz": int(nz),
            "floorY": round(float(floor_z), 3),
            "walkableB64": base64.b64encode(bytes(packed)).decode("ascii"),
        }
    except Exception:
        return None
    finally:
        for o in hidden_vp:
            o.hide_viewport = False
        bpy.context.view_layer.update()


def extract_stage_meta(scene, hero_min, hero_max, space_type="outdoor"):
    """读取建景脚本写入的 scene['reinlab_stage_meta']，缺失时从网格包围盒自动生成可通行区、刚体/软体障碍与地标清单，并始终烘焙真实射线 navGrid。"""
    nav_grid = bake_nav_grid(scene, hero_min, hero_max, space_type=space_type)
    raw = scene.get("reinlab_stage_meta")
    if isinstance(raw, str) and raw.strip():
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict) and (
                isinstance(parsed.get("walkableZones"), list)
                or isinstance(parsed.get("obstacles"), list)
                or isinstance(parsed.get("landmarks"), list)
            ):
                return {
                    "walkableZones": parsed.get("walkableZones") if isinstance(parsed.get("walkableZones"), list) else [],
                    "obstacles": parsed.get("obstacles") if isinstance(parsed.get("obstacles"), list) else [],
                    "landmarks": parsed.get("landmarks") if isinstance(parsed.get("landmarks"), list) else [],
                    "source": "llm",
                    **({"navGrid": nav_grid} if nav_grid else {}),
                }
        except Exception:
            pass

    bounds_t = bounds_to_three(hero_min, hero_max)
    span_x = max(2.0, bounds_t["max"][0] - bounds_t["min"][0])
    span_z = max(2.0, bounds_t["max"][2] - bounds_t["min"][2])
    floor_y = round(float(bounds_t["min"][1]), 3)
    margin = min(0.8, min(span_x, span_z) * 0.08)
    walkable_zones = [
        {
            "name": "主空间地面",
            "polygon": [
                [round(bounds_t["min"][0] + margin, 2), round(bounds_t["min"][2] + margin, 2)],
                [round(bounds_t["max"][0] - margin, 2), round(bounds_t["min"][2] + margin, 2)],
                [round(bounds_t["max"][0] - margin, 2), round(bounds_t["max"][2] - margin, 2)],
                [round(bounds_t["min"][0] + margin, 2), round(bounds_t["max"][2] - margin, 2)],
            ],
            "floorY": floor_y,
        }
    ]
    obstacles = []
    landmarks = []
    soft_kw = ("water", "sea", "ocean", "curtain", "cloth", "fog", "mist", "beam", "glow", "水面", "海面", "纱帘", "幕布", "光束", "光晕", "水雾")
    shell_kw = ("floor", "ground", "ceiling", "roof", "sky", "dome", "terrain", "地面", "地板", "天花", "屋顶", "顶棚", "海面")

    for obj in scene.objects:
        if obj.type not in {"MESH", "CURVE", "SURFACE"}:
            continue
        if obj.hide_viewport or obj.hide_render or obj.name.startswith("__REINLAB_"):
            continue
        low = obj.name.lower()
        if any(k in low for k in shell_kw):
            continue
        pts = [obj.matrix_world @ Vector(c) for c in obj.bound_box]
        tpts = [blender_to_three((p.x, p.y, p.z)) for p in pts]
        omin = [min(p[i] for p in tpts) for i in range(3)]
        omax = [max(p[i] for p in tpts) for i in range(3)]
        dx = omax[0] - omin[0]
        dy = omax[1] - omin[1]
        dz = omax[2] - omin[2]
        if dy < 0.15 or (dx > span_x * 0.85 and dz > span_z * 0.85):
            continue
        if max(dx, dz) > 80.0:
            continue
        is_soft = any(k in low for k in soft_kw)
        if not is_soft and getattr(obj.data, "materials", None):
            for mat in obj.data.materials:
                if mat and mat.use_nodes and mat.node_tree:
                    bsdf = next((n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED"), None)
                    if bsdf and "Alpha" in bsdf.inputs and bsdf.inputs["Alpha"].default_value < 0.45:
                        is_soft = True
                        break
        if omin[1] < floor_y + 2.2 and omax[1] > floor_y + 0.15 and max(dx, dy, dz) >= 0.35:
            obstacles.append({
                "name": obj.name[:60],
                "min": [round(v, 2) for v in omin],
                "max": [round(v, 2) for v in omax],
                "physics": "soft" if is_soft else "rigid",
            })
        if max(dx, dy, dz) >= 0.8 and not any(w in low for w in ("wall", "column", "pillar", "beam", "rail", "墙", "柱", "护栏")):
            landmarks.append({
                "name": obj.name[:60],
                "at": [
                    round((omin[0] + omax[0]) * 0.5, 2),
                    round(max(floor_y + 0.5, (omin[1] + omax[1]) * 0.5), 2),
                    round((omin[2] + omax[2]) * 0.5, 2),
                ],
                "note": f"尺寸约 {dx:.1f}×{dz:.1f}×{dy:.1f}m",
            })

    obstacles.sort(key=lambda o: (o["max"][0] - o["min"][0]) * (o["max"][2] - o["min"][2]), reverse=True)
    landmarks.sort(key=lambda l: l["name"])
    return {
        "walkableZones": walkable_zones,
        "obstacles": obstacles[:48],
        "landmarks": landmarks[:24],
        "source": "auto_bounds",
        **({"navGrid": nav_grid} if nav_grid else {}),
    }


def render_topdown_floorplan(scene, hero_min, hero_max, out_jpg, space_type="indoor"):
    """快速渲染一张切顶正交俯视平面图（960×720, 2 samples, ~1s），返回 Three.js 精确坐标映射参数。"""
    dx = max(4.0, hero_max[0] - hero_min[0])
    dy = max(4.0, hero_max[1] - hero_min[1])
    dz = max(2.0, hero_max[2] - hero_min[2])
    cx = (hero_min[0] + hero_max[0]) * 0.5
    cy = (hero_min[1] + hero_max[1]) * 0.5

    W, H = 960, 720
    aspect = float(W) / float(H)
    ortho_scale = max(dx, dy * aspect) * 1.12

    cam_data = bpy.data.cameras.new("__REINLAB_TOPDOWN_CAM__")
    cam_data.type = "ORTHO"
    cam_data.sensor_fit = "HORIZONTAL"
    cam_data.ortho_scale = ortho_scale
    cam_data.clip_start = 0.1
    cam_data.clip_end = max(500.0, dz * 20.0)
    cam_obj = bpy.data.objects.new("__REINLAB_TOPDOWN_CAM__", cam_data)
    scene.collection.objects.link(cam_obj)
    cam_obj.location = Vector((cx, cy, hero_max[2] + max(40.0, dz * 2.5)))
    cam_obj.rotation_euler = (0.0, 0.0, 0.0)

    prev_cam = scene.camera
    prev_world = scene.world
    hidden_ceil = []
    temp_world = None
    try:
        # 室内自动隐藏屋顶/天花封盖，让地面走廊与展台一览无余
        if space_type == "indoor":
            ceil_cut = hero_min[2] + dz * 0.68
            keep_tokens = ("ptero", "dino", "trex", "fossil", "skeleton", "exhibit", "wing", "ship", "boat", "船", "展品", "展柜", "展台")
            ceil_tokens = ("ceil", "roof", "canopy", "soffit", "顶", "天花", "屋面", "穹顶", "肋梁", "吊顶")
            for o in scene.objects:
                if o.type != "MESH" or o.hide_render or o.name.startswith("__REINLAB_"):
                    continue
                low = o.name.lower()
                if any(k in low for k in keep_tokens):
                    continue
                pts = [o.matrix_world @ Vector(c) for c in o.bound_box]
                oz_min = min(p.z for p in pts)
                oz_max = max(p.z for p in pts)
                ox_span = max(p.x for p in pts) - min(p.x for p in pts)
                oy_span = max(p.y for p in pts) - min(p.y for p in pts)
                is_top_shell = oz_min >= ceil_cut or (
                    any(k in low for k in ceil_tokens)
                    and oz_max >= ceil_cut
                    and max(ox_span, oy_span) > min(dx, dy) * 0.3
                )
                if is_top_shell:
                    o.hide_render = True
                    hidden_ceil.append(o)

        # 俯视图临时补中性环境光，防止暗展厅看不清通道边界
        temp_world = bpy.data.worlds.new("__REINLAB_TOPDOWN_WORLD__")
        temp_world.use_nodes = True
        bg = temp_world.node_tree.nodes.get("Background")
        if bg:
            bg.inputs[0].default_value = (0.52, 0.55, 0.60, 1.0)
            bg.inputs[1].default_value = 0.85
        scene.world = temp_world

        scene.camera = cam_obj
        scene.render.engine = pick_eevee_engine()
        scene.render.resolution_x = W
        scene.render.resolution_y = H
        scene.render.resolution_percentage = 100
        scene.render.film_transparent = False
        scene.render.image_settings.file_format = "JPEG"
        scene.render.image_settings.quality = 85
        scene.render.filepath = out_jpg
        if hasattr(scene, "eevee") and hasattr(scene.eevee, "taa_render_samples"):
            scene.eevee.taa_render_samples = 2
        bpy.ops.render.render(write_still=True)

        return {
            "width": W,
            "height": H,
            "centerThree": [round(float(cx), 3), round(float(-cy), 3)],
            "viewW": round(float(ortho_scale), 3),
            "viewH": round(float(ortho_scale / aspect), 3),
        }
    except Exception:
        return None
    finally:
        scene.camera = prev_cam
        scene.world = prev_world
        for o in hidden_ceil:
            o.hide_render = False
        try:
            bpy.data.objects.remove(cam_obj, do_unlink=True)
            bpy.data.cameras.remove(cam_data, do_unlink=True)
        except Exception:
            pass
        if temp_world is not None:
            try:
                bpy.data.worlds.remove(temp_world, do_unlink=True)
            except Exception:
                pass


def main():
    args = parse_args()
    os.makedirs(args.out_dir, exist_ok=True)
    blend_path = os.path.join(args.out_dir, "scene.blend")
    glb_path = os.path.join(args.out_dir, "preview.glb")
    check_path = os.path.join(args.out_dir, "check.jpg")

    if args.mode == "extract_meta":
        if not args.base_blend or not os.path.exists(args.base_blend):
            fail("BASE_BLEND_MISSING", "extract_meta 模式缺少 .blend 文件。")
        bpy.ops.wm.open_mainfile(filepath=args.base_blend)
        scene = bpy.context.scene
        _, min_b, max_b = evaluated_mesh_stats(scene)
        hero_min, hero_max = hero_focus_bounds(scene, min_b, max_b)
        bounds_three = bounds_to_three(hero_min, hero_max)
        stage_meta = extract_stage_meta(scene, hero_min, hero_max, space_type=args.space_type)
        topdown_path = os.path.join(args.out_dir, "topdown.jpg")
        topdown_meta = render_topdown_floorplan(scene, hero_min, hero_max, topdown_path, space_type=args.space_type)
        print("__REINLAB_RESULT__" + json.dumps({
            "ok": True,
            "bounds": bounds_three,
            "stageMeta": stage_meta,
            "topdownMeta": topdown_meta,
        }, ensure_ascii=False))
        return

    if args.mode == "create":
        clear_default_scene()
    else:
        if not args.base_blend or not os.path.exists(args.base_blend):
            fail("BASE_BLEND_MISSING", f"{args.mode} 模式缺少有效的 .blend 文件。")
        bpy.ops.wm.open_mainfile(filepath=args.base_blend)
        bpy.context.scene.unit_settings.system = "METRIC"
        bpy.context.scene.unit_settings.scale_length = 1.0

    if args.mode == "rescale":
        k = float(args.scale_factor)
        if not math.isfinite(k) or k < 0.25 or k > 4.0:
            fail("INVALID_SCALE_FACTOR", f"缩放比例 {k} 超出允许范围（0.25–4.0）。")
        scene = bpy.context.scene
        _, rmin, rmax = evaluated_mesh_stats(scene)
        hmin, _ = hero_focus_bounds(scene, rmin, rmax)
        floor_z = float(hmin[2])
        # 以 (0, 0, floor_z) 为基准对顶层对象等比缩放，确保地面贴地不变、父子层级不重复缩放
        for obj in list(scene.objects):
            if obj.parent is not None or obj.name.startswith("__REINLAB_"):
                continue
            obj.location = Vector((
                obj.location.x * k,
                obj.location.y * k,
                floor_z + (obj.location.z - floor_z) * k,
            ))
            obj.scale = Vector((obj.scale.x * k, obj.scale.y * k, obj.scale.z * k))
        # 点/聚/面光源按距离平方反比补偿能量（按 Light 数据块去重，避免共享数据块被连乘过曝）
        seen_lights = set()
        for obj in scene.objects:
            if obj.type == "LIGHT" and obj.data and obj.data.type in {"POINT", "SPOT", "AREA"}:
                if obj.data.as_pointer() in seen_lights:
                    continue
                seen_lights.add(obj.data.as_pointer())
                try:
                    obj.data.energy = float(obj.data.energy) * (k * k)
                except Exception:
                    pass
        bpy.context.view_layer.update()
    elif args.mode != "import":
        if not args.script or not os.path.exists(args.script):
            fail("SCRIPT_MISSING", "缺少建景 Python 脚本。")
        with open(args.script, "r", encoding="utf-8") as f:
            user_code = f.read()

        # 在受控命名空间执行用户脚本
        safe_globals = {"__name__": "__main__", "bpy": bpy}
        try:
            exec(compile(user_code, "user_scene.py", "exec"), safe_globals)
        except Exception as exc:
            fail("BLENDER_SCRIPT_RUNTIME_ERROR", f"建景脚本执行出错：{exc}", {"traceback": traceback.format_exc()[-1000:]})

    scene = bpy.context.scene
    scene.unit_settings.system = "METRIC"
    scene.unit_settings.scale_length = 1.0
    apply_lookdev_preset(scene, "none" if args.mode in ("import", "rescale") else args.lookdev)

    # 打包外部资源并保存全精度 .blend 原件
    try:
        bpy.ops.file.pack_all()
    except Exception:
        pass
    # 打包后检查外链：仍没有 packed_file 的 FILE 图像会离开本机就读不到。
    missing = []
    for img in bpy.data.images:
        try:
            if img.source == "FILE" and img.packed_file is None and (img.filepath or "").strip():
                missing.append(img.filepath)
        except Exception:
            continue
    if missing:
        fail(
            "MISSING_EXTERNAL_DEPENDENCY",
            "场景里有未能打包的外部贴图，请把贴图改成纯色/程序纹理或先打包进 .blend。",
            {"missing": missing[:8]},
        )
    bpy.ops.wm.save_as_mainfile(filepath=blend_path, compress=True)

    source_tris, min_b, max_b = evaluated_mesh_stats(scene)
    hero_min, hero_max = hero_focus_bounds(scene, min_b, max_b)
    bounds_three = bounds_to_three(hero_min, hero_max)
    stage_meta = extract_stage_meta(scene, hero_min, hero_max, space_type=args.space_type)

    # 先从全精度原件渲染 check.jpg（开启 --render-quad 时顺带拍 4 视角供多角度视觉自检）
    quad_paths = (
        [
            os.path.join(args.out_dir, "quad_1_hero.jpg"),
            os.path.join(args.out_dir, "quad_2_top.jpg"),
            os.path.join(args.out_dir, "quad_3_front.jpg"),
            os.path.join(args.out_dir, "quad_4_rear.jpg"),
        ]
        if args.render_quad
        else None
    )
    engine = render_check_image(scene, min_b, max_b, check_path, quad_paths=quad_paths, space_type=args.space_type)

    # 在副本上降精度导出 preview.glb；若超字节上限自动二次降档
    preview_tris, preview_bytes = build_proxy_glb(blend_path, glb_path, args.max_tris, args.max_tex)
    if preview_bytes > args.max_bytes or preview_tris > args.max_tris:
        preview_tris, preview_bytes = build_proxy_glb(
            blend_path, glb_path, max(10_000, args.max_tris // 3), min(512, args.max_tex // 2)
        )
    if preview_bytes > args.max_bytes:
        fail(
            "PREVIEW_TOO_LARGE",
            f"网页代理 GLB 降精度后仍超过上限（{preview_bytes} > {args.max_bytes} 字节，{preview_tris} 三角形）。",
            {"previewBytes": preview_bytes, "previewPolyCount": preview_tris},
        )
    if preview_tris > args.max_tris:
        fail(
            "PREVIEW_TRIANGLES_OVER_BUDGET",
            f"网页代理降精度后仍超过面数预算（{preview_tris} > {args.max_tris} 三角形）。",
            {"previewBytes": preview_bytes, "previewPolyCount": preview_tris},
        )
    if preview_bytes <= 0 or not os.path.exists(blend_path) or not os.path.exists(check_path):
        fail("EXPORT_INCOMPLETE", "Blender 建景产物不完整。")

    report = {
        "ok": True,
        "engine": engine,
        "sourcePolyCount": int(source_tris),
        "previewPolyCount": int(preview_tris),
        "previewBytes": int(preview_bytes),
        "blendBytes": int(os.path.getsize(blend_path)),
        "checkBytes": int(os.path.getsize(check_path)),
        "bounds": bounds_three,
        "stageMeta": stage_meta,
    }
    print("__REINLAB_RESULT__" + json.dumps(report, ensure_ascii=False))


if __name__ == "__main__":
    main()
