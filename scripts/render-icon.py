#!/usr/bin/env python3
"""
把 icon.svg 的几何用 Pillow 重画成 PNG（本机没有 cairosvg/rsvg，用 4 倍超采样再降采样）。
几何参数必须与 icon.svg 一致；改图标时两边一起改。

用法：python3 scripts/render-icon.py            # 重写 docs/icon-180.png 与 icon-512.png
依赖：Pillow、numpy（DSH 附带的 python 里有）
"""
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
S = 4  # 超采样倍数：viewBox 128 -> 512
W = 128 * S


def lerp_gradient(size: tuple[int, int], start: tuple[int, int, int], end: tuple[int, int, int]) -> Image.Image:
    """沿左上->右下对角线的线性渐变。"""
    y, x = np.mgrid[0:size[1], 0:size[0]]
    t = (x + y) / (2 * (size[0] - 1))
    rgb = np.zeros((size[1], size[0], 4), dtype=np.uint8)
    for channel in range(3):
        rgb[:, :, channel] = np.uint8(start[channel] + (end[channel] - start[channel]) * t)
    rgb[:, :, 3] = 255
    return Image.fromarray(rgb, 'RGBA')


def scaled(points):
    return [(x * S, y * S) for x, y in points]


def rounded_rect(size: tuple[int, int], box, radius: int, fill=(255, 255, 255, 255)) -> Image.Image:
    mask = Image.new('L', size, 0)
    ImageDraw.Draw(mask).rounded_rectangle([v * S for v in box], radius=radius * S, fill=255)
    layer = Image.new('RGBA', size, fill)
    layer.putalpha(mask)
    return layer


def main() -> None:
    size = (W, W)
    canvas = Image.new('RGBA', size, (0, 0, 0, 0))

    # 面板：深蓝黑对角渐变，圆角 30
    panel = lerp_gradient(size, (0x15, 0x1F, 0x38), (0x06, 0x0A, 0x15))
    panel.putalpha(rounded_rect(size, (4, 4, 124, 124), 30).getchannel('A'))
    canvas.alpha_composite(panel)

    # 顶部窗口条（7% 白）与分隔线（12% 白），都裁在圆角面板内
    clip = rounded_rect(size, (4, 4, 124, 124), 30).getchannel('A')
    strip = Image.new('RGBA', size, (255, 255, 255, 0))
    ImageDraw.Draw(strip).rectangle([4 * S, 4 * S, 124 * S, 37 * S], fill=(255, 255, 255, 18))
    strip.putalpha(Image.fromarray(np.minimum(np.array(strip.getchannel('A')), np.array(clip))))
    canvas.alpha_composite(strip)
    line = Image.new('RGBA', size, (0, 0, 0, 0))
    ImageDraw.Draw(line).rectangle([4 * S, 36 * S, 124 * S, 38 * S], fill=(255, 255, 255, 31))
    line.putalpha(Image.fromarray(np.minimum(np.array(line.getchannel('A')), np.array(clip))))
    canvas.alpha_composite(line)

    # 三个小圆点
    draw = ImageDraw.Draw(canvas)
    for cx, color in ((22.5, (0x63, 0xF5, 0xC9)), (33, (0x4F, 0xA8, 0xFF)), (43.5, (0x8D, 0x9A, 0xB5))):
        r = 3.4 * S
        draw.ellipse([cx * S - r, 20.5 * S - r, cx * S + r, 20.5 * S + r], fill=color + (255,))

    # 内描边（8% 白）
    inner = Image.new('RGBA', size, (0, 0, 0, 0))
    ImageDraw.Draw(inner).rounded_rectangle([10.5 * S, 10.5 * S, 117.5 * S, 117.5 * S], radius=25 * S, outline=(255, 255, 255, 20), width=2 * S)
    canvas.alpha_composite(inner)

    # 提示符折线：青->蓝渐变笔画，圆头圆角
    stroke_mask = Image.new('L', size, 0)
    ImageDraw.Draw(stroke_mask).line(scaled([(31, 58), (52, 74.5), (31, 91)]), fill=255, width=9 * S, joint='curve')
    stroke_grad = lerp_gradient(size, (0x63, 0xF5, 0xC9), (0x4F, 0xA8, 0xFF))
    stroke_grad.putalpha(stroke_mask)
    canvas.alpha_composite(stroke_grad)

    # 光标方块
    draw.rounded_rectangle([62 * S, 84 * S, 93 * S, 92.5 * S], radius=4.25 * S, fill=(0xE9, 0xF2, 0xFF, 255))

    out = canvas.resize((180, 180), Image.LANCZOS)
    out.save(ROOT / 'docs' / 'icon-180.png')
    canvas.resize((512, 512), Image.LANCZOS).save(ROOT / 'icon-512.png')
    (ROOT / 'docs' / 'icon.svg').write_text((ROOT / 'icon.svg').read_text(), encoding='utf-8')
    print('wrote docs/icon-180.png, icon-512.png, docs/icon.svg')


if __name__ == '__main__':
    main()
