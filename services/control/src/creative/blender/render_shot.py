"""
PRD 51 §3：可信 Blender 无头镜头预演渲染驱动（全精度 .blend + Kimodo/Mesh2Motion 人物动作 + 逐帧机位 -> 帧序列 / 单帧）。
渲染出的帧序列由 Node 侧 FFmpeg 统一压制 H.264 MP4，规避不同 Blender 发行版 FFmpeg 编码差异。
"""
import argparse
import json
import math
import os
import re
import sys
import traceback

import bpy
from mathutils import Matrix, Vector


def parse_args():
    argv = sys.argv
    if "--" in argv:
        argv = argv[argv.index("--") + 1 :]
    else:
        argv = []
    p = argparse.ArgumentParser()
    p.add_argument("--blend", required=True)
    p.add_argument("--spec", required=True)
    p.add_argument("--out-dir", required=True)
    return p.parse_args(argv)


def fail(code, message, extra=None):
    payload = {"ok": False, "code": code, "message": str(message)}
    if extra:
        payload.update(extra)
    print("__REINLAB_RESULT__" + json.dumps(payload, ensure_ascii=False))
    sys.exit(1)


def pick_engine(wanted):
    engines = [e.identifier for e in bpy.types.RenderSettings.bl_rna.properties["engine"].enum_items]
    if wanted == "cycles" and "CYCLES" in engines:
        return "CYCLES"
    for name in ("BLENDER_EEVEE_NEXT", "BLENDER_EEVEE"):
        if name in engines:
            return name
    return engines[0] if engines else "BLENDER_EEVEE"


def make_material(name, rgb, roughness=0.45):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    bsdf = mat.node_tree.nodes.get("Principled BSDF")
    if bsdf:
        bsdf.inputs["Base Color"].default_value = (rgb[0], rgb[1], rgb[2], 1.0)
        bsdf.inputs["Roughness"].default_value = roughness
    return mat


def build_mannequin(scene, name, height_m, rgb, pose="stand"):
    """干净的人体比例人偶（立绘衣色 + 肤色头手 + 深色鞋），带行走摆臂支持。"""
    root = bpy.data.objects.new(f"__RL_CAST_{name}", None)
    scene.collection.objects.link(root)

    s = max(0.8, min(2.4, float(height_m))) / 1.70
    cloth_mat = make_material(f"__RL_CLOTH_{name}", rgb, 0.55)
    skin_mat = make_material(f"__RL_SKIN_{name}", (0.87, 0.74, 0.65), 0.50)
    dark_mat = make_material(f"__RL_PANT_{name}", (0.14, 0.16, 0.20), 0.65)

    def add_part(pname, kind, loc, scale, mat, parent=root):
        if kind == "sphere":
            bpy.ops.mesh.primitive_uv_sphere_add(segments=16, ring_count=10, radius=0.5, location=(0, 0, 0))
        elif kind == "cyl":
            bpy.ops.mesh.primitive_cylinder_add(vertices=16, radius=0.5, depth=1.0, location=(0, 0, 0))
        else:
            bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0, 0, 0))
        obj = bpy.context.active_object
        obj.name = f"__RL_{name}_{pname}"
        obj.parent = parent
        obj.location = (loc[0] * s, loc[1] * s, loc[2] * s)
        obj.scale = (scale[0] * s, scale[1] * s, scale[2] * s)
        obj.data.materials.append(mat)
        return obj

    sit_drop = -0.36 if pose == "sit" else 0.0
    # 躯干（风衣/上衣）
    add_part("Torso", "cyl", (0, 0, 1.15 + sit_drop), (0.36, 0.22, 0.58), cloth_mat)
    # 下摆/大衣下段
    add_part("Coat", "cyl", (0, 0, 0.76 + sit_drop), (0.38, 0.24, 0.34), cloth_mat)
    # 头 + 颈
    add_part("Head", "sphere", (0, 0, 1.58 + sit_drop), (0.20, 0.22, 0.24), skin_mat)
    # 腿 + 臂（父在关节空物体以便行走时自然摆动）
    limbs = {}
    for side, sx in (("L", -1.0), ("R", 1.0)):
        hip = bpy.data.objects.new(f"__RL_{name}_Hip{side}", None)
        hip.parent = root
        hip.location = (sx * 0.10 * s, 0, (0.82 + sit_drop) * s)
        scene.collection.objects.link(hip)
        add_part(f"Leg{side}", "cyl", (0, 0, -0.40), (0.12, 0.13, 0.80), dark_mat, parent=hip)
        if pose == "sit":
            hip.rotation_euler = (math.radians(82), 0, 0)
        limbs[f"leg_{side}"] = hip

        sh = bpy.data.objects.new(f"__RL_{name}_Sh{side}", None)
        sh.parent = root
        sh.location = (sx * 0.23 * s, 0, (1.36 + sit_drop) * s)
        scene.collection.objects.link(sh)
        add_part(f"Arm{side}", "cyl", (0, 0, -0.28), (0.09, 0.09, 0.56), cloth_mat, parent=sh)
        limbs[f"arm_{side}"] = sh

    return root, limbs


def rescale_new_actions(before_actions, total_frames):
    """将新导入的 30fps Kimodo/GLB 动画关键帧按比例映射到镜头 1..total_frames（24fps），避免速度错位或截断。"""
    new_actions = [a for a in bpy.data.actions if a not in before_actions]
    if not new_actions or total_frames <= 1:
        return
    min_x, max_x = float("inf"), float("-inf")
    fcurves_all = []
    for act in new_actions:
        fcs = getattr(act, "fcurves", None)
        if fcs is None and hasattr(act, "layers"):
            # Blender 5.x slotted Action API 兼容
            fcs = []
            for layer in act.layers:
                for strip in getattr(layer, "strips", []):
                    for bag in getattr(strip, "channelbags", []):
                        fcs.extend(getattr(bag, "fcurves", []))
        for fc in fcs or []:
            fcurves_all.append(fc)
            for kp in fc.keyframe_points:
                if kp.co.x < min_x: min_x = kp.co.x
                if kp.co.x > max_x: max_x = kp.co.x
    span = max_x - min_x
    if not math.isfinite(span) or span <= 1e-4:
        return
    scale = float(total_frames - 1) / span
    for fc in fcurves_all:
        for kp in fc.keyframe_points:
            kp.co.x = 1.0 + (kp.co.x - min_x) * scale
            kp.handle_left.x = 1.0 + (kp.handle_left.x - min_x) * scale
            kp.handle_right.x = 1.0 + (kp.handle_right.x - min_x) * scale
        fc.update()


def build_kimodo_rig(scene, name, glb_path, height_m, rgb, total_frames):
    """
    PRD 51 §3：导入 Kimodo SOMA/G1 GLB（节点父子树动画，无 mesh/skin），
    自动校正高度、扣首帧水平根位移并落地 Z=0，按镜头时长重映射关键帧，给所有关节与骨段生成可见躯干/肢体网格。
    """
    before = set(scene.objects)
    before_actions = set(bpy.data.actions)
    bpy.ops.import_scene.gltf(filepath=glb_path)
    rescale_new_actions(before_actions, total_frames)
    imported = [o for o in scene.objects if o not in before]
    if not imported:
        return None

    # 找顶层导入节点
    imp_set = set(imported)
    top_nodes = [o for o in imported if o.parent not in imp_set]

    # 在第 1 帧评估静止/首帧关节世界坐标，计算高度、最低脚底 Z 与左右关节朝向校准
    scene.frame_set(1)
    bpy.context.view_layer.update()
    pts = [o.matrix_world.translation.copy() for o in imported]
    zs = [p.z for p in pts]
    xs = [p.x for p in pts]
    ys = [p.y for p in pts]
    raw_h = max(zs) - min(zs) if zs else 1.68
    scale_k = float(height_m) / raw_h if raw_h > 0.2 else 1.0
    min_z = min(zs) if zs else 0.0
    cx0 = sum(xs) / len(xs) if xs else 0.0
    cy0 = sum(ys) / len(ys) if ys else 0.0

    # 校准首帧水平朝向到 Blender +Y（对应 Three.js facing=0 朝 -Z；右手系左侧应朝 -X 即角度 pi）
    l_re = re.compile(r"(^|[_.\s])l($|[_.\s0-9])|left", re.I)
    r_re = re.compile(r"(^|[_.\s])r($|[_.\s0-9])|right", re.I)
    l_pts = [o.matrix_world.translation.copy() for o in imported if l_re.search(o.name)]
    r_pts = [o.matrix_world.translation.copy() for o in imported if r_re.search(o.name)]
    yaw_fix = 0.0
    if l_pts and r_pts:
        l_avg = sum(l_pts, Vector((0.0, 0.0, 0.0))) / len(l_pts)
        r_avg = sum(r_pts, Vector((0.0, 0.0, 0.0))) / len(r_pts)
        lat = l_avg - r_avg
        if math.hypot(lat.x, lat.y) > 1e-4:
            yaw_fix = math.pi - math.atan2(lat.y, lat.x)

    # 先按世界高度找出最高关节（近似头部）
    highest = max(imported, key=lambda o: o.matrix_world.translation.z)

    # 三层根（与前端 stage-assets.ts root -> align -> shift -> inner 同构）：
    # outer_root 放世界 at/facing；norm_root 负责朝向校准与缩放；shift_root 扣首帧偏移与贴地 Z=0
    outer_root = bpy.data.objects.new(f"__RL_KIMODO_OUTER_{name}", None)
    scene.collection.objects.link(outer_root)
    norm_root = bpy.data.objects.new(f"__RL_KIMODO_NORM_{name}", None)
    norm_root.parent = outer_root
    norm_root.rotation_euler = (0.0, 0.0, yaw_fix)
    norm_root.scale = (scale_k, scale_k, scale_k)
    scene.collection.objects.link(norm_root)
    shift_root = bpy.data.objects.new(f"__RL_KIMODO_SHIFT_{name}", None)
    shift_root.parent = norm_root
    shift_root.location = (-cx0, -cy0, -min_z)
    scene.collection.objects.link(shift_root)

    for top in top_nodes:
        top.parent = shift_root

    # 为每个关节节点和父子连杆生成可见几何体（衣服主色 + 头部高光）
    cloth_mat = make_material(f"__RL_KCLOTH_{name}", rgb, 0.45)
    head_mat = make_material(f"__RL_KHEAD_{name}", (0.87, 0.74, 0.65), 0.45)
    joint_r = 0.045 / max(0.2, scale_k)
    limb_r = 0.036 / max(0.2, scale_k)

    for node in imported:
        if node.type == "MESH":
            continue
        is_head = (node == highest) or ("head" in node.name.lower())
        r = joint_r * (2.2 if is_head else 1.0)
        bpy.ops.mesh.primitive_uv_sphere_add(segments=12, ring_count=8, radius=r, location=(0, 0, 0))
        sph = bpy.context.active_object
        sph.name = f"__RL_KJ_{node.name}"
        sph.parent = node
        sph.data.materials.append(head_mat if is_head else cloth_mat)

        # 与父节点之间连一根圆柱肢干（挂在父节点下，指向子节点）
        par = node.parent
        if par in imp_set:
            vec = node.location.copy()
            dist = vec.length
            if 0.03 < dist < 1.2:
                is_torso = any(k in node.name.lower() for k in ("spine", "chest", "pelvis", "torso"))
                bpy.ops.mesh.primitive_cylinder_add(
                    vertices=12,
                    radius=limb_r * (2.4 if is_torso else 1.0),
                    depth=dist,
                    location=(0, 0, 0),
                )
                cyl = bpy.context.active_object
                cyl.name = f"__RL_KL_{node.name}"
                cyl.parent = par
                cyl.location = vec * 0.5
                cyl.rotation_mode = "QUATERNION"
                cyl.rotation_quaternion = vec.to_track_quat("Z", "Y")
                cyl.data.materials.append(cloth_mat)

    return outer_root


def build_skinned_glb_rig(scene, name, glb_path, height_m, rgb, total_frames, fps, anim_steps=None):
    """导入 Mesh2Motion 等带蒙皮 GLB 人物及动作轨，校正高度与脚底 Z=0 并挂在 outer_root 下。"""
    before = set(scene.objects)
    bpy.ops.import_scene.gltf(filepath=glb_path)
    imported = [o for o in scene.objects if o not in before]
    if not imported:
        return None

    target_arm = next((o for o in imported if o.type == "ARMATURE"), None)
    loaded_steps = []
    if target_arm and anim_steps:
        before_all_actions = set(bpy.data.actions)
        for st in anim_steps:
            apath = st.get("glbPath")
            if not apath or not os.path.exists(apath):
                continue
            b_objs = set(scene.objects)
            b_acts = set(bpy.data.actions)
            try:
                bpy.ops.import_scene.gltf(filepath=apath)
            except Exception:
                continue
            new_acts = [a for a in bpy.data.actions if a not in b_acts]
            for tmp_o in [o for o in scene.objects if o not in b_objs]:
                bpy.data.objects.remove(tmp_o, do_unlink=True)
            if new_acts:
                loaded_steps.append((new_acts[0], st))
        if loaded_steps:
            ad = target_arm.animation_data_create()
            if len(loaded_steps) == 1:
                act = loaded_steps[0][0]
                ad.action = act
                if hasattr(ad, "action_slot") and getattr(act, "slots", None):
                    ad.action_slot = act.slots[0]
                rescale_new_actions(before_all_actions, total_frames)
            else:
                track = ad.nla_tracks.new()
                track.name = f"__RL_M2M_{name}"
                cursor = 1.0
                for act, st in loaded_steps:
                    span_f = max(2.0, float(st.get("durationSec", 1.5)) * float(fps))
                    strip = track.strips.new(act.name, int(round(cursor)), act)
                    if hasattr(strip, "action_slot") and getattr(act, "slots", None):
                        strip.action_slot = act.slots[0]
                    orig_len = max(1.0, strip.action_frame_end - strip.action_frame_start)
                    spd = max(0.1, float(st.get("speed", 1.0)))
                    strip.scale = max(0.05, (span_f / orig_len) / spd)
                    strip.frame_end = cursor + span_f
                    cursor += span_f
        else:
            # 指定了动作段但无有效动作轨：清理模型并回退到人偶避免静态 T-pose 滑行
            for o in imported:
                bpy.data.objects.remove(o, do_unlink=True)
            return None

    imp_set = set(imported)
    top_nodes = [o for o in imported if o.parent not in imp_set]
    scene.frame_set(1)
    bpy.context.view_layer.update()

    min_z, max_z = float("inf"), float("-inf")
    for o in imported:
        if o.type == "MESH":
            for corner in o.bound_box:
                w = o.matrix_world @ Vector(corner)
                if w.z < min_z: min_z = w.z
                if w.z > max_z: max_z = w.z
    raw_h = (max_z - min_z) if max_z > min_z else 1.70
    scale_k = float(height_m) / raw_h if raw_h > 0.2 else 1.0

    outer_root = bpy.data.objects.new(f"__RL_RIG_OUTER_{name}", None)
    scene.collection.objects.link(outer_root)
    norm_root = bpy.data.objects.new(f"__RL_RIG_NORM_{name}", None)
    norm_root.parent = outer_root
    # Mesh2Motion 模型默认朝 +Z，经 glTF Y-up 导入后朝 -Y，绕 Z 转 180° 对齐 Blender +Y
    norm_root.rotation_euler = (0.0, 0.0, math.pi)
    norm_root.scale = (scale_k, scale_k, scale_k)
    norm_root.location = (0.0, 0.0, -min_z * scale_k if math.isfinite(min_z) else 0.0)
    scene.collection.objects.link(norm_root)

    cloth_mat = make_material(f"__RL_RCLOTH_{name}", rgb, 0.5)
    for top in top_nodes:
        top.parent = norm_root
    for o in imported:
        if o.type == "MESH" and not o.data.materials:
            o.data.materials.append(cloth_mat)
    return outer_root


def main():
    args = parse_args()
    os.makedirs(args.out_dir, exist_ok=True)
    with open(args.spec, "r", encoding="utf-8") as f:
        spec = json.load(f)

    bpy.ops.wm.open_mainfile(filepath=args.blend)
    scene = bpy.context.scene
    fps = int(spec.get("fps", 24))
    width = int(spec.get("width", 1280))
    height = int(spec.get("height", 720))
    output_mode = spec.get("output", "video")
    cam_frames = spec.get("cameraFrames", [])
    total_frames = max(1, len(cam_frames))

    scene.render.fps = fps
    scene.frame_start = 1
    scene.frame_end = total_frames
    scene.render.resolution_x = width
    scene.render.resolution_y = height
    scene.render.resolution_percentage = 100

    # 无灯光时补柔和默认日光+环境，有灯光的原件保留作者真实布光
    has_lights = any(o.type == "LIGHT" and not o.hide_render for o in scene.objects)
    if not has_lights:
        sun_data = bpy.data.lights.new("__RL_RENDER_SUN", type="SUN")
        sun_data.energy = 2.8
        sun_obj = bpy.data.objects.new("__RL_RENDER_SUN", sun_data)
        sun_obj.rotation_euler = (math.radians(52), 0.0, math.radians(32))
        scene.collection.objects.link(sun_obj)
    if scene.world is None:
        w = bpy.data.worlds.new("__RL_RENDER_WORLD")
        w.use_nodes = True
        bg = w.node_tree.nodes.get("Background")
        if bg:
            bg.inputs[0].default_value = (0.14, 0.18, 0.24, 1.0)
            bg.inputs[1].default_value = 0.75
        scene.world = w

    # 1) 建受控相机并按 TS 预求值的逐帧位姿插帧（与 Three.js 像素级同源）
    cam_data = bpy.data.cameras.new("__RL_SHOT_CAM")
    cam_data.sensor_fit = "HORIZONTAL"
    cam_data.sensor_width = 36.0
    cam_data.clip_start = 0.05
    cam_data.clip_end = 400.0
    cam_obj = bpy.data.objects.new("__RL_SHOT_CAM", cam_data)
    cam_obj.rotation_mode = "QUATERNION"
    scene.collection.objects.link(cam_obj)
    scene.camera = cam_obj

    for i, cf in enumerate(cam_frames):
        frame_no = i + 1
        loc = cf["location"]
        m3 = cf["matrix3"]
        rot_quat = Matrix((m3[0], m3[1], m3[2])).to_quaternion()
        cam_obj.location = (loc[0], loc[1], loc[2])
        cam_obj.rotation_quaternion = rot_quat
        cam_data.lens = float(cf["lensMm"])
        cam_obj.keyframe_insert(data_path="location", frame=frame_no)
        cam_obj.keyframe_insert(data_path="rotation_quaternion", frame=frame_no)
        cam_data.keyframe_insert(data_path="lens", frame=frame_no)

    # 2) 导入演员与动作（Kimodo GLB / 蒙皮 GLB / 比例人偶）
    for idx, member in enumerate(spec.get("cast", [])):
        name = f"P{idx}_{member.get('name', 'Actor')}"
        height_m = float(member.get("heightM", 1.68))
        rgb = member.get("color", [0.22, 0.38, 0.56])
        motion = member.get("motion", {"kind": "mannequin"})
        doll_frames = member.get("frames", [])
        pose = member.get("pose", "stand")

        root = None
        limbs = None
        if motion.get("kind") == "kimodo" and motion.get("glbPath") and os.path.exists(motion["glbPath"]):
            try:
                root = build_kimodo_rig(scene, name, motion["glbPath"], height_m, rgb, total_frames)
            except Exception:
                root = None
        elif motion.get("kind") == "glb" and motion.get("glbPath") and os.path.exists(motion["glbPath"]):
            try:
                root = build_skinned_glb_rig(
                    scene,
                    name,
                    motion["glbPath"],
                    height_m,
                    rgb,
                    total_frames,
                    fps,
                    anim_steps=motion.get("animSteps"),
                )
            except Exception:
                root = None

        if root is None:
            root, limbs = build_mannequin(scene, name, height_m, rgb, pose=pose)

        for i, df in enumerate(doll_frames):
            frame_no = i + 1
            loc = df["location"]
            root.location = (loc[0], loc[1], loc[2])
            root.rotation_euler = (0.0, 0.0, float(df["rotZ"]))
            root.keyframe_insert(data_path="location", frame=frame_no)
            root.keyframe_insert(data_path="rotation_euler", frame=frame_no)
            if limbs:
                if df.get("walking"):
                    phase = (i / float(fps)) * 2.0 * math.pi * 1.4
                    swing = math.radians(24.0) * math.sin(phase)
                    limbs["leg_L"].rotation_euler = (swing, 0, 0)
                    limbs["leg_R"].rotation_euler = (-swing, 0, 0)
                    limbs["arm_L"].rotation_euler = (-swing * 0.7, 0, 0)
                    limbs["arm_R"].rotation_euler = (swing * 0.7, 0, 0)
                else:
                    leg_rest = math.radians(82) if pose == "sit" else 0.0
                    limbs["leg_L"].rotation_euler = (leg_rest, 0, 0)
                    limbs["leg_R"].rotation_euler = (leg_rest, 0, 0)
                    limbs["arm_L"].rotation_euler = (0, 0, 0)
                    limbs["arm_R"].rotation_euler = (0, 0, 0)
                for lb in limbs.values():
                    lb.keyframe_insert(data_path="rotation_euler", frame=frame_no)

    # 3) 配置渲染引擎并输出
    engine = pick_engine(spec.get("engine", "eevee"))
    scene.render.engine = engine
    if hasattr(scene, "eevee"):
        if hasattr(scene.eevee, "taa_render_samples"):
            scene.eevee.taa_render_samples = int(spec.get("samples", 4 if output_mode == "video" else 16))
        # 视频预演关闭屏幕空间光追以换取 3x 渲染速度，单帧校验图保留完整效果
        if output_mode == "video" and hasattr(scene.eevee, "use_raytracing"):
            scene.eevee.use_raytracing = False
    if engine == "CYCLES":
        scene.cycles.samples = int(spec.get("samples", 16))
        scene.cycles.use_denoising = True

    if output_mode == "still":
        still_frame = max(1, min(total_frames, int(spec.get("stillFrame", 1))))
        scene.frame_set(still_frame)
        still_path = os.path.join(args.out_dir, "still.jpg")
        scene.render.image_settings.file_format = "JPEG"
        scene.render.image_settings.quality = 90
        scene.render.filepath = still_path
        bpy.ops.render.render(write_still=True)
        print("__REINLAB_RESULT__" + json.dumps({"ok": True, "engine": engine, "output": "still", "frames": 1, "stillPath": still_path}), flush=True)
        return

    frames_dir = os.path.join(args.out_dir, "frames")
    os.makedirs(frames_dir, exist_ok=True)
    scene.render.image_settings.file_format = "JPEG"
    scene.render.image_settings.quality = 86
    scene.render.filepath = os.path.join(frames_dir, "f_")

    rendered_count = [0]
    def on_frame_done(_scene, _depsgraph=None):
        rendered_count[0] += 1
        print("__REINLAB_PROGRESS__" + json.dumps({"done": rendered_count[0], "total": total_frames}), flush=True)

    bpy.app.handlers.render_post.append(on_frame_done)
    print("__REINLAB_PROGRESS__" + json.dumps({"done": 0, "total": total_frames}), flush=True)
    try:
        bpy.ops.render.render(animation=True)
    finally:
        if on_frame_done in bpy.app.handlers.render_post:
            bpy.app.handlers.render_post.remove(on_frame_done)

    # 验证首帧存在并复制成 poster.jpg
    first_frame = os.path.join(frames_dir, "f_0001.jpg")
    if not os.path.exists(first_frame):
        fail("RENDER_EMPTY", "Blender 渲染未产出首帧图像。")

    print(
        "__REINLAB_RESULT__"
        + json.dumps(
            {
                "ok": True,
                "engine": engine,
                "output": "video",
                "frames": total_frames,
                "fps": fps,
                "width": width,
                "height": height,
                "framesDir": frames_dir,
                "posterPath": first_frame,
            }
        )
    )


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        fail("BLENDER_RENDER_ERROR", f"Blender 渲染异常：{exc}", {"traceback": traceback.format_exc()[-1000:]})
