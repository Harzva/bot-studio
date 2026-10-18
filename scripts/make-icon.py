from PIL import Image, ImageDraw

S = 1024
img = Image.new('RGBA', (S, S), (0, 0, 0, 0))
d = ImageDraw.Draw(img)

pad = 96
inner = S - pad * 2
radius = int(inner * 0.225)

# 深色渐变底（squircle）
grad = Image.new('RGBA', (inner, inner), (0, 0, 0, 0))
gd = ImageDraw.Draw(grad)
top = (30, 36, 46)
bot = (12, 15, 19)
for y in range(inner):
    t = y / (inner - 1)
    c = tuple(int(top[i] * (1 - t) + bot[i] * t) for i in range(3)) + (255,)
    gd.line([(0, y), (inner, y)], fill=c)

mask = Image.new('L', (inner, inner), 0)
ImageDraw.Draw(mask).rounded_rectangle([0, 0, inner - 1, inner - 1], radius=radius, fill=255)
img.paste(grad, (pad, pad), mask)

# 内描边
d.rounded_rectangle([pad, pad, S - pad - 1, S - pad - 1], radius=radius, outline=(46, 54, 66, 255), width=4)

# 蓝色光球
cx = cy = S // 2
r = 258
orb = Image.new('RGBA', (r * 2, r * 2), (0, 0, 0, 0))
od = ImageDraw.Draw(orb)
for i in range(r, 0, -1):
    t = i / r
    c = (
        int(96 + (52 - 96) * t),
        int(146 + (96 - 146) * t),
        int(255 + (214 - 255) * t),
        255,
    )
    od.ellipse([r - i, r - i, r + i, r + i], fill=c)
img.paste(orb, (cx - r, cy - r), orb)

# 白色 O 标记。使用几何图形而不是系统字体，避免在不同 Mac 上回退成旧的 G
# 或出现字形尺寸差异；内圈保持蓝色光球的渐变。
mark = Image.new('RGBA', (S, S), (0, 0, 0, 0))
md = ImageDraw.Draw(mark)
outer = 164
inner = 91
md.ellipse([cx - outer, cy - outer, cx + outer, cy + outer], fill=(255, 255, 255, 255))
md.ellipse([cx - inner, cy - inner, cx + inner, cy + inner], fill=(0, 0, 0, 0))
img = Image.alpha_composite(img, mark)

img.save('build/icon.png')
print('icon.png', img.size)
