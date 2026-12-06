# 决策报告产生器：把模板里的 {{IMG:name}} 换成压缩后的 data URI，输出单档 HTML（可直接发 Artifact）。
# 用法：python build.py <manifest.json>
# manifest 格式：
# {
#   "template": "report.tpl.html",            # 相对 manifest 所在目录
#   "output":   "report.html",
#   "images": [
#     {"name": "before", "path": "screenshots/before.png"},                       # 原图缩到 maxw（预设 420）
#     {"name": "after",  "path": "screenshots/after.png", "maxw": 360},
#     {"name": "crop",   "path": "screenshots/full.png", "crop": [0, 0, 1, 0.3]}, # 按比例裁切 x0,y0,x1,y1
#     {"name": "atlas",  "path": "screenshots/sheet.png", "box": [1238, 579, 442, 192]}  # 像素裁切 x,y,w,h
#   ]
# }
import base64, io, json, os, sys
from PIL import Image

def to_uri(spec):
    im = Image.open(spec["path"]).convert("RGB")
    w, h = im.size
    if "box" in spec:
        x, y, bw, bh = spec["box"]
        im = im.crop((x, y, x + bw, y + bh))
    elif "crop" in spec:
        c = spec["crop"]
        im = im.crop((int(w * c[0]), int(h * c[1]), int(w * c[2]), int(h * c[3])))
    maxw = spec.get("maxw", 420)
    if im.size[0] > maxw:
        im = im.resize((maxw, int(im.size[1] * maxw / im.size[0])), Image.LANCZOS)
    buf = io.BytesIO()
    im.save(buf, "JPEG", quality=spec.get("quality", 84), optimize=True)
    b = buf.getvalue()
    print(f"{spec['name']}: {im.size[0]}x{im.size[1]} {len(b)//1024}KB", file=sys.stderr)
    return "data:image/jpeg;base64," + base64.b64encode(b).decode()

def main():
    mpath = sys.argv[1]
    base = os.path.dirname(os.path.abspath(mpath))
    m = json.load(open(mpath, encoding="utf-8"))
    tpl = os.path.join(base, m["template"])
    out = os.path.join(base, m["output"])
    html = open(tpl, encoding="utf-8").read()
    for spec in m["images"]:
        html = html.replace("{{IMG:" + spec["name"] + "}}", to_uri(spec))
    left = [l.strip()[:80] for l in html.split("\n") if "{{IMG:" in l]
    if left:
        print("UNRESOLVED placeholders:", left, file=sys.stderr)
    open(out, "w", encoding="utf-8").write(html)
    print(f"written {len(html)//1024}KB -> {out}", file=sys.stderr)

if __name__ == "__main__":
    main()
