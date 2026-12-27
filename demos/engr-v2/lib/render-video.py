#!/usr/bin/env python3
"""
Rhine Lab // GitDiagram Cinematic 24fps Architecture Explainer Video Renderer.
Streams crisp 1280x720 RGB24 frames (PIL + cubic easing + animated architecture topology
with traveling Rhine Orange data packets + telemetry HUD + synced captions) directly into ffmpeg.
"""
import json
import math
import os
import subprocess
import sys
import textwrap
from PIL import Image, ImageDraw, ImageFont

W, H = 1280, 720
FPS = 24

BG = (16, 14, 15)          # #100e0f deep Rhine darkroom
PANEL = (25, 22, 24)       # #191618
PANEL_HI = (36, 26, 20)    # warm dark tint for active tier
GRID = (28, 25, 27)
LINE = (54, 50, 48)
LINE_HI = (95, 88, 84)
INK = (242, 240, 236)
SUB_INK = (196, 193, 188)
MUTED = (138, 134, 128)
ORANGE = (255, 122, 26)    # #ff7a1a Rhine Orange
ORANGE_DIM = (150, 72, 20)
SIGNAL = (194, 246, 58)    # #c2f63a Signal green dot
CYAN = (100, 210, 255)


def ease_out_cubic(t):
    t = max(0.0, min(1.0, t))
    return 1.0 - (1.0 - t) ** 3


def ease_in_out(t):
    t = max(0.0, min(1.0, t))
    return t * t * (3.0 - 2.0 * t)


def lerp_col(c1, c2, t):
    t = max(0.0, min(1.0, t))
    return tuple(int(c1[i] + (c2[i] - c1[i]) * t) for i in range(3))


def load_font(size, bold=False):
    candidates = [
        "/System/Library/Fonts/PingFang.ttc",
        "/System/Library/Fonts/STHeiti Medium.ttc",
        "/System/Library/Fonts/Hiragino Sans GB.ttc",
        "/System/Library/Fonts/Helvetica.ttc",
    ]
    idx = 2 if bold else 0
    for p in candidates:
        if os.path.exists(p):
            try:
                return ImageFont.truetype(p, size=size, index=idx)
            except Exception:
                try:
                    return ImageFont.truetype(p, size=size)
                except Exception:
                    pass
    return ImageFont.load_default()


def load_mono(size):
    for p in [
        "/System/Library/Fonts/Menlo.ttc",
        "/System/Library/Fonts/Monaco.ttf",
        "/System/Library/Fonts/Courier.ttc",
    ]:
        if os.path.exists(p):
            try:
                return ImageFont.truetype(p, size=size)
            except Exception:
                pass
    return load_font(size)


def make_backdrop():
    """Pre-render static Rhine Lab darkroom blueprint grid once for speed."""
    img = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(img)
    # Fine 48px Swiss architectural grid
    for gx in range(48, W, 48):
        d.line([(gx, 64), (gx, H - 56)], fill=GRID, width=1)
    for gy in range(64, H - 56, 48):
        d.line([(48, gy), (W - 48, gy)], fill=GRID, width=1)
    # Corner registration crosshairs
    for cx, cy in [(48, 64), (W - 48, 64), (48, H - 56), (W - 48, H - 56)]:
        d.line([(cx - 8, cy), (cx + 8, cy)], fill=LINE_HI, width=1)
        d.line([(cx, cy - 8), (cx, cy + 8)], fill=LINE_HI, width=1)
    # Top 4px Rhine Orange rule
    d.rectangle([0, 0, W, 4], fill=ORANGE)
    return img


def render_scene_mp4(spec, out_mp4, ffmpeg_bin):
    dur = float(spec.get("duration", 5.5))
    total_frames = max(int(round(dur * FPS)), 24)
    idx = int(spec.get("idx", 1))
    total_scenes = int(spec.get("total", 4))
    code = str(spec.get("code") or f"SCENE 0{idx}")
    title = str(spec.get("title") or "")
    subtitle = str(spec.get("subtitle") or "")
    bullets = [str(b) for b in (spec.get("bullets") or [])[:3]]
    narration = str(spec.get("narration") or "")
    project_name = str(spec.get("projectName") or "REINLAB ENGR")
    tier_nodes = spec.get("tierNodes") or [
        {"tag": "01 UI", "zh": "前端控制台", "en": "UI SURFACES", "items": ["admin-console", "mall-miniapp", "store-console"]},
        {"tag": "02 API", "zh": "网关与 BFF", "en": "API GATEWAY", "items": ["gateway", "bff-admin", "bff-member"]},
        {"tag": "03 CORE", "zh": "核心业务中台", "en": "CORE DOMAINS", "items": ["product-center", "trade-center", "member-center", "points-center"]},
        {"tag": "04 DATA", "zh": "公共底座与 ACL", "en": "PLATFORM & ACL", "items": ["platform-common", "jd-vop-acl"]},
    ]
    aiff_path = spec.get("audioPath") or ""
    has_audio = bool(aiff_path and os.path.exists(aiff_path) and os.path.getsize(aiff_path) > 200)

    backdrop = make_backdrop()
    f_mono_xs = load_mono(13)
    f_mono_sm = load_mono(15)
    f_mono_lg = load_mono(76)
    f_title = load_font(40, bold=True)
    f_sub = load_font(20, bold=False)
    f_body = load_font(20, bold=False)
    f_cap = load_font(19, bold=False)
    f_chip = load_mono(12)

    cap_lines = textwrap.wrap(narration, width=44)[:2]

    cmd = [
        ffmpeg_bin, "-y",
        "-f", "rawvideo", "-vcodec", "rawvideo",
        "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", str(FPS),
        "-i", "-",
    ]
    if has_audio:
        cmd += ["-i", aiff_path]
    else:
        cmd += ["-f", "lavfi", "-t", f"{dur:.2f}", "-i", "anullsrc=r=44100:cl=stereo"]

    cmd += [
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "21",
        "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k",
        "-shortest", "-movflags", "+faststart", out_mp4,
    ]

    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)

    # Which tier is focused in this scene (idx=1 overviews all; idx 2..4 zoom tier 1..3)
    active_tier = -1 if idx == 1 else min(idx - 1, len(tier_nodes) - 1)

    for fi in range(total_frames):
        t_sec = fi / FPS
        p_scene = fi / max(total_frames - 1, 1)
        p_global = ((idx - 1) + p_scene) / max(total_scenes, 1)

        img = backdrop.copy()
        d = ImageDraw.Draw(img)

        # Oversized ghost index watermark (Rhine Lab signature!)
        d.text((54, 68), f"0{idx}", fill=(26, 23, 24), font=f_mono_lg)

        # Top telemetry strip
        blink = (fi // 10) % 2 == 0
        d.ellipse([48, 26, 56, 34], fill=SIGNAL if blink else (90, 120, 30))
        d.text((68, 22), f"RHINE LAB // GITDIAGRAM BRIEFING   ·   {code}", fill=MUTED, font=f_mono_sm)
        # Live animated audio spectrum bars (top right)
        for bi in range(12):
            amp = int(4 + 14 * abs(math.sin(t_sec * 9.5 + bi * 0.72)) * (0.45 + 0.55 * math.cos(t_sec * 3.1 + bi)))
            bx = W - 260 + bi * 8
            d.rectangle([bx, 38 - amp, bx + 4, 38], fill=ORANGE if bi % 3 == 0 else LINE_HI)
        d.text((W - 150, 22), f"0{idx} / 0{total_scenes}  {t_sec:04.1f}S", fill=ORANGE, font=f_mono_sm)
        d.line([(48, 54), (W - 48, 54)], fill=LINE, width=1)

        # Animated scanline sweep on scene entrance (first 0.6s)
        if t_sec < 0.65:
            sw_x = int(48 + ease_out_cubic(t_sec / 0.65) * (W - 96))
            d.line([(sw_x, 54), (sw_x, H - 56)], fill=ORANGE_DIM, width=2)

        # Left column: Kinetic Title + Subtitle + Staggered Feature Cards
        e_title = ease_out_cubic(t_sec / 0.45)
        tx_off = int((1.0 - e_title) * 32)
        d.text((56 + tx_off, 92), title[:22], fill=lerp_col(BG, INK, e_title), font=f_title)

        e_sub = ease_out_cubic((t_sec - 0.14) / 0.45)
        sx_off = int((1.0 - e_sub) * 24)
        d.text((56 + sx_off, 152), subtitle[:36], fill=lerp_col(BG, ORANGE, e_sub), font=f_sub)

        # Animated accent underline
        rule_w = int(600 * ease_out_cubic((t_sec - 0.18) / 0.55))
        d.rectangle([56, 192, 56 + rule_w, 194], fill=ORANGE)
        d.line([(56 + rule_w, 193), (670, 193)], fill=LINE, width=1)

        # Staggered bullet specimen cards
        by = 222
        for bi, btxt in enumerate(bullets):
            eb = ease_out_cubic((t_sec - (0.28 + bi * 0.18)) / 0.42)
            if eb > 0.02:
                bx = 56 + int((1.0 - eb) * 26)
                card_fill = lerp_col(BG, PANEL, eb)
                card_line = lerp_col(BG, LINE, eb)
                d.rectangle([bx, by, bx + 614, by + 72], fill=card_fill, outline=card_line, width=1)
                # Animated orange left bar growth
                bar_h = int(72 * eb)
                d.rectangle([bx, by, bx + 5, by + bar_h], fill=ORANGE)
                d.text((bx + 20, by + 10), f"NODE 0{bi + 1}", fill=lerp_col(BG, MUTED, eb), font=f_mono_xs)
                d.text((bx + 20, by + 32), btxt[:31], fill=lerp_col(BG, INK, eb), font=f_body)
            by += 88

        # Right column: LIVE ANIMATED 4-TIER ARCHITECTURE DIAGRAM
        rx0, ry0, rx1, ry1 = 708, 84, W - 48, 520
        d.rectangle([rx0, ry0, rx1, ry1], fill=PANEL, outline=LINE, width=1)
        d.rectangle([rx0, ry0, rx1, ry0 + 32], fill=(32, 28, 30), outline=LINE, width=1)
        d.ellipse([rx0 + 14, ry0 + 12, rx0 + 20, ry0 + 18], fill=SIGNAL)
        d.text((rx0 + 30, ry0 + 9), "LIVE TOPOLOGY // SIGNAL FLOW", fill=SUB_INK, font=f_mono_xs)
        d.text((rx1 - 118, ry0 + 9), f"{len(tier_nodes)} TIERS", fill=ORANGE, font=f_mono_xs)

        tier_top = ry0 + 48
        tier_h = 84
        tier_gap = 18
        centers_y = []

        for ti, tn in enumerate(tier_nodes[:4]):
            y0 = tier_top + ti * (tier_h + tier_gap)
            y1 = y0 + tier_h
            centers_y.append((y0 + y1) // 2)
            et = ease_out_cubic((t_sec - (0.1 + ti * 0.12)) / 0.4)
            is_hot = (active_tier == -1) or (active_tier == ti)
            pulse = 0.5 + 0.5 * math.sin(t_sec * 4.2 - ti * 0.9)

            box_x0 = rx0 + 22
            box_x1 = rx1 - 22
            fill_c = lerp_col(PANEL, PANEL_HI, 0.5 + 0.45 * pulse) if is_hot else (20, 18, 19)
            out_c = lerp_col(ORANGE_DIM, ORANGE, 0.55 + 0.45 * pulse) if is_hot else LINE
            d.rectangle([box_x0, y0, box_x1, y1], fill=lerp_col(PANEL, fill_c, et), outline=out_c, width=2 if is_hot else 1)
            d.rectangle([box_x0, y0, box_x0 + 6, y1], fill=ORANGE if is_hot else LINE)

            # Tier bilingual header
            d.text((box_x0 + 16, y0 + 8), f"{tn['tag']} · {tn['en']}", fill=ORANGE if is_hot else MUTED, font=f_mono_xs)
            d.text((box_x1 - 120, y0 + 8), tn["zh"][:8], fill=INK if is_hot else MUTED, font=f_mono_xs)

            # Real repo chips inside each tier!
            items = tn.get("items") or []
            cx = box_x0 + 16
            cy = y0 + 36
            for ci, item in enumerate(items[:4]):
                chip_txt = str(item)[:13]
                cw = max(72, min(116, len(chip_txt) * 8 + 14))
                if cx + cw > box_x1 - 12:
                    break
                chip_hot = is_hot and ((fi // 12 + ti + ci) % max(len(items[:4]), 1) == 0)
                d.rectangle(
                    [cx, cy, cx + cw, cy + 32],
                    fill=(44, 30, 22) if chip_hot else (24, 22, 23),
                    outline=ORANGE if chip_hot else LINE,
                    width=1,
                )
                d.text((cx + 7, cy + 9), chip_txt, fill=INK if is_hot else MUTED, font=f_chip)
                cx += cw + 8

        # Animated inter-tier buses + TRAVELING GLOWING ORANGE DATA PACKETS!
        for ti in range(min(len(tier_nodes), 4) - 1):
            y_start = tier_top + ti * (tier_h + tier_gap) + tier_h
            y_end = y_start + tier_gap
            for lane_dx in (-90, 0, 90):
                lx = (rx0 + rx1) // 2 + lane_dx
                d.line([(lx, y_start), (lx, y_end)], fill=ORANGE_DIM if (active_tier in (-1, ti, ti + 1)) else LINE, width=2)
                # Traveling packet dot smoothly interpolating down the pipe
                pkt_p = (t_sec * 1.35 + ti * 0.31 + (lane_dx + 90) * 0.002) % 1.0
                py = int(y_start + pkt_p * tier_gap)
                d.rectangle([lx - 3, py - 3, lx + 3, py + 3], fill=ORANGE)

        # Bottom synchronized subtitle bar (clean darkroom cinema caption)
        d.rectangle([48, 546, W - 48, 632], fill=PANEL, outline=LINE, width=1)
        d.rectangle([48, 546, 54, 632], fill=SIGNAL)
        cy = 562 if len(cap_lines) > 1 else 578
        for ln in cap_lines:
            d.text((74, cy), ln, fill=INK, font=f_cap)
            cy += 28

        # Smooth gliding global progress bar + footer metadata
        d.rectangle([48, 654, W - 48, 660], fill=(38, 35, 36))
        pw = int((W - 96) * p_global)
        d.rectangle([48, 654, 48 + pw, 660], fill=ORANGE)
        # Bright progress head
        d.rectangle([max(48, 48 + pw - 6), 652, 48 + pw + 2, 662], fill=INK)
        d.text((48, 672), f"{project_name}  //  24FPS KINETIC BRIEFING", fill=MUTED, font=f_mono_xs)
        d.text((W - 292, 672), "RHINE LAB × GITDIAGRAM STUDIO", fill=MUTED, font=f_mono_xs)

        # Subtle fade-in (first 6 frames) and fade-out (last 5 frames)
        if fi < 6 or fi >= total_frames - 5:
            alpha = (fi / 6.0) if fi < 6 else ((total_frames - 1 - fi) / 5.0)
            alpha = max(0.15, min(1.0, alpha))
            img = Image.blend(Image.new("RGB", (W, H), BG), img, alpha)

        proc.stdin.write(img.tobytes())

    proc.stdin.close()
    err = proc.stderr.read() if proc.stderr else b""
    proc.wait(timeout=45)
    if proc.returncode != 0:
        sys.stderr.write(err.decode("utf-8", errors="ignore")[-400:])
        sys.exit(proc.returncode)


def main():
    spec_path = sys.argv[1]
    out_mp4 = sys.argv[2]
    ffmpeg_bin = sys.argv[3]
    with open(spec_path, "r", encoding="utf-8") as f:
        spec = json.load(f)
    render_scene_mp4(spec, out_mp4, ffmpeg_bin)


if __name__ == "__main__":
    main()
