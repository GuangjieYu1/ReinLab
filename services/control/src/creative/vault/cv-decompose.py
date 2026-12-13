#!/usr/bin/env python3
"""
ReinLab 5199 Prototype · Multi-Scene + Multi-Character + Multi-Angle Clean Reference CV Pipeline
100% Commercial-Safe Open Source Stack (MIT / Apache-2.0 / BSD-3-Clause):
  - PySceneDetect (BSD-3-Clause): shot boundary detection & black-frame filtering
  - rtmlib YOLOX-m + RTMPose-m Halpe26 (Apache-2.0): multi-person detection & 26-pt pose/framing/yaw
  - supervision ByteTrack (MIT): within-shot multi-person tracklet association
  - OpenCV Zoo YuNet + SFace (Apache-2.0): lightweight ONNX face detection & 128-d Face Re-ID
  - scipy (BSD): foreground-masked background scene clustering + dual-path Face/Body Re-ID
  - rembg (MIT): single-person transparent cutout for 3D modeling & turnaround sheet generation
  - OpenCV Set-of-Mark (Apache-2.0): C1/C2 colored box overlays for zero-confusion VLM motion/performance
"""

import argparse
import json
import math
import os
import sys
import time
from collections import defaultdict
from pathlib import Path

import cv2
import numpy as np
from PIL import Image
from scipy.cluster.hierarchy import fcluster, linkage
from scipy.optimize import linear_sum_assignment
from scipy.spatial.distance import pdist
from scenedetect import ContentDetector, SceneManager, open_video
from rtmlib import YOLOX, RTMPose

CACHE_DIR = Path.home() / ".cache" / "reinlab-cv"
YUNET_PATH = CACHE_DIR / "face_detection_yunet_2023mar.onnx"
SFACE_PATH = CACHE_DIR / "face_recognition_sface_2021dec.onnx"
RTMLIB_CKPT = Path.home() / ".cache" / "rtmlib" / "hub" / "checkpoints"

# High-contrast BGR colors for Set-of-Mark (C1..C6)
SOM_COLORS_BGR = [
    (68, 68, 239),   # C1 Red (#ef4444)
    (246, 130, 59),  # C2 Blue (#3b82f6)
    (94, 197, 34),   # C3 Green (#22c55e)
    (11, 158, 245),  # C4 Amber (#f59e0b)
    (247, 85, 168),  # C5 Purple (#a855f7)
    (212, 182, 6),   # C6 Cyan (#06b6d4)
]
SOM_COLOR_NAMES = ["红框", "蓝框", "绿框", "橙框", "紫框", "青框"]


def log(msg: str) -> None:
    print(f"[cv-v2] {msg}", file=sys.stderr, flush=True)


def cosine_sim(a: np.ndarray, b: np.ndarray) -> float:
    na = float(np.linalg.norm(a))
    nb = float(np.linalg.norm(b))
    if na < 1e-8 or nb < 1e-8:
        return 0.0
    return float(np.dot(a, b) / (na * nb))


def clamp_box(box, w: int, h: int):
    x1, y1, x2, y2 = [float(v) for v in box]
    x1 = max(0, min(w - 1, int(round(x1))))
    y1 = max(0, min(h - 1, int(round(y1))))
    x2 = max(x1 + 1, min(w, int(round(x2))))
    y2 = max(y1 + 1, min(h, int(round(y2))))
    return [x1, y1, x2, y2]


def expand_box(box, w: int, h: int, pad_x=0.14, pad_top=0.16, pad_bottom=0.12):
    x1, y1, x2, y2 = box
    bw = max(1, x2 - x1)
    bh = max(1, y2 - y1)
    return clamp_box(
        [x1 - bw * pad_x, y1 - bh * pad_top, x2 + bw * pad_x, y2 + bh * pad_bottom],
        w,
        h,
    )


def box_iou(a, b) -> float:
    ix1, iy1 = max(a[0], b[0]), max(a[1], b[1])
    ix2, iy2 = min(a[2], b[2]), min(a[3], b[3])
    inter = max(0, ix2 - ix1) * max(0, iy2 - iy1)
    if inter <= 0:
        return 0.0
    area_a = max(1, (a[2] - a[0]) * (a[3] - a[1]))
    area_b = max(1, (b[2] - b[0]) * (b[3] - b[1]))
    return inter / float(area_a + area_b - inter)


def sharpness_score(img_bgr: np.ndarray) -> float:
    if img_bgr is None or img_bgr.size == 0:
        return 0.0
    h, w = img_bgr.shape[:2]
    if h < 16 or w < 16:
        return 0.0
    scale = min(1.0, 256.0 / max(h, w))
    if scale < 1.0:
        small = cv2.resize(img_bgr, (max(16, int(w * scale)), max(16, int(h * scale))), interpolation=cv2.INTER_AREA)
    else:
        small = img_bgr
    gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
    lap = float(cv2.Laplacian(gray, cv2.CV_64F).var())
    # Normalize smoothly into [0, 1]
    return float(min(1.0, math.log1p(lap) / 6.5))


def is_black_frame(frame_bgr: np.ndarray) -> bool:
    gray = cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2GRAY)
    mean_v = float(gray.mean())
    std_v = float(gray.std())
    # Reject pure black frames AND pure white flash transitions
    if mean_v < 14.0 and std_v < 13.0:
        return True
    if mean_v > 235.0 and std_v < 25.0:
        return True
    return False


def has_flash_wipe(frame_bgr: np.ndarray) -> bool:
    """Detect bright white transition wipe bands (e.g. vertical flash transitions between clips)."""
    gray = cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2GRAY)
    bright_ratio = float(np.count_nonzero(gray > 244)) / float(gray.size)
    return bright_ratio > 0.14


def save_resized_jpeg(img_bgr: np.ndarray, out_path: Path, max_edge: int = 960, quality: int = 90) -> tuple[int, int]:
    h, w = img_bgr.shape[:2]
    scale = min(1.0, float(max_edge) / max(h, w))
    out = cv2.resize(img_bgr, (max(2, int(round(w * scale))), max(2, int(round(h * scale)))), interpolation=cv2.INTER_AREA) if scale < 1.0 else img_bgr
    out_path.parent.mkdir(parents=True, exist_ok=True)
    cv2.imwrite(str(out_path), out, [cv2.IMWRITE_JPEG_QUALITY, quality])
    return int(out.shape[1]), int(out.shape[0])


def read_frame_at(cap: cv2.VideoCapture, frame_idx: int):
    cap.set(cv2.CAP_PROP_POS_FRAMES, max(0, int(frame_idx)))
    ok, frame = cap.read()
    return frame if ok and frame is not None else None


# ── Step 1: Shot Detection & Foreground-Masked Background Feature ─────────────

def detect_shots(video_path: str, total_frames: int, fps: float) -> list[dict]:
    video = open_video(video_path)
    sm = SceneManager()
    sm.add_detector(ContentDetector(threshold=25.0, min_scene_len=max(6, int(round(fps * 0.35)))))
    sm.detect_scenes(video, show_progress=False)
    scene_list = sm.get_scene_list()
    if not scene_list:
        return [
            {
                "shot_id": "shot_01",
                "start_frame": 0,
                "end_frame": max(0, total_frames - 1),
                "start_sec": 0.0,
                "end_sec": round(total_frames / max(1.0, fps), 3),
            }
        ]
    shots = []
    for idx, (start_tc, end_tc) in enumerate(scene_list):
        sf = int(getattr(start_tc, "frame_num", start_tc.get_frames()))
        ef = max(sf + 1, int(getattr(end_tc, "frame_num", end_tc.get_frames())) - 1)
        shots.append(
            {
                "shot_id": f"shot_{idx + 1:02d}",
                "start_frame": sf,
                "end_frame": ef,
                "start_sec": round(sf / max(1.0, fps), 3),
                "end_sec": round(ef / max(1.0, fps), 3),
            }
        )
    return shots


def background_signature(frame_bgr: np.ndarray, person_boxes: list[list[int]]) -> np.ndarray:
    """Compute foreground-masked 3x3 spatial HSV + Lab + edge signature for scene clustering."""
    h, w = frame_bgr.shape[:2]
    small_w, small_h = 256, max(144, int(round(256 * h / max(1, w))))
    small = cv2.resize(frame_bgr, (small_w, small_h), interpolation=cv2.INTER_AREA)
    mask = np.ones((small_h, small_w), dtype=np.uint8) * 255
    sx = small_w / float(w)
    sy = small_h / float(h)
    for box in person_boxes:
        bx1, by1, bx2, by2 = expand_box(box, w, h, 0.08, 0.08, 0.08)
        x1, y1 = int(bx1 * sx), int(by1 * sy)
        x2, y2 = int(bx2 * sx), int(by2 * sy)
        mask[max(0, y1):min(small_h, y2), max(0, x1):min(small_w, x2)] = 0
    # If foreground covers >88% of image (extreme close-up), keep outer border unmasked
    if float(np.count_nonzero(mask)) / float(mask.size) < 0.12:
        border = max(12, min(small_h, small_w) // 7)
        mask[:border, :] = 255
        mask[-border:, :] = 255
        mask[:, :border] = 255
        mask[:, -border:] = 255

    hsv = cv2.cvtColor(small, cv2.COLOR_BGR2HSV)
    lab = cv2.cvtColor(small, cv2.COLOR_BGR2LAB)
    gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
    gx = cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3)
    mag, ang = cv2.cartToPolar(gx, gy, angleInDegrees=True)

    feats = []
    # Global background HSV (18x6 = 108) + Lab (8x8 = 64)
    h_hsv = cv2.calcHist([hsv], [0, 1], mask, [16, 6], [0, 180, 0, 256]).flatten()
    h_hsv /= (np.linalg.norm(h_hsv) + 1e-6)
    h_lab = cv2.calcHist([lab], [0, 1, 2], mask, [4, 4, 4], [0, 256, 0, 256, 0, 256]).flatten()
    h_lab /= (np.linalg.norm(h_lab) + 1e-6)
    feats.append(h_hsv * 1.1)
    feats.append(h_lab * 1.2)

    # 2x2 spatial grid color + edge orientation to capture room layout & lighting
    for gy_i in range(2):
        for gx_i in range(2):
            ry1, ry2 = gy_i * small_h // 2, (gy_i + 1) * small_h // 2
            rx1, rx2 = gx_i * small_w // 2, (gx_i + 1) * small_w // 2
            sub_m = mask[ry1:ry2, rx1:rx2]
            if np.count_nonzero(sub_m) < 25:
                feats.append(np.zeros(24, dtype=np.float32))
                continue
            sh = cv2.calcHist([hsv[ry1:ry2, rx1:rx2]], [0, 2], sub_m, [8, 2], [0, 180, 0, 256]).flatten()
            sh /= (np.linalg.norm(sh) + 1e-6)
            sub_ang = ang[ry1:ry2, rx1:rx2][sub_m > 0]
            sub_mag = mag[ry1:ry2, rx1:rx2][sub_m > 0]
            eh, _ = np.histogram(sub_ang, bins=8, range=(0, 360), weights=sub_mag)
            eh = eh.astype(np.float32)
            eh /= (np.linalg.norm(eh) + 1e-6)
            feats.append(np.concatenate([sh * 0.8, eh * 0.5]))

    vec = np.concatenate(feats).astype(np.float32)
    vec /= (np.linalg.norm(vec) + 1e-6)
    return vec


# ── Step 2: Person Detector, Face (YuNet+SFace), Pose (Halpe26), Appearance ───

class LocalCVModels:
    def __init__(self):
        yolox_local = sorted(RTMLIB_CKPT.glob("yolox_m*.onnx"))
        rtmpose_local = sorted(RTMLIB_CKPT.glob("rtmpose-m*halpe26*.onnx"))
        yolox_src = str(yolox_local[0]) if yolox_local else "https://download.openmmlab.com/mmpose/v1/projects/rtmposev1/onnx_sdk/yolox_m_8xb8-300e_humanart-c2c7a14a.onnx"
        pose_src = str(rtmpose_local[0]) if rtmpose_local else "https://download.openmmlab.com/mmpose/v1/projects/rtmposev1/onnx_sdk/rtmpose-m_simcc-body7_pt-body7-halpe26_700e-256x192-4d3e73dd_20230605.onnx"
        log(f"Loading YOLOX-m ({Path(yolox_src).name}) & RTMPose-26pt ({Path(pose_src).name})...")
        self.det = YOLOX(yolox_src, model_input_size=(640, 640), backend="onnxruntime", device="cpu")
        self.pose = RTMPose(pose_src, model_input_size=(192, 256), backend="onnxruntime", device="cpu")
        self.face_det = None
        self.face_rec = None
        if YUNET_PATH.exists() and SFACE_PATH.exists():
            log("Loading OpenCV Zoo YuNet + SFace (Apache-2.0)...")
            self.face_det = cv2.FaceDetectorYN.create(str(YUNET_PATH), "", (320, 320), 0.62, 0.3, 10)
            self.face_rec = cv2.FaceRecognizerSF.create(str(SFACE_PATH), "")
        self._rembg_session = None

    def detect_persons(self, frame_bgr: np.ndarray, min_area_ratio: float = 0.025) -> list[list[int]]:
        h, w = frame_bgr.shape[:2]
        bboxes = self.det(frame_bgr)
        if bboxes is None or len(bboxes) == 0:
            return []
        raw = []
        frame_area = float(w * h)
        for b in bboxes:
            box = clamp_box(b[:4], w, h)
            area = (box[2] - box[0]) * (box[3] - box[1])
            if area / frame_area >= min_area_ratio:
                raw.append(box)
        if len(raw) <= 1:
            # If single huge wide box (>72% width) contains >=2 distinct faces, split into per-person boxes!
            if len(raw) == 1 and self.face_det is not None:
                bx = raw[0]
                if (bx[2] - bx[0]) > w * 0.72:
                    self.face_det.setInputSize((w, h))
                    _, faces = self.face_det.detect(frame_bgr)
                    valid_faces = [f for f in (faces if faces is not None else []) if float(f[14]) >= 0.65 and min(float(f[2]), float(f[3])) >= 28]
                    if len(valid_faces) >= 2:
                        split_boxes = []
                        for f in valid_faces:
                            fx, fy, fw, fh = float(f[0]), float(f[1]), float(f[2]), float(f[3])
                            cx = fx + fw * 0.5
                            pb = clamp_box([cx - fw * 1.9, fy - fh * 0.65, cx + fw * 1.9, min(h, fy + fh * 4.2)], w, h)
                            split_boxes.append(pb)
                        return split_boxes
            return raw

        # Drop any oversized container box that encloses >=2 smaller individual person boxes
        keep = []
        for i, a in enumerate(raw):
            area_a = max(1.0, float((a[2] - a[0]) * (a[3] - a[1])))
            enclosed = 0
            for j, b in enumerate(raw):
                if i == j:
                    continue
                area_b = max(1.0, float((b[2] - b[0]) * (b[3] - b[1])))
                if area_b >= area_a * 0.85:
                    continue
                ix1, iy1 = max(a[0], b[0]), max(a[1], b[1])
                ix2, iy2 = min(a[2], b[2]), min(a[3], b[3])
                inter = max(0, ix2 - ix1) * max(0, iy2 - iy1)
                if inter / area_b >= 0.68:
                    enclosed += 1
            if enclosed >= 2:
                continue
            keep.append(a)
        # Deduplicate overlapping YOLOX detections on the same person (NMS at IoU >= 0.50)
        keep.sort(key=lambda b: (b[2] - b[0]) * (b[3] - b[1]), reverse=True)
        deduped = []
        for box in keep:
            if any(box_iou(box, prev) >= 0.50 for prev in deduped):
                continue
            deduped.append(box)
        return deduped or raw

    def detect_face_in_person(self, frame_bgr: np.ndarray, person_box: list[int]):
        if self.face_det is None or self.face_rec is None:
            return None
        h, w = frame_bgr.shape[:2]
        x1, y1, x2, y2 = person_box
        # Search upper 72% of person box with slight margin
        ph = max(1, y2 - y1)
        pw = max(1, x2 - x1)
        cx1 = max(0, int(x1 - pw * 0.1))
        cy1 = max(0, int(y1 - ph * 0.1))
        cx2 = min(w, int(x2 + pw * 0.1))
        cy2 = min(h, int(y1 + ph * 0.72))
        crop = frame_bgr[cy1:cy2, cx1:cx2]
        ch, cw = crop.shape[:2]
        if ch < 32 or cw < 32:
            return None
        self.face_det.setInputSize((cw, ch))
        _, faces = self.face_det.detect(crop)
        if faces is None or len(faces) == 0:
            return None
        # Pick highest confidence largest face
        best = max(faces, key=lambda f: float(f[14]) * math.sqrt(max(1.0, float(f[2] * f[3]))))
        score = float(best[14])
        fw, fh = float(best[2]), float(best[3])
        if score < 0.62 or min(fw, fh) < 22:
            return None
        aligned = self.face_rec.alignCrop(crop, best)
        feat = self.face_rec.feature(aligned).flatten().astype(np.float32)
        feat /= (np.linalg.norm(feat) + 1e-6)
        # Estimate rough yaw from YuNet 5 landmarks: right_eye(4,5), left_eye(6,7), nose(8,9)
        re_x, le_x, nose_x = float(best[4]), float(best[6]), float(best[8])
        eye_mid = 0.5 * (re_x + le_x)
        eye_span = max(4.0, abs(le_x - re_x))
        yaw_deg = float(max(-85.0, min(85.0, ((nose_x - eye_mid) / eye_span) * 95.0)))
        fx1, fy1 = int(cx1 + best[0]), int(cy1 + best[1])
        fx2, fy2 = int(fx1 + fw), int(fy1 + fh)
        return {
            "embedding": feat,
            "score": round(score, 3),
            "bbox": clamp_box([fx1, fy1, fx2, fy2], w, h),
            "yaw_deg": round(yaw_deg, 1),
            "area_ratio": round((fw * fh) / float(max(1, pw * ph)), 4),
        }

    def analyze_pose(self, frame_bgr: np.ndarray, person_box: list[int]) -> dict:
        # Halpe26 indices:
        # 0:nose, 1:l_eye, 2:r_eye, 3:l_ear, 4:r_ear, 5:l_shoulder, 6:r_shoulder,
        # 7:l_elbow, 8:r_elbow, 9:l_wrist, 10:r_wrist, 11:l_hip, 12:r_hip,
        # 13:l_knee, 14:r_knee, 15:l_ankle, 16:r_ankle, 17:head, 18:neck
        kpts, scores = self.pose(frame_bgr, bboxes=[person_box])
        if kpts is None or len(kpts) == 0:
            return {"framing": "closeup", "completeness": 0.2, "yaw_deg": 0.0, "facing": "front", "kpts": None}
        pts = kpts[0]
        sc = scores[0]
        vis = lambda idx: float(sc[idx]) >= 0.38 if idx < len(sc) else False
        has_head = vis(0) or vis(17) or vis(1) or vis(2)
        has_shoulders = vis(5) and vis(6)
        has_hips = vis(11) or vis(12)
        has_legs = vis(13) or vis(14) or vis(15) or vis(16)
        if has_legs and has_hips and has_shoulders:
            framing = "full_body"
        elif has_hips or vis(7) or vis(8) or vis(9) or vis(10):
            framing = "half_body"
        else:
            framing = "closeup"
        core_indices = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]
        completeness = sum(1 for i in core_indices if vis(i)) / float(len(core_indices))

        # Estimate orientation/yaw from shoulders + nose/ears
        yaw_deg = 0.0
        facing = "front"
        if not vis(0) and not vis(1) and not vis(2) and has_shoulders:
            facing = "back"
            yaw_deg = 165.0
        elif vis(0) and has_shoulders:
            sh_mid_x = 0.5 * (float(pts[5][0]) + float(pts[6][0]))
            sh_span = max(12.0, abs(float(pts[5][0]) - float(pts[6][0])))
            ratio = (float(pts[0][0]) - sh_mid_x) / sh_span
            yaw_deg = float(max(-110.0, min(110.0, ratio * 115.0)))
            if abs(yaw_deg) <= 25:
                facing = "front"
            elif abs(yaw_deg) <= 65:
                facing = "three_quarter"
            else:
                facing = "side"
        elif vis(0) and (vis(3) ^ vis(4)):
            # Only one ear visible -> profile view
            facing = "side"
            yaw_deg = 75.0 if vis(3) else -75.0

        return {
            "framing": framing,
            "completeness": round(completeness, 3),
            "yaw_deg": round(yaw_deg, 1),
            "facing": facing,
            "kpts": pts.tolist(),
            "scores": [round(float(v), 3) for v in sc],
        }

    def cutout_single_person(self, frame_bgr: np.ndarray, person_box: list[int], other_boxes: list[list[int]], out_png: Path, face_bbox=None) -> bool:
        """Erase other persons in the padded crop and run rembg (MIT) to produce a clean transparent PNG."""
        try:
            from rembg import new_session, remove
        except Exception as e:
            log(f"rembg unavailable ({e}), skipping transparent cutout")
            return False

        h, w = frame_bgr.shape[:2]
        crop_box = expand_box(person_box, w, h, pad_x=0.14, pad_top=0.16, pad_bottom=0.08)
        cx1, cy1, cx2, cy2 = crop_box
        work = frame_bgr[cy1:cy2, cx1:cx2].copy()
        # Mask out non-overlapping portions of other persons in the same crop
        px1, py1, px2, py2 = person_box[0] - cx1, person_box[1] - cy1, person_box[2] - cx1, person_box[3] - cy1
        for ob in other_boxes:
            ox1 = max(0, ob[0] - cx1)
            oy1 = max(0, ob[1] - cy1)
            ox2 = min(work.shape[1], ob[2] - cx1)
            oy2 = min(work.shape[0], ob[3] - cy1)
            if ox2 <= ox1 or oy2 <= oy1:
                continue
            other_mask = np.zeros(work.shape[:2], dtype=np.uint8)
            other_mask[oy1:oy2, ox1:ox2] = 1
            margin_x = int((px2 - px1) * 0.12)
            margin_y = int((py2 - py1) * 0.08)
            other_mask[max(0, py1 + margin_y):min(work.shape[0], py2 - margin_y), max(0, px1 + margin_x):min(work.shape[1], px2 - margin_x)] = 0
            work[other_mask > 0] = (128, 128, 128)

        wh, ww = work.shape[:2]
        scale = min(1.0, 960.0 / max(wh, ww))
        if scale < 1.0:
            work = cv2.resize(work, (max(2, int(round(ww * scale))), max(2, int(round(wh * scale)))), interpolation=cv2.INTER_AREA)

        if self._rembg_session is None:
            # Prefer already-cached portrait models so inference never blocks on slow GitHub downloads
            rembg_dir = Path.home() / ".rembg" / "models"
            candidates = []
            for m, min_mb in (("u2net_human_seg", 160), ("birefnet-portrait", 150), ("silueta", 40), ("u2netp", 4)):
                p = rembg_dir / m / f"{m}.onnx"
                if p.exists() and p.stat().st_size >= min_mb * 1024 * 1024:
                    candidates.append(m)
            if not candidates:
                candidates = ["u2netp"]
            for model_name in candidates:
                try:
                    log(f"Initializing rembg session ({model_name})...")
                    self._rembg_session = new_session(model_name)
                    break
                except Exception as e:
                    log(f"rembg model {model_name} failed: {e}")
        if self._rembg_session is None:
            return False

        pil_in = Image.fromarray(cv2.cvtColor(work, cv2.COLOR_BGR2RGB))
        pil_out = remove(pil_in, session=self._rembg_session)
        rgba = np.array(pil_out)
        if rgba.ndim != 3 or rgba.shape[2] != 4:
            return False
        alpha = rgba[:, :, 3]
        fg_ratio = float(np.count_nonzero(alpha > 64)) / float(max(1, alpha.size))
        if fg_ratio < 0.10:
            log(f"Cutout rejected (fg_ratio={fg_ratio:.2f} too small)")
            return False
        # Sanity check: ensure detected face region was NOT accidentally erased by cutout!
        if face_bbox is not None:
            rh, rw = alpha.shape[:2]
            fx1 = max(0, min(rw - 1, int((face_bbox[0] - cx1) * scale)))
            fy1 = max(0, min(rh - 1, int((face_bbox[1] - cy1) * scale)))
            fx2 = max(fx1 + 1, min(rw, int((face_bbox[2] - cx1) * scale)))
            fy2 = max(fy1 + 1, min(rh, int((face_bbox[3] - cy1) * scale)))
            face_alpha = float(alpha[fy1:fy2, fx1:fx2].mean())
            if face_alpha < 165.0:
                log(f"Cutout rejected (face alpha={face_alpha:.1f} < 165, preserving face integrity)")
                return False

        ys, xs = np.where(alpha > 24)
        if len(xs) > 100 and len(ys) > 100:
            rh, rw = rgba.shape[:2]
            ax1, ax2 = int(xs.min()), int(xs.max())
            ay1, ay2 = int(ys.min()), int(ys.max())
            px = max(8, int((ax2 - ax1) * 0.06))
            py = max(8, int((ay2 - ay1) * 0.06))
            rgba = rgba[max(0, ay1 - py):min(rh, ay2 + py), max(0, ax1 - px):min(rw, ax2 + px)]
            pil_out = Image.fromarray(rgba)
        out_png.parent.mkdir(parents=True, exist_ok=True)
        pil_out.save(str(out_png), format="PNG")
        return True


def body_appearance_signature(frame_bgr: np.ndarray, person_box: list[int]) -> np.ndarray:
    """Upper-body + hair + lower-body Lab/HSV signature focusing on inner person region."""
    h, w = frame_bgr.shape[:2]
    x1, y1, x2, y2 = clamp_box(person_box, w, h)
    crop = frame_bgr[y1:y2, x1:x2]
    if crop.size == 0 or crop.shape[0] < 16 or crop.shape[1] < 16:
        return np.zeros(96, dtype=np.float32)
    crop = cv2.resize(crop, (96, 160), interpolation=cv2.INTER_AREA)
    # Focus on center 70% width to minimize background bleed
    inner = crop[:, 14:82]
    hsv = cv2.cvtColor(inner, cv2.COLOR_BGR2HSV)
    lab = cv2.cvtColor(inner, cv2.COLOR_BGR2LAB)
    # 3 vertical bands: head/hair (0..32%), upper torso/outfit (32..70%), lower (70..100%)
    bands = [(0, 52, 0.9), (52, 112, 1.3), (112, 160, 0.7)]
    parts = []
    for by1, by2, weight in bands:
        h1 = cv2.calcHist([hsv[by1:by2]], [0, 1], None, [8, 2], [0, 180, 0, 256]).flatten()
        h1 /= (np.linalg.norm(h1) + 1e-6)
        h2 = cv2.calcHist([lab[by1:by2]], [0, 1, 2], None, [2, 4, 2], [0, 256, 0, 256, 0, 256]).flatten()
        h2 /= (np.linalg.norm(h2) + 1e-6)
        parts.append(h1 * weight)
        parts.append(h2 * weight)
    vec = np.concatenate(parts).astype(np.float32)
    vec /= (np.linalg.norm(vec) + 1e-6)
    return vec


def make_contact_sheet(images_with_labels: list[tuple[str, np.ndarray]], out_path: Path, cell_w=240, cell_h=300):
    if not images_with_labels:
        return None
    n = len(images_with_labels)
    cols = min(4, n)
    rows = int(math.ceil(n / float(cols)))
    canvas = np.full((rows * cell_h, cols * cell_w, 3), 24, dtype=np.uint8)
    for idx, (label, img) in enumerate(images_with_labels):
        r, c = divmod(idx, cols)
        y0, x0 = r * cell_h, c * cell_w
        ih, iw = img.shape[:2]
        scale = min((cell_w - 12) / float(max(1, iw)), (cell_h - 36) / float(max(1, ih)))
        nw, nh = max(2, int(iw * scale)), max(2, int(ih * scale))
        resized = cv2.resize(img, (nw, nh), interpolation=cv2.INTER_AREA)
        ox = x0 + (cell_w - nw) // 2
        oy = y0 + 28 + ((cell_h - 36) - nh) // 2
        canvas[oy:oy + nh, ox:ox + nw] = resized
        color = SOM_COLORS_BGR[idx % len(SOM_COLORS_BGR)]
        cv2.rectangle(canvas, (x0 + 2, y0 + 2), (x0 + cell_w - 3, y0 + cell_h - 3), color, 2)
        cv2.rectangle(canvas, (x0 + 2, y0 + 2), (x0 + cell_w - 3, y0 + 26), color, -1)
        cv2.putText(canvas, label, (x0 + 8, y0 + 20), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (255, 255, 255), 2, cv2.LINE_AA)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    cv2.imwrite(str(out_path), canvas, [cv2.IMWRITE_JPEG_QUALITY, 90])
    return str(out_path)


def draw_som_frame(frame_bgr: np.ndarray, marks: list[dict], out_path: Path) -> tuple[int, int]:
    """Draw Set-of-Mark high-contrast colored boxes + C1/C2 badges onto frame."""
    vis = frame_bgr.copy()
    h, w = vis.shape[:2]
    thick = max(2, int(round(min(h, w) / 260.0)))
    font_scale = max(0.65, min(h, w) / 720.0)
    for m in marks:
        idx = int(m["mark_index"])
        color = SOM_COLORS_BGR[idx % len(SOM_COLORS_BGR)]
        x1, y1, x2, y2 = m["bbox"]
        cv2.rectangle(vis, (x1, y1), (x2, y2), color, thick)
        badge = m["mark_id"]
        (tw, th), _ = cv2.getTextSize(badge, cv2.FONT_HERSHEY_SIMPLEX, font_scale, 2)
        by1 = max(0, y1 - th - 12)
        by2 = by1 + th + 10
        bx2 = min(w, x1 + tw + 14)
        cv2.rectangle(vis, (x1, by1), (bx2, by2), color, -1)
        cv2.putText(vis, badge, (x1 + 6, by2 - 5), cv2.FONT_HERSHEY_SIMPLEX, font_scale, (255, 255, 255), 2, cv2.LINE_AA)
    return save_resized_jpeg(vis, out_path, max_edge=800, quality=88)


def _r4(v: float) -> float:
    return round(float(v) * 1e4) / 1e4


def sample_camera_keys(video_path: str, fps_target: float = 8.0, max_keys: int = 240) -> list[dict]:
    """
    Pure-OpenCV optical-flow camera estimator matching frontend vault-samplers.ts:
    Three.js right-handed Y-up, start=(0,1.5,4) looking at (0,1,0), 60deg horizontal FOV.
    """
    cap = cv2.VideoCapture(video_path)
    if not cap.isOpened():
        return []
    try:
        src_fps = float(cap.get(cv2.CAP_PROP_FPS) or 24.0)
        total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        vw = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH) or 640)
        vh = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or 360)
        duration = total / max(1.0, src_fps) if total > 0 else 0.0
        if duration <= 0.0 or total < 1:
            return []

        count = min(max_keys, max(2, int(round(duration * max(2.0, min(12.0, fps_target))))))
        times = [duration * (i / float(max(1, count - 1))) for i in range(count)]

        edge = 192
        if vw >= vh:
            w = edge
            h = max(48, int(round((vh / max(1.0, float(vw))) * edge)))
        else:
            h = edge
            w = max(48, int(round((vw / max(1.0, float(vh))) * edge)))

        hfov = math.pi / 3.0
        vfov = 2.0 * math.atan(math.tan(hfov / 2.0) * h / float(w))
        start = (0.0, 1.5, 4.0)
        look = (0.0, 1.0, 0.0)
        d0 = math.sqrt((look[0] - start[0]) ** 2 + (look[1] - start[1]) ** 2 + (look[2] - start[2]) ** 2)
        yaw0 = math.atan2(look[0] - start[0], -(look[2] - start[2]))
        pitch0 = math.asin((look[1] - start[1]) / d0)

        prev_gray = None
        cx, cy, zoom = 0.0, 0.0, 1.0
        max_t = max(w, h) * 0.6
        min_dist = max(4, min(w, h) // 18)
        max_frame_24 = max(0, int(math.ceil(duration * 24.0)) - 1)
        keys: list[dict] = []
        last_frame = -1

        for t in times:
            fi = min(max(0, total - 1), max(0, int(round(t * src_fps))))
            fr = read_frame_at(cap, fi)
            if fr is None:
                continue
            small = cv2.resize(fr, (w, h), interpolation=cv2.INTER_AREA)
            gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
            if prev_gray is not None:
                pts = cv2.goodFeaturesToTrack(
                    prev_gray,
                    maxCorners=150,
                    qualityLevel=0.01,
                    minDistance=min_dist,
                    blockSize=5,
                )
                if pts is not None and len(pts) >= 4:
                    nxt, st, _ = cv2.calcOpticalFlowPyrLK(
                        prev_gray,
                        gray,
                        pts,
                        None,
                        winSize=(21, 21),
                        maxLevel=3,
                    )
                    if nxt is not None and st is not None:
                        mask = st.reshape(-1) == 1
                        p0 = pts.reshape(-1, 2)[mask]
                        p1 = nxt.reshape(-1, 2)[mask]
                        if len(p0) >= 4:
                            mat, _ = cv2.estimateAffinePartial2D(
                                p0,
                                p1,
                                method=cv2.RANSAC,
                                ransacReprojThreshold=1.6,
                                maxIters=220,
                            )
                            if mat is not None:
                                tx = max(-max_t, min(max_t, float(mat[0, 2])))
                                ty = max(-max_t, min(max_t, float(mat[1, 2])))
                                sc = math.hypot(float(mat[0, 0]), float(mat[1, 0]))
                                sc = max(0.8, min(1.25, sc if sc > 1e-4 else 1.0))
                                cx += tx
                                cy += ty
                                zoom *= sc
            prev_gray = gray

            frame24 = min(max_frame_24, max(0, int(round(t * 24.0))))
            if frame24 <= last_frame:
                continue
            last_frame = frame24

            yaw = yaw0 - (cx / float(w)) * hfov
            pitch = max(-1.4, min(1.4, pitch0 + (cy / float(h)) * vfov))
            dx = math.sin(yaw) * math.cos(pitch)
            dy = math.sin(pitch)
            dz = -math.cos(yaw) * math.cos(pitch)
            push = d0 - d0 / max(0.25, min(4.0, zoom))
            px = start[0] + dx * push
            py = start[1] + dy * push
            pz = start[2] + dz * push
            keys.append({
                "frame": frame24,
                "position": [_r4(px), _r4(py), _r4(pz)],
                "target": [_r4(px + dx * d0), _r4(py + dy * d0), _r4(pz + dz * d0)],
            })
        return keys
    finally:
        cap.release()


def assess_clip_quality(sample_frames: list[np.ndarray], characters_count: int) -> dict:
    """Fast (<50ms) zero-cost sanity check for white studio backdrop or split-screen collage clips."""
    white_ratios: list[float] = []
    split_hits = 0
    for fr in sample_frames[:6]:
        if fr is None or fr.size == 0:
            continue
        h, w = fr.shape[:2]
        if w < 64 or h < 64:
            continue
        small = cv2.resize(fr, (256, max(64, int(round(256.0 * h / float(w))))), interpolation=cv2.INTER_AREA)
        # White studio backdrop ratio (all channels > 232)
        white_mask = (small[:, :, 0] > 232) & (small[:, :, 1] > 232) & (small[:, :, 2] > 232)
        white_ratios.append(float(np.count_nonzero(white_mask)) / float(max(1, white_mask.size)))
        # Midline vertical split-screen check: sharp vertical seam at exact center
        gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY).astype(np.float32)
        col_diff = np.mean(np.abs(gray[:, 1:] - gray[:, :-1]), axis=0)
        mid = col_diff.shape[0] // 2
        inner = col_diff[int(col_diff.shape[0] * 0.25):int(col_diff.shape[0] * 0.75)]
        med = float(np.median(inner)) if inner.size else 1.0
        center_peak = float(np.max(col_diff[max(0, mid - 2):min(col_diff.shape[0], mid + 3)]))
        if center_peak > max(18.0, med * 4.5):
            split_hits += 1

    white_ratio = round(sum(white_ratios) / max(1, len(white_ratios)), 3) if white_ratios else 0.0
    split_suspected = len(sample_frames) > 0 and split_hits >= max(1, len(sample_frames[:6]) // 2)
    warnings: list[str] = []
    if white_ratio > 0.65:
        warnings.append("画面大面积为纯白棚拍底")
    if split_suspected:
        warnings.append("画面疑似左右分屏拼贴")
    if characters_count == 0:
        warnings.append("未检出稳定单机位出镜人物")
    return {
        "characters_found": int(characters_count),
        "white_backdrop_ratio": white_ratio,
        "split_screen_suspected": bool(split_suspected),
        "warnings": warnings,
    }


# ── Main Orchestrator ─────────────────────────────────────────────────────────

def run_pipeline(video_path: str, out_dir: Path, enable_cutout: bool = True, include_camera_keys: bool = False) -> dict:
    t0 = time.time()
    out_dir.mkdir(parents=True, exist_ok=True)
    cap = cv2.VideoCapture(video_path)
    if not cap.isOpened():
        raise RuntimeError(f"无法打开视频文件: {video_path}")
    fps = float(cap.get(cv2.CAP_PROP_FPS) or 24.0)
    total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
    width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH) or 0)
    height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0)
    duration_sec = round(total_frames / max(1.0, fps), 3)
    log(f"Video opened: {Path(video_path).name} ({width}x{height} @ {fps:.2f}fps, {duration_sec}s, {total_frames} frames)")

    models = LocalCVModels()

    # ── STEP 1: Shot Detection & Black-Frame Filtering ──
    log("Step 1/3: Detecting shots & filtering black frames (PySceneDetect)...")
    raw_shots = detect_shots(video_path, total_frames, fps)
    active_shots = []
    bg_vectors = []
    shot_rep_cache = {}

    for shot in raw_shots:
        sf, ef = shot["start_frame"], shot["end_frame"]
        dur = shot["end_sec"] - shot["start_sec"]
        probe_indices = [
            sf + int((ef - sf) * 0.25),
            sf + int((ef - sf) * 0.50),
            sf + int((ef - sf) * 0.75),
        ]
        probe_frames = []
        black_count = 0
        for fi in probe_indices:
            fr = read_frame_at(cap, fi)
            if fr is None:
                continue
            if is_black_frame(fr):
                black_count += 1
            else:
                probe_frames.append((fi, fr))

        if dur < 0.35 or len(probe_frames) == 0 or black_count >= 2:
            shot["is_black_filtered"] = True
            shot["scene_id"] = None
            continue

        shot["is_black_filtered"] = False
        vecs = []
        best_rep = None
        best_score = -1.0
        for fi, fr in probe_frames:
            pboxes = models.detect_persons(fr, min_area_ratio=0.02)
            vecs.append(background_signature(fr, pboxes))
            # Prefer sharp frame with decent background visibility for scene rep
            fg_ratio = sum((b[2] - b[0]) * (b[3] - b[1]) for b in pboxes) / float(max(1, width * height))
            sc = sharpness_score(fr) * (1.15 - min(0.65, fg_ratio))
            if sc > best_score:
                best_score = sc
                best_rep = (fi, fr)
        bg_vec = np.mean(vecs, axis=0)
        bg_vec /= (np.linalg.norm(bg_vec) + 1e-6)
        active_shots.append(shot)
        bg_vectors.append(bg_vec)
        shot_rep_cache[shot["shot_id"]] = best_rep

    # Cluster active shots into distinct physical scenes
    scenes_out = []
    ambiguous_scene_pairs = []
    if len(active_shots) == 1:
        labels = [1]
    elif len(active_shots) > 1:
        mat = np.vstack(bg_vectors)
        dist = pdist(mat, metric="cosine")
        Z = linkage(dist, method="average")
        labels = list(fcluster(Z, t=0.33, criterion="distance"))
        # Record borderline similarities for optional VLM verification
        n_as = len(active_shots)
        for i in range(n_as):
            for j in range(i + 1, n_as):
                sim = cosine_sim(bg_vectors[i], bg_vectors[j])
                if 0.60 <= sim <= 0.74 and labels[i] != labels[j]:
                    ambiguous_scene_pairs.append({
                        "shot_a": active_shots[i]["shot_id"],
                        "shot_b": active_shots[j]["shot_id"],
                        "similarity": round(sim, 3),
                    })
    else:
        labels = []

    # Re-index scene clusters by first appearance order
    cluster_order = {}
    scene_groups = defaultdict(list)
    for shot, raw_lbl in zip(active_shots, labels):
        if raw_lbl not in cluster_order:
            cluster_order[raw_lbl] = f"scene_{len(cluster_order) + 1:02d}"
        sid = cluster_order[raw_lbl]
        shot["scene_id"] = sid
        scene_groups[sid].append(shot)

    for sid, group in scene_groups.items():
        rep_paths = []
        # Pick up to 2 distinct shots in this scene for multi-angle scene context
        picked_shots = [group[0]] + ([group[len(group) // 2]] if len(group) > 1 else [])
        for idx, sh in enumerate(picked_shots):
            rep = shot_rep_cache.get(sh["shot_id"])
            if not rep:
                continue
            fi, fr = rep
            rel = f"scenes/{sid}/rep_{idx + 1:02d}_F{int(round(fi * 24.0 / max(1.0, fps)))}.jpg"
            save_resized_jpeg(fr, out_dir / rel, max_edge=960, quality=90)
            rep_paths.append(rel)
        scenes_out.append({
            "scene_id": sid,
            "shot_ids": [s["shot_id"] for s in group],
            "time_ranges": [[s["start_sec"], s["end_sec"]] for s in group],
            "rep_frames": rep_paths,
        })
    log(f"Step 1 done: {len(raw_shots)} raw shots -> {len(active_shots)} active shots -> {len(scenes_out)} unique scenes")

    # ── STEP 2: Within-Shot Tracking (YOLOX + ByteTrack) + Dual-Path Re-ID ──
    log("Step 2/3: Tracking multi-person tracklets & extracting Face(SFace) + Pose(Halpe26) + Appearance...")
    tracklets = []
    shot_detections_by_frame = defaultdict(list)  # (shot_id, frame_idx) -> list of {tracklet_idx, bbox}

    for shot in active_shots:
        sf, ef = shot["start_frame"], shot["end_frame"]
        dur = max(0.2, shot["end_sec"] - shot["start_sec"])
        # Sample ~3-4 fps per shot, capped to keep fast on CPU
        n_samples = max(3, min(18, int(round(dur * 3.5))))
        sample_indices = sorted(set(int(round(sf + (ef - sf) * i / max(1, n_samples - 1))) for i in range(n_samples)))
        # Lightweight within-shot Hungarian IoU + centroid multi-person tracker
        active_tracks = {}  # tid -> {"bbox": box, "missed": int}
        next_tid = 1
        local_map = defaultdict(list)

        for fi in sample_indices:
            fr = read_frame_at(cap, fi)
            if fr is None or is_black_frame(fr) or has_flash_wipe(fr):
                continue
            pboxes = models.detect_persons(fr, min_area_ratio=0.035)
            if not pboxes:
                for tstate in active_tracks.values():
                    tstate["missed"] += 1
                continue
            cur_tids = [tid for tid, st in active_tracks.items() if st["missed"] <= 3]
            matched_det = set()
            matched_tid = set()
            if cur_tids:
                cost = np.ones((len(cur_tids), len(pboxes)), dtype=np.float32) * 10.0
                for ri, tid in enumerate(cur_tids):
                    tb = active_tracks[tid]["bbox"]
                    tcx, tcy = 0.5 * (tb[0] + tb[2]), 0.5 * (tb[1] + tb[3])
                    for ci, db in enumerate(pboxes):
                        iou = box_iou(tb, db)
                        dcx, dcy = 0.5 * (db[0] + db[2]), 0.5 * (db[1] + db[3])
                        dist_norm = math.hypot(dcx - tcx, dcy - tcy) / float(max(1, width))
                        if iou >= 0.15 or dist_norm <= 0.18:
                            cost[ri, ci] = (1.0 - iou) * 0.7 + dist_norm * 0.6
                r_ind, c_ind = linear_sum_assignment(cost)
                for ri, ci in zip(r_ind, c_ind):
                    if cost[ri, ci] < 1.2:
                        tid = cur_tids[ri]
                        box = pboxes[ci]
                        active_tracks[tid] = {"bbox": box, "missed": 0}
                        matched_tid.add(tid)
                        matched_det.add(ci)
                        local_map[tid].append({"frame_idx": fi, "t": round(fi / max(1.0, fps), 3), "frame24": int(round(fi * 24.0 / max(1.0, fps))), "bbox": box, "all_boxes": pboxes})
            for tid in cur_tids:
                if tid not in matched_tid:
                    active_tracks[tid]["missed"] += 1
            for ci, box in enumerate(pboxes):
                if ci not in matched_det:
                    tid = next_tid
                    next_tid += 1
                    active_tracks[tid] = {"bbox": box, "missed": 0}
                    local_map[tid].append({"frame_idx": fi, "t": round(fi / max(1.0, fps), 3), "frame24": int(round(fi * 24.0 / max(1.0, fps))), "bbox": box, "all_boxes": pboxes})

        # Keep meaningful tracklets (at least 2 hits, or 1 hit if very prominent foreground >12% area)
        for tid, obs in local_map.items():
            max_area = max(((o["bbox"][2] - o["bbox"][0]) * (o["bbox"][3] - o["bbox"][1])) / float(max(1, width * height)) for o in obs)
            if len(obs) < 2 and max_area < 0.12:
                continue
            t_idx = len(tracklets)
            # Extract Face + Pose + Appearance on up to 6 evenly spaced observations
            pick_ids = sorted(set(int(round(i * (len(obs) - 1) / max(1, min(6, len(obs)) - 1))) for i in range(min(6, len(obs)))))
            face_embs = []
            body_embs = []
            enriched_obs = []
            for oi in pick_ids:
                o = obs[oi]
                fr = read_frame_at(cap, o["frame_idx"])
                if fr is None:
                    continue
                bx = o["bbox"]
                crop = fr[bx[1]:bx[3], bx[0]:bx[2]]
                sharp = sharpness_score(crop)
                pose_info = models.analyze_pose(fr, bx)
                face_info = models.detect_face_in_person(fr, bx)
                body_emb = body_appearance_signature(fr, bx)
                body_embs.append(body_emb)
                if face_info is not None and face_info["score"] >= 0.78:
                    face_embs.append(face_info["embedding"])
                yaw = face_info["yaw_deg"] if face_info is not None else pose_info["yaw_deg"]
                enriched_obs.append({
                    **o,
                    "sharpness": round(sharp, 3),
                    "framing": pose_info["framing"],
                    "completeness": pose_info["completeness"],
                    "facing": pose_info["facing"],
                    "yaw_deg": yaw,
                    "face_score": face_info["score"] if face_info else 0.0,
                    "face_bbox": face_info["bbox"] if face_info else None,
                    "face_emb": face_info["embedding"] if (face_info is not None and face_info["score"] >= 0.78) else None,
                    "area_ratio": round(((bx[2] - bx[0]) * (bx[3] - bx[1])) / float(max(1, width * height)), 4),
                })

            for o in obs:
                shot_detections_by_frame[(shot["shot_id"], o["frame_idx"])].append({"tracklet_idx": t_idx, "bbox": o["bbox"]})

            face_mean = None
            if face_embs:
                face_mean = np.mean(face_embs, axis=0)
                face_mean /= (np.linalg.norm(face_mean) + 1e-6)
            body_mean = None
            if body_embs:
                body_mean = np.mean(body_embs, axis=0)
                body_mean /= (np.linalg.norm(body_mean) + 1e-6)

            tracklets.append({
                "tracklet_idx": t_idx,
                "shot_id": shot["shot_id"],
                "scene_id": shot["scene_id"],
                "start_sec": obs[0]["t"],
                "end_sec": obs[-1]["t"],
                "obs": obs,
                "enriched": enriched_obs,
                "face_emb": face_mean,
                "body_emb": body_mean,
                "max_area": round(max_area, 4),
            })

    # Two-stage Cross-Shot Character Clustering
    # Constraint: two tracklets that co-occur in the SAME frame CANNOT be the same person!
    cannot_link = set()
    for (_sid, _fi), entries in shot_detections_by_frame.items():
        tids = sorted(set(e["tracklet_idx"] for e in entries))
        for i in range(len(tids)):
            for j in range(i + 1, len(tids)):
                cannot_link.add((tids[i], tids[j]))

    # Union-Find with cannot-link enforcement
    parent = list(range(len(tracklets)))
    members = [{i} for i in range(len(tracklets))]

    def find(x):
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    def can_merge(a, b):
        ra, rb = find(a), find(b)
        if ra == rb:
            return False
        for u in members[ra]:
            for v in members[rb]:
                if (min(u, v), max(u, v)) in cannot_link:
                    return False
        # Never merge two clusters whose detected faces disagree (prevents transitive bridging & same-uniform mixups)
        faces_a = [tracklets[u]["face_emb"] for u in members[ra] if tracklets[u]["face_emb"] is not None]
        faces_b = [tracklets[v]["face_emb"] for v in members[rb] if tracklets[v]["face_emb"] is not None]
        if faces_a and faces_b:
            ma = np.mean(faces_a, axis=0)
            ma /= (np.linalg.norm(ma) + 1e-6)
            mb = np.mean(faces_b, axis=0)
            mb /= (np.linalg.norm(mb) + 1e-6)
            if cosine_sim(ma, mb) < 0.40:
                return False
            for fa in faces_a:
                for fb in faces_b:
                    if cosine_sim(fa, fb) < 0.30:
                        return False
        return True

    def union(a, b):
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[rb] = ra
            members[ra] |= members[rb]

    # Stage A: High-confidence Face Re-ID (SFace cosine >= 0.40; Call A VLM handles cross-lighting merges)
    face_pairs = []
    for i in range(len(tracklets)):
        if tracklets[i]["face_emb"] is None:
            continue
        for j in range(i + 1, len(tracklets)):
            if tracklets[j]["face_emb"] is None:
                continue
            sim = cosine_sim(tracklets[i]["face_emb"], tracklets[j]["face_emb"])
            if sim >= 0.40:
                face_pairs.append((sim, i, j))
    face_pairs.sort(reverse=True)
    for sim, i, j in face_pairs:
        if can_merge(i, j):
            union(i, j)

    # Stage B: Strict Body Appearance attachment ONLY for faceless tracklets in the SAME scene
    # Never merge two tracklets that BOTH have detected faces here (identical school uniforms would otherwise collide!)
    body_pairs = []
    for i in range(len(tracklets)):
        if tracklets[i]["body_emb"] is None or tracklets[i]["max_area"] < 0.085:
            continue
        for j in range(i + 1, len(tracklets)):
            if tracklets[j]["body_emb"] is None or tracklets[j]["max_area"] < 0.085:
                continue
            if tracklets[i]["face_emb"] is not None and tracklets[j]["face_emb"] is not None:
                continue
            if tracklets[i]["scene_id"] != tracklets[j]["scene_id"]:
                continue
            bsim = cosine_sim(tracklets[i]["body_emb"], tracklets[j]["body_emb"])
            if bsim >= 0.88:
                body_pairs.append((bsim, i, j))
    body_pairs.sort(reverse=True)
    for _score, i, j in body_pairs:
        if can_merge(i, j):
            union(i, j)

    # Group clusters and rank by total prominence (sum of screen presence * area), cap at top 6 main characters
    cluster_groups = defaultdict(list)
    for idx in range(len(tracklets)):
        cluster_groups[find(idx)].append(tracklets[idx])

    ranked_clusters = sorted(
        cluster_groups.values(),
        key=lambda grp: sum(len(t["obs"]) * (0.5 + t["max_area"] * 4.0) for t in grp),
        reverse=True,
    )
    # Keep characters that have meaningful presence (at least >=15% of top character or >=3 obs)
    if ranked_clusters:
        top_weight = sum(len(t["obs"]) * (0.5 + t["max_area"] * 4.0) for t in ranked_clusters[0])
        main_clusters = [
            grp for grp in ranked_clusters[:6]
            if sum(len(t["obs"]) * (0.5 + t["max_area"] * 4.0) for t in grp) >= max(1.5, top_weight * 0.14)
        ]
    else:
        main_clusters = []

    # Map tracklet_idx -> char_id / mark_id
    tracklet_to_char = {}
    characters_out = []
    contact_cells = []

    for c_idx, grp in enumerate(main_clusters):
        char_id = f"char_{c_idx + 1:02d}"
        mark_id = f"C{c_idx + 1}"
        color_zh = SOM_COLOR_NAMES[c_idx % len(SOM_COLOR_NAMES)]
        for t in grp:
            tracklet_to_char[t["tracklet_idx"]] = (char_id, mark_id, c_idx)

        all_obs = [o for t in grp for o in t["enriched"]]
        # Compute cluster consensus face embedding (weighted by face_score^2) so no foreign face ever leaks into ref buckets
        weighted_faces = [
            (max(0.1, o["face_score"]) ** 2, o["face_emb"])
            for o in all_obs
            if o.get("face_emb") is not None
        ]
        cluster_face_mean = None
        if weighted_faces:
            w_sum = sum(w for w, _ in weighted_faces)
            cluster_face_mean = sum(w * emb for w, emb in weighted_faces) / max(1e-6, w_sum)
            cluster_face_mean /= (np.linalg.norm(cluster_face_mean) + 1e-6)

        verified_tracklets = set()
        for t in grp:
            if cluster_face_mean is None or (t["face_emb"] is not None and cosine_sim(t["face_emb"], cluster_face_mean) >= 0.34):
                verified_tracklets.add(t["tracklet_idx"])

        safe_obs = []
        for t in grp:
            t_verified = t["tracklet_idx"] in verified_tracklets
            for o in t["enriched"]:
                femb = o.get("face_emb")
                if cluster_face_mean is not None:
                    if femb is not None:
                        if cosine_sim(femb, cluster_face_mean) < 0.38:
                            continue
                    elif not t_verified:
                        # Never let an unverified faceless tracklet (e.g. blurry hallway passerby in similar uniform) pollute ref gallery
                        continue
                safe_obs.append(o)
        obs_pool = safe_obs or all_obs

        # Multi-Angle Bucketing (up to 4 complementary reference frames)
        buckets = {}

        def pick_best(candidates, used_keys, score_fn):
            best_item = None
            best_val = -1e9
            for item in candidates:
                key = (item["frame_idx"], tuple(item["bbox"]))
                if key in used_keys:
                    continue
                val = score_fn(item)
                if val > best_val:
                    best_val = val
                    best_item = item
            if best_item is not None:
                used_keys.add((best_item["frame_idx"], tuple(best_item["bbox"])))
            return best_item

        used = set()
        def head_margin_bonus(o):
            fb = o.get("face_bbox")
            if not fb:
                return 0.0
            # Penalize frames where top of face/forehead is cut off by top frame edge
            return 0.55 if fb[1] >= 18 else (-0.8 if fb[1] <= 4 else 0.15)

        def crowd_penalty(o):
            bx = o["bbox"]
            crop_b = expand_box(bx, width, height, 0.18, 0.18, 0.12)
            other_boxes = [ob for ob in o.get("all_boxes", []) if box_iou(ob, bx) < 0.35]
            if not other_boxes:
                return 0.65
            pen = 0.0
            for ob in other_boxes:
                if box_iou(ob, crop_b) > 0.03:
                    pen -= 2.2
                else:
                    pen -= 0.4
            return pen

        # Bucket 1: front_closeup (|yaw| <= 28, best face + sharpness + unclipped head)
        b1_cands = [o for o in obs_pool if abs(o["yaw_deg"]) <= 28 and o["facing"] == "front"]
        b1 = pick_best(b1_cands or obs_pool, used, lambda o: o["face_score"] * 2.0 + o["sharpness"] * 1.4 + head_margin_bonus(o) + crowd_penalty(o) + min(0.4, o["area_ratio"]))
        if b1:
            buckets["front_closeup"] = ("正面近景", b1)

        # Bucket 2: front_body (best foreground body completeness / half-to-full framing + unclipped head)
        b2_cands = [o for o in obs_pool if o["framing"] in ("full_body", "half_body") and o["area_ratio"] >= 0.12]
        b2 = pick_best(b2_cands or obs_pool, used, lambda o: o["completeness"] * 1.8 + o["sharpness"] * 1.3 + o["face_score"] * 1.0 + head_margin_bonus(o) + crowd_penalty(o) + (0.35 if o["framing"] == "full_body" else 0.0))
        if b2:
            buckets["front_body"] = ("正面全身/半身" if b2["framing"] == "full_body" else "半身构图", b2)

        # Bucket 3: side_or_three_quarter (25 < |yaw| <= 110, skip motion-blurred cut transitions)
        b3_cands = [o for o in obs_pool if (24 < abs(o["yaw_deg"]) <= 115 or o["facing"] in ("side", "three_quarter")) and o["sharpness"] >= 0.08]
        b3 = pick_best(b3_cands, used, lambda o: o["sharpness"] * 1.5 + o["completeness"] + crowd_penalty(o) + (0.3 if abs(o["yaw_deg"]) >= 40 else 0.0))
        if b3:
            buckets["side_profile"] = ("侧面/3/4侧" if abs(b3["yaw_deg"]) < 65 else "正侧面", b3)

        # Bucket 4: extra angle / back view / different scene outfit view
        used_frames = {v[1]["frame_idx"] for v in buckets.values()}
        b4_cands = [o for o in obs_pool if all(abs(o["frame_idx"] - uf) > int(fps * 1.0) for uf in used_frames)]
        b4 = pick_best(b4_cands or obs_pool, used, lambda o: (1.0 if o["facing"] == "back" else 0.0) + o["sharpness"] * 1.3 + o["completeness"] + crowd_penalty(o))
        if b4:
            buckets["extra_angle"] = ("背影/补全视角" if b4["facing"] == "back" else "不同景别补全", b4)

        ref_images = []
        for bucket_key, (view_zh, obs) in buckets.items():
            fr = read_frame_at(cap, obs["frame_idx"])
            if fr is None:
                continue
            bx = obs["bbox"]
            crop_box = expand_box(bx, width, height, 0.18, 0.18, 0.12)
            raw_crop = fr[crop_box[1]:crop_box[3], crop_box[0]:crop_box[2]]
            raw_rel = f"characters/{char_id}/refs/{bucket_key}_raw.jpg"
            save_resized_jpeg(raw_crop, out_dir / raw_rel, max_edge=960, quality=92)

            cutout_rel = None
            if enable_cutout:
                other_boxes = [b for b in obs.get("all_boxes", []) if box_iou(b, bx) < 0.35]
                png_rel = f"characters/{char_id}/refs/{bucket_key}.png"
                if models.cutout_single_person(fr, bx, other_boxes, out_dir / png_rel, face_bbox=obs.get("face_bbox")):
                    cutout_rel = png_rel

            ref_images.append({
                "view_bucket": bucket_key,
                "view_zh": view_zh,
                "path": cutout_rel or raw_rel,
                "raw_path": raw_rel,
                "cutout_path": cutout_rel,
                "frame24": obs["frame24"],
                "timestamp": obs["t"],
                "yaw_deg": obs["yaw_deg"],
                "framing": obs["framing"],
                "completeness": obs["completeness"],
                "sharpness": obs["sharpness"],
                "face_score": obs["face_score"],
            })

            if bucket_key == "front_closeup" or (len(contact_cells) == c_idx and len(ref_images) == 1):
                if len(contact_cells) == c_idx:
                    cell_img = raw_crop
                    if cutout_rel:
                        rgba = cv2.imread(str(out_dir / cutout_rel), cv2.IMREAD_UNCHANGED)
                        if rgba is not None and rgba.ndim == 3 and rgba.shape[2] == 4:
                            a = rgba[:, :, 3:4].astype(np.float32) / 255.0
                            bg = np.full((rgba.shape[0], rgba.shape[1], 3), 36, dtype=np.float32)
                            cell_img = np.clip(rgba[:, :, :3].astype(np.float32) * a + bg * (1.0 - a), 0, 255).astype(np.uint8)
                    contact_cells.append((f"{mark_id} ({char_id})", cell_img))

        # Build appearances timeline
        appearances = []
        for t in sorted(grp, key=lambda x: x["start_sec"]):
            appearances.append({
                "shot_id": t["shot_id"],
                "scene_id": t["scene_id"],
                "start_sec": t["start_sec"],
                "end_sec": t["end_sec"],
                "framing": t["enriched"][0]["framing"] if t["enriched"] else "closeup",
                "keyframes": [
                    {"t": o["t"], "frame24": o["frame24"], "bbox": o["bbox"]}
                    for o in t["obs"][::max(1, len(t["obs"]) // 4)]
                ],
            })

        characters_out.append({
            "char_id": char_id,
            "mark_id": mark_id,
            "color_zh": color_zh,
            "tracklet_count": len(grp),
            "dominant_framing": max(
                ("full_body", "half_body", "closeup"),
                key=lambda fm: sum(1 for o in all_obs if o["framing"] == fm),
            ) if all_obs else "closeup",
            "ref_images": ref_images,
            "appearances": appearances,
        })

    contact_sheet_rel = None
    if contact_cells:
        cs_rel = "characters/contact_sheet.jpg"
        make_contact_sheet(contact_cells, out_dir / cs_rel)
        contact_sheet_rel = cs_rel

    log(f"Step 2 done: {len(tracklets)} tracklets -> {len(characters_out)} distinct main characters")

    # ── STEP 3: Generate Set-of-Mark (C1/C2) Annotated Keyframes ──
    log("Step 3/3: Rendering Set-of-Mark (C1/C2) annotated keyframes for zero-confusion VLM motion/performance...")
    som_frames = []
    # Pick up to 8 key shots covering every scene & character
    max_som = 8
    selected_som_shots = active_shots[:max_som] if len(active_shots) <= max_som else [
        active_shots[int(round(i * (len(active_shots) - 1) / float(max_som - 1)))] for i in range(max_som)
    ]
    for shot in selected_som_shots:
        sid = shot["shot_id"]
        # Find frame in this shot with the most main-character detections
        cand_frames = [
            (fi, entries)
            for (sh_id, fi), entries in shot_detections_by_frame.items()
            if sh_id == sid
        ]
        best_fi = None
        best_marks = []
        for fi, entries in cand_frames:
            marks = []
            seen_chars = set()
            for e in entries:
                mapped = tracklet_to_char.get(e["tracklet_idx"])
                if not mapped:
                    continue
                cid, mid, cidx = mapped
                if cid in seen_chars:
                    continue
                seen_chars.add(cid)
                marks.append({"char_id": cid, "mark_id": mid, "mark_index": cidx, "color_zh": SOM_COLOR_NAMES[cidx % len(SOM_COLOR_NAMES)], "bbox": e["bbox"]})
            if len(marks) > len(best_marks):
                best_marks = marks
                best_fi = fi
        if best_fi is None:
            best_fi = (shot["start_frame"] + shot["end_frame"]) // 2
        fr = read_frame_at(cap, best_fi)
        if fr is None:
            continue
        f24 = int(round(best_fi * 24.0 / max(1.0, fps)))
        rel = f"som/{sid}_F{f24:04d}.jpg"
        draw_som_frame(fr, best_marks, out_dir / rel)
        som_frames.append({
            "shot_id": sid,
            "scene_id": shot["scene_id"],
            "frame24": f24,
            "timestamp": round(best_fi / max(1.0, fps), 3),
            "path": rel,
            "marks": [
                {"char_id": m["char_id"], "mark_id": m["mark_id"], "color_zh": m["color_zh"], "bbox": m["bbox"]}
                for m in best_marks
            ],
        })

    cap.release()

    camera_keys = None
    if include_camera_keys:
        log("Step 3b: Sampling camera optical flow...")
        camera_keys = sample_camera_keys(video_path)
        log(f"Step 3b done: {len(camera_keys)} camera keys sampled")

    quality_samples = [fr for _fi, fr in shot_rep_cache.values() if fr is not None][:6]
    quality = assess_clip_quality(quality_samples, len(characters_out))

    shots_scenes = {
        "video": str(Path(video_path).name),
        "width": width,
        "height": height,
        "fps": round(fps, 3),
        "duration_sec": duration_sec,
        "total_frames_24": max(1, int(math.ceil(duration_sec * 24.0))),
        "shots": raw_shots,
        "scenes": scenes_out,
        "ambiguous_scene_pairs": ambiguous_scene_pairs,
    }
    cannot_merge_chars = set()
    for (_sid, _fi), entries in shot_detections_by_frame.items():
        cids = sorted(set(
            tracklet_to_char[e["tracklet_idx"]][0]
            for e in entries
            if e["tracklet_idx"] in tracklet_to_char
        ))
        for i in range(len(cids)):
            for j in range(i + 1, len(cids)):
                cannot_merge_chars.add((cids[i], cids[j]))

    characters_doc = {
        "contact_sheet": contact_sheet_rel,
        "characters": characters_out,
        "cannot_merge": [list(pair) for pair in sorted(cannot_merge_chars)],
    }
    som_doc = {
        "frames": som_frames,
    }

    (out_dir / "shots_scenes.json").write_text(json.dumps(shots_scenes, ensure_ascii=False, indent=2), encoding="utf-8")
    (out_dir / "characters.json").write_text(json.dumps(characters_doc, ensure_ascii=False, indent=2), encoding="utf-8")
    (out_dir / "som.json").write_text(json.dumps(som_doc, ensure_ascii=False, indent=2), encoding="utf-8")

    elapsed = round(time.time() - t0, 2)
    log(f"Pipeline complete in {elapsed}s -> {out_dir}")
    return {
        "ok": True,
        "elapsed_sec": elapsed,
        "out_dir": str(out_dir),
        "shots_scenes": shots_scenes,
        "characters": characters_doc,
        "som": som_doc,
        "quality": quality,
        **({"camera_keys": camera_keys} if camera_keys is not None else {}),
    }


def main():
    parser = argparse.ArgumentParser(description="ReinLab 5199 V2 Multi-Scene & Multi-Character CV Pipeline")
    parser.add_argument("video", help="Path to local video file (.mp4)")
    parser.add_argument("out_dir", help="Output job workspace directory")
    parser.add_argument("--no-cutout", action="store_true", help="Skip rembg single-person transparent cutout")
    parser.add_argument("--camera-keys", action="store_true", help="Sample optical-flow CameraKey trajectory")
    args = parser.parse_args()
    real_stdout = sys.stdout
    sys.stdout = sys.stderr
    try:
        result = run_pipeline(
            args.video,
            Path(args.out_dir),
            enable_cutout=not args.no_cutout,
            include_camera_keys=bool(args.camera_keys),
        )
    finally:
        sys.stdout = real_stdout
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
