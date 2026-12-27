#!/usr/bin/env python3
"""Render a crisp 1280x720 Rhine Lab darkroom explainer slide PNG for GitDiagram video."""
import json
import os
import sys
import textwrap
from PIL import Image, ImageDraw, ImageFont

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
    for p in ["/System/Library/Fonts/Menlo.ttc", "/System/Library/Fonts/Monaco.ttf", "/System/Library/Fonts/Courier.ttc"]:
        if os.path.exists(p):
            try:
                return ImageFont.truetype(p, size=size)
            except Exception:
                pass
    return load_font(size)

def main():
    spec_path = sys.argv[1]
    out_path = sys.argv[2]
    with open(spec_path, "r", encoding="utf-8") as f:
        s = json.load(f)

    W, H = 1280, 720
    BG = (20, 18, 19)        # #141213 Rhine darkroom
    PANEL = (28, 25, 27)     # #1c191b
    LINE = (52, 49, 47)      # #34312f
    INK = (236, 235, 231)    # #ecebe7
    MUTED = (154, 151, 146)  # #9a9792
    ORANGE = (255, 122, 26)  # #ff7a1a Rhine Orange
    SIGNAL = (194, 246, 58)  # #c2f63a Signal green dot

    img = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(img)

    # Subtle architectural grid
    for gx in range(64, W, 64):
        d.line([(gx, 64), (gx, H - 72)], fill=(28, 26, 27), width=1)
    for gy in range(64, H - 64, 64):
        d.line([(56, gy), (W - 56, gy)], fill=(28, 26, 27), width=1)

    # Top Rhine orange telemetry bar
    d.rectangle([0, 0, W, 6], fill=ORANGE)

    f_mono_sm = load_mono(16)
    f_mono_xs = load_mono(14)
    f_title = load_font(44, bold=True)
    f_sub = load_font(22, bold=False)
    f_body = load_font(22, bold=False)
    f_cap = load_font(20, bold=False)

    idx = int(s.get("idx", 1))
    total = int(s.get("total", 4))
    code = str(s.get("code") or f"SCENE 0{idx}")

    # Header telemetry row
    d.ellipse([56, 30, 64, 38], fill=SIGNAL)
    d.text((76, 24), f"RHINE LAB // GITDIAGRAM EXPLAINER   ·   {code}", fill=MUTED, font=f_mono_sm)
    d.text((W - 210, 24), f"FRAME 0{idx} / 0{total}", fill=ORANGE, font=f_mono_sm)
    d.line([(56, 58), (W - 56, 58)], fill=LINE, width=1)

    # Left column: Title + Subtitle + Bullet cards
    title = str(s.get("title") or "")
    subtitle = str(s.get("subtitle") or "")
    d.text((56, 94), title[:26], fill=INK, font=f_title)
    d.text((56, 160), subtitle[:42], fill=ORANGE, font=f_sub)
    d.line([(56, 206), (760, 206)], fill=LINE, width=1)

    bullets = s.get("bullets") or []
    by = 236
    for b in bullets[:3]:
        d.rectangle([56, by, 760, by + 68], fill=PANEL, outline=LINE, width=1)
        d.rectangle([56, by, 62, by + 68], fill=ORANGE)
        txt = str(b or "")[:36]
        d.text((80, by + 19), txt, fill=INK, font=f_body)
        by += 84

    # Right column: 4-Tier Architecture Mini-Map highlighting active scene tier
    tiers = [
        ("01 UI", "前端与端上控制台", "UI SURFACES"),
        ("02 API", "网关与 BFF 适配层", "API GATEWAY"),
        ("03 CORE", "核心业务领域中台", "CORE DOMAINS"),
        ("04 DATA", "公共底座与防腐层", "PLATFORM & ACL"),
    ]
    d.rectangle([800, 94, W - 56, 512], fill=PANEL, outline=LINE, width=1)
    d.text((824, 112), "SYSTEM TOPOLOGY // 4-TIER MAP", fill=MUTED, font=f_mono_xs)
    ty = 152
    for ti, (tag, zh, en) in enumerate(tiers):
        active = (idx == 1) or (idx == ti + 1) or (idx == 4 and ti == 3)
        box_outline = ORANGE if active else LINE
        box_fill = (38, 28, 22) if active else BG
        d.rectangle([824, ty, W - 80, ty + 70], fill=box_fill, outline=box_outline, width=2 if active else 1)
        d.rectangle([824, ty, 834, ty + 70], fill=ORANGE if active else LINE)
        d.text((848, ty + 10), f"{tag}  ·  {en}", fill=ORANGE if active else MUTED, font=f_mono_xs)
        d.text((848, ty + 34), zh, fill=INK if active else MUTED, font=f_cap)
        if ti < 3:
            cx = (824 + W - 80) // 2
            d.line([(cx, ty + 70), (cx, ty + 88)], fill=ORANGE if active else LINE, width=2)
        ty += 88

    # Bottom caption strip + progress bar
    d.rectangle([56, 540, W - 56, 626], fill=PANEL, outline=LINE, width=1)
    d.rectangle([56, 540, 62, 626], fill=SIGNAL)
    narration = str(s.get("narration") or "")
    lines = textwrap.wrap(narration, width=48)[:2]
    cy = 556 if len(lines) > 1 else 570
    for ln in lines:
        d.text((82, cy), ln, fill=INK, font=f_cap)
        cy += 28

    # Progress bar
    d.rectangle([56, 654, W - 56, 660], fill=(42, 39, 41))
    pw = int((W - 112) * (idx / max(total, 1)))
    d.rectangle([56, 654, 56 + pw, 660], fill=ORANGE)
    d.text((56, 672), str(s.get("projectName") or "REINLAB ENGR"), fill=MUTED, font=f_mono_xs)
    d.text((W - 310, 672), "TT-ARCHIFY × GITDIAGRAM · RHINE LAB", fill=MUTED, font=f_mono_xs)

    img.save(out_path, "PNG")

if __name__ == "__main__":
    main()
