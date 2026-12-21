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
from mathutils import Matrix, Quaternion, Vector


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


def set_smooth(obj):
    if obj and obj.type == "MESH" and obj.data:
        try:
            for poly in obj.data.polygons:
                poly.use_smooth = True
        except Exception:
            pass


def build_mannequin(scene, name, height_m, rgb, pose="stand"):
    """14 关节电影预演关节人偶（分节骨盆/脊柱/胸廓风衣/头颈发型/双节膝肘四肢），支持速度耦合步态与独立预判转头 LookAt。"""
    root = bpy.data.objects.new(f"__RL_CAST_{name}", None)
    scene.collection.objects.link(root)

    s = max(0.8, min(2.4, float(height_m))) / 1.70
    cloth_mat = make_material(f"__RL_CLOTH_{name}", rgb, 0.52)
    coat_dark = (max(0.04, rgb[0] * 0.72), max(0.04, rgb[1] * 0.72), max(0.04, rgb[2] * 0.72))
    coat_mat = make_material(f"__RL_COAT_{name}", coat_dark, 0.58)
    skin_mat = make_material(f"__RL_SKIN_{name}", (0.88, 0.75, 0.65), 0.48)
    hair_mat = make_material(f"__RL_HAIR_{name}", (0.10, 0.09, 0.11), 0.55)
    dark_mat = make_material(f"__RL_PANT_{name}", (0.14, 0.16, 0.21), 0.62)
    shoe_mat = make_material(f"__RL_SHOE_{name}", (0.09, 0.09, 0.10), 0.45)

    def add_mesh(pname, kind, loc, scale, mat, parent, rot=(0.0, 0.0, 0.0)):
        if kind == "sphere":
            bpy.ops.mesh.primitive_uv_sphere_add(segments=18, ring_count=12, radius=0.5, location=(0, 0, 0))
        elif kind == "cyl":
            bpy.ops.mesh.primitive_cylinder_add(vertices=18, radius=0.5, depth=1.0, location=(0, 0, 0))
        elif kind == "cone":
            bpy.ops.mesh.primitive_cone_add(vertices=18, radius1=0.5, radius2=0.38, depth=1.0, location=(0, 0, 0))
        else:
            bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0, 0, 0))
        obj = bpy.context.active_object
        obj.name = f"__RL_{name}_{pname}"
        obj.parent = parent
        obj.location = (loc[0] * s, loc[1] * s, loc[2] * s)
        obj.scale = (scale[0] * s, scale[1] * s, scale[2] * s)
        obj.rotation_euler = rot
        obj.data.materials.append(mat)
        set_smooth(obj)
        return obj

    def add_joint(jname, loc, parent):
        j = bpy.data.objects.new(f"__RL_{name}_{jname}", None)
        j.parent = parent
        j.location = (loc[0] * s, loc[1] * s, loc[2] * s)
        scene.collection.objects.link(j)
        return j

    sit_drop = -0.38 if pose == "sit" else 0.0
    pelvis = add_joint("Pelvis", (0.0, 0.0, 0.90 + sit_drop), root)
    add_mesh("PelvisMesh", "sphere", (0.0, 0.0, 0.0), (0.31, 0.20, 0.18), dark_mat, pelvis)
    # 风衣下摆（挂骨盆，随步伐微摆）
    add_mesh("CoatHem", "cone", (0.0, 0.0, -0.15), (0.39, 0.25, 0.34), coat_mat, pelvis)

    # 脊柱与胸廓（独立接收 torsoTwistDeg 与呼吸微动）
    spine = add_joint("Spine", (0.0, 0.0, 0.08), pelvis)
    add_mesh("Waist", "cyl", (0.0, 0.0, 0.10), (0.28, 0.19, 0.22), cloth_mat, spine)
    add_mesh("Chest", "sphere", (0.0, 0.01, 0.30), (0.38, 0.23, 0.34), cloth_mat, spine)
    add_mesh("Collar", "cyl", (0.0, 0.0, 0.46), (0.16, 0.15, 0.07), coat_mat, spine)

    # 颈与头（独立接收 headYawDeg / headPitchDeg 预判看展）
    neck = add_joint("Neck", (0.0, 0.01, 0.49), spine)
    add_mesh("NeckCyl", "cyl", (0.0, 0.0, 0.05), (0.105, 0.105, 0.11), skin_mat, neck)
    head = add_joint("HeadJoint", (0.0, 0.0, 0.11), neck)
    add_mesh("Cranium", "sphere", (0.0, 0.01, 0.08), (0.175, 0.205, 0.225), skin_mat, head)
    # 发型廓形（后脑与头顶深色短发/长发感，让正背面一眼可辨）
    add_mesh("HairCap", "sphere", (0.0, -0.025, 0.105), (0.188, 0.210, 0.205), hair_mat, head)
    add_mesh("HairBack", "sphere", (0.0, -0.075, 0.03), (0.155, 0.11, 0.17), hair_mat, head)
    # 鼻梁前向微凸（Blender +Y 为正面）
    add_mesh("Nose", "sphere", (0.0, 0.105, 0.065), (0.032, 0.042, 0.040), skin_mat, head)

    joints = {"pelvis": pelvis, "spine": spine, "neck": neck, "head": head}
    for side, sx in (("L", -1.0), ("R", 1.0)):
        # 髋 -> 大腿 -> 膝 -> 小腿 + 鞋
        hip = add_joint(f"Hip{side}", (sx * 0.095, 0.0, -0.03), pelvis)
        add_mesh(f"Thigh{side}", "cyl", (0.0, 0.0, -0.21), (0.135, 0.145, 0.42), dark_mat, hip)
        add_mesh(f"KneeCap{side}", "sphere", (0.0, 0.0, -0.42), (0.115, 0.12, 0.115), dark_mat, hip)
        knee = add_joint(f"Knee{side}", (0.0, 0.0, -0.42), hip)
        add_mesh(f"Shin{side}", "cyl", (0.0, 0.0, -0.20), (0.105, 0.115, 0.40), dark_mat, knee)
        add_mesh(f"Shoe{side}", "sphere", (0.0, 0.045, -0.415), (0.10, 0.23, 0.085), shoe_mat, knee)
        if pose == "sit":
            hip.rotation_euler = (math.radians(86), 0.0, 0.0)
            knee.rotation_euler = (math.radians(-84), 0.0, 0.0)
        joints[f"hip_{side}"] = hip
        joints[f"knee_{side}"] = knee

        # 肩 -> 上臂 -> 肘 -> 前臂 + 手
        sh = add_joint(f"Sh{side}", (sx * 0.215, 0.0, 0.40), spine)
        add_mesh(f"Deltoid{side}", "sphere", (0.0, 0.0, -0.01), (0.115, 0.115, 0.115), cloth_mat, sh)
        add_mesh(f"UpperArm{side}", "cyl", (0.0, 0.0, -0.15), (0.092, 0.095, 0.29), cloth_mat, sh)
        elbow = add_joint(f"Elbow{side}", (0.0, 0.0, -0.29), sh)
        add_mesh(f"ElbowBall{side}", "sphere", (0.0, 0.0, 0.0), (0.082, 0.082, 0.082), cloth_mat, elbow)
        add_mesh(f"ForeArm{side}", "cyl", (0.0, 0.0, -0.135), (0.078, 0.080, 0.26), cloth_mat, elbow)
        add_mesh(f"Hand{side}", "sphere", (0.0, 0.01, -0.28), (0.068, 0.085, 0.095), skin_mat, elbow)
        elbow.rotation_euler = (math.radians(14), 0.0, 0.0)
        joints[f"sh_{side}"] = sh
        joints[f"elbow_{side}"] = elbow

    return root, joints, s, (0.90 + sit_drop) * s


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


def iter_action_fcurves(act):
    fcs = getattr(act, "fcurves", None)
    if fcs is not None:
        return list(fcs)
    out = []
    if hasattr(act, "layers"):
        for layer in act.layers:
            for strip in getattr(layer, "strips", []):
                for bag in getattr(strip, "channelbags", []):
                    out.extend(getattr(bag, "fcurves", []))
    return out


def strip_kimodo_root_xy(top_nodes):
    """仅剥离 Kimodo 顶层根节点的水平 (X, Y) 物体位移动画，绝不误伤子关节局部位置，保留竖直 Z 起伏与所有关节旋转。"""
    for node in top_nodes:
        ad = getattr(node, "animation_data", None)
        act = ad.action if ad else None
        if not act:
            continue
        for fc in iter_action_fcurves(act):
            if fc.data_path == "location" and fc.array_index in (0, 1):
                if not fc.keyframe_points:
                    continue
                v0 = fc.keyframe_points[0].co.y
                for kp in fc.keyframe_points:
                    kp.co.y = v0
                    kp.handle_left.y = v0
                    kp.handle_right.y = v0
                fc.update()


def strip_armature_root_xy(act, arm_obj):
    """仅剥离蒙皮骨架根骨骼的水平（世界 X/Y）位移，按骨骼 rest 矩阵把位移投回骨骼局部空间，精准保留竖直 Z 起伏且不伤子骨。"""
    if not act or not arm_obj or arm_obj.type != "ARMATURE":
        return
    fcs = iter_action_fcurves(act)
    # 按 pose.bones["name"].location 分组，只处理最顶层带位移动画的根骨
    by_bone = {}
    for fc in fcs:
        m = re.match(r'^pose\.bones\["(.+)"\]\.location$', fc.data_path)
        if not m:
            continue
        bname = m.group(1)
        by_bone.setdefault(bname, {})[fc.array_index] = fc
    if not by_bone:
        return
    # 挑深度最浅的动画根骨（parent is None 或祖先深度最小）
    def bone_depth(bname):
        b = arm_obj.data.bones.get(bname)
        d = 0
        while b and b.parent:
            d += 1
            b = b.parent
        return d
    root_bname = min(by_bone.keys(), key=bone_depth)
    axis_fcs = by_bone[root_bname]
    if not all(ax in axis_fcs for ax in (0, 1, 2)):
        return
    bone = arm_obj.data.bones.get(root_bname)
    if not bone:
        return
    # 骨骼局部 -> 骨架世界（Z-up）旋转阵（忽略平移，仅做方向投影）
    rot_to_world = (arm_obj.matrix_world.to_3x3() @ bone.matrix_local.to_3x3()).normalized()
    rot_to_local = rot_to_world.inverted()
    f0, f1, f2 = axis_fcs[0], axis_fcs[1], axis_fcs[2]
    n_kps = min(len(f0.keyframe_points), len(f1.keyframe_points), len(f2.keyframe_points))
    if n_kps < 2:
        return
    v0 = Vector((f0.keyframe_points[0].co.y, f1.keyframe_points[0].co.y, f2.keyframe_points[0].co.y))
    for k in range(n_kps):
        vk = Vector((f0.keyframe_points[k].co.y, f1.keyframe_points[k].co.y, f2.keyframe_points[k].co.y))
        dw = rot_to_world @ (vk - v0)
        # 清掉世界水平 (dw.x, dw.y)，保留竖直步态起伏 dw.z
        v_clean = v0 + (rot_to_local @ Vector((0.0, 0.0, dw.z)))
        for ax, fc in ((0, f0), (1, f1), (2, f2)):
            kp = fc.keyframe_points[k]
            delta = v_clean[ax] - kp.co.y
            kp.co.y = v_clean[ax]
            kp.handle_left.y += delta
            kp.handle_right.y += delta
    f0.update()
    f1.update()
    f2.update()


def build_kimodo_rig(scene, name, glb_path, height_m, rgb, total_frames, strip_root_xy=False):
    """
    PRD 51 §3：导入 Kimodo SOMA/G1 GLB（节点父子树动画，无 mesh/skin），
    自动校正高度、扣首帧水平根位移并落地 Z=0，按镜头时长重映射关键帧，给所有关节与骨段生成可见躯干/肢体网格。
    当 strip_root_xy=True 时仅剥离顶层根节点水平位移，让真实动作自然叠加在防穿模 waypoints 走位上。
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
    if strip_root_xy:
        strip_kimodo_root_xy(top_nodes)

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
                cursor = 1
                for act, st in loaded_steps:
                    step_f = max(2, int(round(float(st.get("durationSec", 1.5)) * float(fps))))
                    strip = track.strips.new(act.name, cursor, act)
                    if hasattr(strip, "action_slot") and getattr(act, "slots", None):
                        strip.action_slot = act.slots[0]
                    orig_len = max(1.0, float(strip.action_frame_end - strip.action_frame_start))
                    spd = max(0.1, float(st.get("speed", 1.0)))
                    strip.scale = max(0.05, (float(step_f) / orig_len) / spd)
                    strip.frame_end = float(cursor + step_f)
                    cursor += step_f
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


def build_auto_locomotion_rig(scene, name, glb_path, walk_glb_path, idle_glb_path, height_m, rgb, doll_frames, fps):
    """
    自动将 Mesh2Motion 真实蒙皮人形（human/model.glb）按双轨 NLA（底层全时长 idle + 上层 walk 区间交叉淡入淡出）驱动，
    绝不出现首帧或切点回落 T-pose，并精确剥离根骨水平位移保留竖直步态起伏。
    """
    if not doll_frames:
        return None
    before = set(scene.objects)
    bpy.ops.import_scene.gltf(filepath=glb_path)
    imported = [o for o in scene.objects if o not in before]
    if not imported:
        return None
    target_arm = next((o for o in imported if o.type == "ARMATURE"), None)
    if not target_arm:
        for o in imported:
            bpy.data.objects.remove(o, do_unlink=True)
        return None

    def load_clip_action(apath):
        if not apath or not os.path.exists(apath):
            return None
        b_objs = set(scene.objects)
        b_acts = set(bpy.data.actions)
        try:
            bpy.ops.import_scene.gltf(filepath=apath)
        except Exception:
            return None
        new_acts = [a for a in bpy.data.actions if a not in b_acts]
        for tmp_o in [o for o in scene.objects if o not in b_objs]:
            bpy.data.objects.remove(tmp_o, do_unlink=True)
        if not new_acts:
            return None
        strip_armature_root_xy(new_acts[0], target_arm)
        return new_acts[0]

    walk_act = load_clip_action(walk_glb_path)
    idle_act = load_clip_action(idle_glb_path) or walk_act
    if not walk_act and not idle_act:
        for o in imported:
            bpy.data.objects.remove(o, do_unlink=True)
        return None
    walk_act = walk_act or idle_act

    # 双轨 NLA：底层铺满全镜头 idle（永远兜底，杜绝 T-pose），上层只在 walking 区间叠放 walk 并平滑交叉淡入淡出
    ad = target_arm.animation_data_create()
    n_frames = len(doll_frames)
    base_scale = float(fps) / 24.0

    idle_track = ad.nla_tracks.new()
    idle_track.name = f"__RL_IDLE_{name}"
    idle_strip = idle_track.strips.new(idle_act.name, 1, idle_act)
    if hasattr(idle_strip, "action_slot") and getattr(idle_act, "slots", None):
        idle_strip.action_slot = idle_act.slots[0]
    idle_orig = max(1.0, float(idle_strip.action_frame_end - idle_strip.action_frame_start))
    idle_strip.scale = max(0.2, base_scale)
    idle_strip.repeat = max(1.0, (float(n_frames) + 2.0) / max(1.0, idle_orig * idle_strip.scale))
    idle_strip.frame_end = float(n_frames + 1)
    idle_strip.blend_in = 0.0
    idle_strip.blend_out = 0.0

    walk_runs = []
    i = 0
    while i < n_frames:
        if not bool(doll_frames[i].get("walking")):
            i += 1
            continue
        j = i + 1
        while j < n_frames and bool(doll_frames[j].get("walking")):
            j += 1
        avg_spd = sum(float(doll_frames[k].get("speedMps", 1.0)) for k in range(i, j)) / max(1, j - i)
        walk_runs.append((i + 1, j, avg_spd))
        i = j

    if walk_runs:
        walk_track = ad.nla_tracks.new()
        walk_track.name = f"__RL_WALK_{name}"
        for f_start, f_end, avg_spd in walk_runs:
            span = max(1, f_end - f_start + 1)
            strip = walk_track.strips.new(walk_act.name, int(f_start), walk_act)
            if hasattr(strip, "action_slot") and getattr(walk_act, "slots", None):
                strip.action_slot = walk_act.slots[0]
            orig_len = max(1.0, float(strip.action_frame_end - strip.action_frame_start))
            spd_factor = max(0.55, min(1.8, avg_spd / 1.15))
            strip.scale = max(0.2, base_scale / spd_factor)
            cycle_len = max(1.0, orig_len * strip.scale)
            strip.repeat = max(1.0, float(span) / cycle_len)
            strip.frame_end = float(f_start + span)
            # 首帧/末帧不淡出（保持与底层完整姿态），只在镜头内部的走↔停过渡做 3 帧柔和 cross-fade
            strip.blend_in = 0.0 if f_start <= 1 else min(3.0, span * 0.25)
            strip.blend_out = 0.0 if f_end >= n_frames else min(3.0, span * 0.25)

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

    outer_root = bpy.data.objects.new(f"__RL_AUTORIG_OUTER_{name}", None)
    scene.collection.objects.link(outer_root)
    norm_root = bpy.data.objects.new(f"__RL_AUTORIG_NORM_{name}", None)
    norm_root.parent = outer_root
    norm_root.rotation_euler = (0.0, 0.0, math.pi)
    norm_root.scale = (scale_k, scale_k, scale_k)
    norm_root.location = (0.0, 0.0, -min_z * scale_k if math.isfinite(min_z) else 0.0)
    scene.collection.objects.link(norm_root)

    cloth_mat = make_material(f"__RL_ACLOTH_{name}", rgb, 0.56)
    for top in top_nodes:
        top.parent = norm_root
    for o in imported:
        if o.type == "MESH":
            set_smooth(o)
            # 替换 Mesh2Motion 默认解剖肌理贴图为统一角色衣色哑光材质，电影预演观感更干净自然
            o.data.materials.clear()
            o.data.materials.append(cloth_mat)
    bpy.context.view_layer.update()
    return outer_root, target_arm


def apply_armature_head_lookat(arm_obj, doll_frames):
    """在蒙皮骨架上叠加一条 COMBINE 模式四元数 NLA 轨，按骨骼 rest 矩阵把世界偏航/俯仰精确映射到头/颈局部四元数，兼容行走动画。"""
    if not arm_obj or arm_obj.type != "ARMATURE" or not arm_obj.pose or not doll_frames:
        return
    head_pb = None
    neck_pb = None
    for pb in arm_obj.pose.bones:
        low = pb.name.lower()
        if "head" in low and head_pb is None:
            head_pb = pb
        elif "neck" in low and neck_pb is None:
            neck_pb = pb
    if head_pb is None and neck_pb is None:
        return
    has_look = any(abs(float(df.get("headYawDeg", 0))) > 1.0 or abs(float(df.get("headPitchDeg", 0))) > 1.0 for df in doll_frames)
    if not has_look:
        return
    try:
        bpy.context.view_layer.update()
        # 计算每个骨骼局部空间中对应的角色世界轴（角色面朝 Blender +Y，右=+X，上=+Z）
        def bone_axes(pb):
            world_m = (arm_obj.matrix_world.to_3x3() @ pb.bone.matrix_local.to_3x3()).normalized()
            inv_m = world_m.inverted()
            yaw_axis = (inv_m @ Vector((0.0, 0.0, 1.0))).normalized()
            pitch_axis = (inv_m @ Vector((1.0, 0.0, 0.0))).normalized()
            return yaw_axis, pitch_axis

        axes_map = {}
        for pb in (neck_pb, head_pb):
            if pb:
                pb.rotation_mode = "QUATERNION"
                axes_map[pb.name] = bone_axes(pb)

        ad = arm_obj.animation_data_create()
        look_act = bpy.data.actions.new(f"__RL_LOOKAT_{arm_obj.name}")
        prev_action = ad.action
        ad.action = look_act
        for i, df in enumerate(doll_frames):
            f_no = i + 1
            hy = math.radians(float(df.get("headYawDeg", 0.0)))
            hp = math.radians(float(df.get("headPitchDeg", 0.0)))
            pairs = []
            if neck_pb and head_pb:
                pairs = [(neck_pb, 0.35), (head_pb, 0.65)]
            elif head_pb:
                pairs = [(head_pb, 1.0)]
            elif neck_pb:
                pairs = [(neck_pb, 1.0)]
            for pb, w in pairs:
                y_ax, p_ax = axes_map[pb.name]
                # 右转=-hy 绕世界+Z；抬头=+hp 绕世界+X
                q = Quaternion(y_ax, -hy * w) @ Quaternion(p_ax, hp * w)
                pb.rotation_quaternion = q
                pb.keyframe_insert(data_path="rotation_quaternion", frame=f_no)
        ad.action = prev_action
        look_track = ad.nla_tracks.new()
        look_track.name = f"__RL_LOOKAT_TRK_{arm_obj.name}"
        st = look_track.strips.new(look_act.name, 1, look_act)
        if hasattr(st, "action_slot") and getattr(look_act, "slots", None):
            st.action_slot = look_act.slots[0]
        st.blend_type = "COMBINE"
    except Exception:
        pass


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

    use_dof = bool(spec.get("dof", True))
    fstop = max(1.2, min(22.0, float(spec.get("fstop", 4.0))))
    if use_dof:
        cam_data.dof.use_dof = True
        cam_data.dof.aperture_fstop = fstop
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
        if use_dof and cf.get("focusDistance") is not None:
            cam_data.dof.focus_distance = max(0.4, float(cf["focusDistance"]))
            cam_data.dof.keyframe_insert(data_path="focus_distance", frame=frame_no)

    # 2) 导入演员与动作（Kimodo GLB / 蒙皮 GLB / 自动 Mesh2Motion 蒙皮 / 14 关节人偶）
    for idx, member in enumerate(spec.get("cast", [])):
        name = f"P{idx}_{member.get('name', 'Actor')}"
        height_m = float(member.get("heightM", 1.68))
        rgb = member.get("color", [0.22, 0.38, 0.56])
        motion = member.get("motion", {"kind": "mannequin"})
        doll_frames = member.get("frames", [])
        pose = member.get("pose", "stand")

        root = None
        joints = None
        mannequin_scale = 1.0
        pelvis_base_z = 0.90
        if motion.get("kind") == "kimodo" and motion.get("glbPath") and os.path.exists(motion["glbPath"]):
            try:
                root = build_kimodo_rig(
                    scene,
                    name,
                    motion["glbPath"],
                    height_m,
                    rgb,
                    total_frames,
                    strip_root_xy=bool(motion.get("stripRootXY", False)),
                )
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
        elif motion.get("kind") == "auto_rig" and motion.get("glbPath") and os.path.exists(motion["glbPath"]):
            try:
                res_auto = build_auto_locomotion_rig(
                    scene,
                    name,
                    motion["glbPath"],
                    motion.get("walkGlbPath"),
                    motion.get("idleGlbPath"),
                    height_m,
                    rgb,
                    doll_frames,
                    fps,
                )
                if res_auto:
                    root, auto_arm = res_auto
                    apply_armature_head_lookat(auto_arm, doll_frames)
            except Exception:
                root = None

        if root is None:
            root, joints, mannequin_scale, pelvis_base_z = build_mannequin(scene, name, height_m, rgb, pose=pose)

        for i, df in enumerate(doll_frames):
            frame_no = i + 1
            loc = df["location"]
            root.location = (loc[0], loc[1], loc[2])
            root.rotation_euler = (0.0, 0.0, float(df["rotZ"]))
            root.keyframe_insert(data_path="location", frame=frame_no)
            root.keyframe_insert(data_path="rotation_euler", frame=frame_no)
            if joints:
                t_sec = i / float(max(1, fps))
                speed = float(df.get("speedMps", 1.0 if df.get("walking") else 0.0))
                amp = min(1.0, speed / 0.78) if df.get("walking") else 0.0
                phase = float(df.get("stridePhase", t_sec * 2.0 * math.pi * 1.25))
                s_p = math.sin(phase)
                c_p = math.cos(phase)

                # 骨盆垂直步态微起伏 + 自然呼吸，零木桩感
                bob = (0.024 * abs(s_p) * amp + 0.004 * math.sin(t_sec * 2.1)) * mannequin_scale
                sway_roll = math.radians(2.8) * s_p * amp
                joints["pelvis"].location = (0.0, 0.0, pelvis_base_z + bob)
                joints["pelvis"].rotation_euler = (-math.radians(3.0) * amp, sway_roll, 0.0)
                joints["pelvis"].keyframe_insert(data_path="location", frame=frame_no)
                joints["pelvis"].keyframe_insert(data_path="rotation_euler", frame=frame_no)

                # 上身微转 + 反向肩摆（行走微前倾为负 X）
                torso_twist = -math.radians(float(df.get("torsoTwistDeg", 0.0)))
                shoulder_counter = math.radians(5.0) * s_p * amp
                joints["spine"].rotation_euler = (-math.radians(2.5) * amp + math.radians(0.8) * math.sin(t_sec * 2.1), 0.0, torso_twist + shoulder_counter)
                joints["spine"].keyframe_insert(data_path="rotation_euler", frame=frame_no)

                # 独立头颈预判看展（Blender +Z 绕轴：右转=-yaw；仰头=+pitch）
                hy = -math.radians(float(df.get("headYawDeg", 0.0)))
                hp = math.radians(float(df.get("headPitchDeg", 0.0)))
                joints["neck"].rotation_euler = (hp * 0.4, 0.0, hy * 0.4)
                joints["head"].rotation_euler = (hp * 0.6, 0.0, hy * 0.6)
                joints["neck"].keyframe_insert(data_path="rotation_euler", frame=frame_no)
                joints["head"].keyframe_insert(data_path="rotation_euler", frame=frame_no)

                if pose == "sit":
                    joints["hip_L"].rotation_euler = (math.radians(86), 0.0, 0.0)
                    joints["hip_R"].rotation_euler = (math.radians(86), 0.0, 0.0)
                    joints["knee_L"].rotation_euler = (math.radians(-84), 0.0, 0.0)
                    joints["knee_R"].rotation_euler = (math.radians(-84), 0.0, 0.0)
                    joints["sh_L"].rotation_euler = (math.radians(10), 0.0, 0.0)
                    joints["sh_R"].rotation_euler = (math.radians(10), 0.0, 0.0)
                    joints["elbow_L"].rotation_euler = (math.radians(35), 0.0, 0.0)
                    joints["elbow_R"].rotation_euler = (math.radians(35), 0.0, 0.0)
                else:
                    hip_l = math.radians(26.0) * s_p * amp
                    hip_r = -hip_l
                    # 摆动腿迈步前摆（cos(phase)>0 时左腿前摆）自然屈膝，落地支撑腿稳固微伸直
                    knee_l = -math.radians(42.0) * max(0.0, c_p) * amp - math.radians(4.0) * amp
                    knee_r = -math.radians(42.0) * max(0.0, -c_p) * amp - math.radians(4.0) * amp
                    sh_l = -math.radians(20.0) * s_p * amp
                    sh_r = math.radians(20.0) * s_p * amp
                    elb_l = math.radians(12.0 + 18.0 * max(0.0, -s_p) * amp)
                    elb_r = math.radians(12.0 + 18.0 * max(0.0, s_p) * amp)
                    joints["hip_L"].rotation_euler = (hip_l, 0.0, 0.0)
                    joints["hip_R"].rotation_euler = (hip_r, 0.0, 0.0)
                    joints["knee_L"].rotation_euler = (knee_l, 0.0, 0.0)
                    joints["knee_R"].rotation_euler = (knee_r, 0.0, 0.0)
                    joints["sh_L"].rotation_euler = (sh_l, math.radians(-4), 0.0)
                    joints["sh_R"].rotation_euler = (sh_r, math.radians(4), 0.0)
                    joints["elbow_L"].rotation_euler = (elb_l, 0.0, 0.0)
                    joints["elbow_R"].rotation_euler = (elb_r, 0.0, 0.0)
                for k_j in ("hip_L", "hip_R", "knee_L", "knee_R", "sh_L", "sh_R", "elbow_L", "elbow_R"):
                    joints[k_j].keyframe_insert(data_path="rotation_euler", frame=frame_no)

    # 3) 配置渲染引擎、轻度电影运动模糊（仅高帧率启用，12fps 预演禁用避免拖影糊掉展品）并输出
    engine = pick_engine(spec.get("engine", "eevee"))
    scene.render.engine = engine
    if output_mode == "video" and bool(spec.get("motionBlur", True)) and fps >= 20:
        try:
            scene.render.use_motion_blur = True
            scene.render.motion_blur_shutter = 0.16
        except Exception:
            pass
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
