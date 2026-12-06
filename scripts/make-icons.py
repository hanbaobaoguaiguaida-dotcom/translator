# 生成应用图标（深色底 + 琥珀色"译"字）。需要 Pillow 和文泉驿正黑字体。
# 用法：python3 scripts/make-icons.py
import os
from PIL import Image, ImageDraw, ImageFont

FONT = "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc"
OUT = os.path.join(os.path.dirname(__file__), "..", "icons")
BG = (22, 22, 29)
FG = (232, 161, 90)
SUB = (154, 154, 171)

def make(size):
    s = size * 4  # 先画大图再缩小，边缘更平滑
    img = Image.new("RGB", (s, s), BG)
    d = ImageDraw.Draw(img)
    # 主字放在中央 60% 以内，满足 Android maskable 图标的安全区
    big = ImageFont.truetype(FONT, int(s * 0.50))
    d.text((s / 2, s * 0.47), "译", font=big, fill=FG, anchor="mm")
    small = ImageFont.truetype(FONT, int(s * 0.11))
    d.text((s / 2, s * 0.77), "中 · EN · 日", font=small, fill=SUB, anchor="mm")
    return img.resize((size, size), Image.LANCZOS)

for size in (180, 192, 512):
    make(size).save(os.path.join(OUT, f"icon-{size}.png"), optimize=True)
print("ok")
