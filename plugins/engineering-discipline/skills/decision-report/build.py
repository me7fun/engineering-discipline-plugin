# 決策報告工具：兩種用法。
#
# 1) 附圖報告：把模板裡的 {{IMG:name}} 換成壓縮後的 data URI，輸出單檔 HTML（可直接發 Artifact），
#    產出後自動跑一次下方的檢查（只印警告，不擋產出）。需要 Pillow。
#    用法：python build.py <manifest.json>
#    manifest 格式：
#    {
#      "template": "report.tpl.html",            # 相對 manifest 所在目錄
#      "output":   "report.html",
#      "images": [
#        {"name": "before", "path": "screenshots/before.png"},                       # 原圖縮到 maxw（預設 420）
#        {"name": "after",  "path": "screenshots/after.png", "maxw": 360},
#        {"name": "crop",   "path": "screenshots/full.png", "crop": [0, 0, 1, 0.3]}, # 依比例裁切 x0,y0,x1,y1
#        {"name": "atlas",  "path": "screenshots/sheet.png", "box": [1238, 579, 442, 192]}  # 像素裁切 x,y,w,h
#      ]
#    }
#
# 2) 發佈前檢查：只用標準函式庫，不需要 Pillow。
#    用法：python build.py --check <report.html>
#    有任何警告 → 逐條印出（哪一段、哪一件、問題、實際值 vs 上限），exit code 1；全過 → 印「檢查通過」，exit 0。
#
# 檢查依賴的標記（寫法見 SKILL.md 與 examples/progress-decisions.html）：
#   - 段落 id：now／watch／roadmap／todo／decide／wiki／work／done（對應第 1～8 段，即畫面上的順序）。
#   - 分頁：<div role="tabpanel" id="progress|reply|log">，段落放法固定（TABS）：progress＝now＋watch＋roadmap、
#     reply＝todo＋decide＋wiki、log＝work＋done。分頁鈕 <button role="tab" aria-controls="分頁id"><span>名稱</span><b>數字</b></button>，
#     依序 progress／reply／log。
#   - 計件的項目帶 data-n 屬性；分頁鈕上的數字＝該分頁所有段落 data-n 的總和（watch、roadmap 不帶 data-n，所以「進度」＝進行中件數）。
#   - 做完的工作（work）與已處理（done）全部留在報告：這一輪的攤開，更早的收進同一段底下的
#     <details class="earlier"><summary>更早的 N 件</summary>…</details>；摺疊區的項目一樣帶 data-n，N＝摺疊區 data-n 件數。
#     「進度」「要你回覆」一定要有數字，「紀錄」可省略。
#   - 「要你回覆」三段的 <h2> 寫件數：「待決策 · 2 件」；空段「待決策 · 目前沒有」。
#   - 第 1 段每件：第一個 <b> 是標題，.st 是狀態標籤，其餘可見文字（不含 .k 編號、<details> 內）是「現在到哪、下一步」。
#   - 階段狀態：data-item="key" data-state="doing|ok|hold"；同一 key 在各段要一致，項目裡的 .st 顏色 class 也要一致。
#   - 編號：待決策／提案取 [data-pick] 的值；已處理取每件第一個 .k 的文字，攤開區與摺疊區各自照 A 再 W、遞增。
#   - 沒有這些標記的頁面（例如修前修後圖範本）對應的檢查直接略過。
import base64, io, json, math, os, re, sys, unicodedata
from html.parser import HTMLParser

# ---------- 長度上限：由手機寬度推算 ----------
# 以 360px 寬的手機為準，數值對照 examples/progress-decisions.html 在 max-width:560px 時的 CSS：
#   main 左右 padding 16px ×2          → 360 - 32 = 328
#   .card 左右 padding 16px ×2         → 328 - 32 = 296
#   .rows li 編號欄 38px ＋ 欄間距 10px  → 296 - 48 = 248px 可放字
#   第 1 段內文 .now 字級 13.5px        → 248 / 13.5 = 18.4 → 一行 18 個中文字，×3 行 = 54
#   第 1 段標題 <b> 字級 14.5px         → 248 / 14.5 = 17.1 → 標題一行 17 個中文字
# 字數用「中文字寬」算：全形／中日韓字算 1，半形英數與空白算 0.5（Ascii 在 Noto Sans TC 約半個中文字寬）。
PHONE_W, MAIN_PAD, CARD_PAD, KEY_COL, KEY_GAP = 360, 16, 16, 38, 10
NOW_BODY_PX, NOW_TITLE_PX, NOW_LINES = 13.5, 14.5, 3
TEXT_W = PHONE_W - 2 * MAIN_PAD - 2 * CARD_PAD - KEY_COL - KEY_GAP
NOW_BODY_MAX = math.floor(TEXT_W / NOW_BODY_PX) * NOW_LINES   # 54
NOW_TITLE_MAX = math.floor(TEXT_W / NOW_TITLE_PX)             # 17
LABEL_MAX = 10      # 狀態標籤（第 1、3 段的 .st）
LINE_MAX = 60       # 第 7 段（做完的工作）每件，攤開與摺疊都算（不含編號）

# 修改過程字眼：報告只寫現況。這份清單是唯一來源，SKILL.md 只指向這裡。
PROCESS_WORDS = ["已改正", "再改", "原本的原因", "照你的回覆改", "舊寫法", "用戶指出"]

SECTION_NAMES = {
    "now": "第 1 段 現在在做什麼", "watch": "第 2 段 要留意的", "roadmap": "第 3 段 各階段狀態",
    "todo": "第 4 段 要你動手的", "decide": "第 5 段 待決策", "wiki": "第 6 段 待同意的提案",
    "work": "第 7 段 做完的工作", "done": "第 8 段 已處理",
}
# 分頁：(分頁 id, 鈕上名稱, 所含段落)。順序即分頁鈕順序。
TABS = [
    ("progress", "進度", ("now", "watch", "roadmap")),
    ("reply", "要你回覆", ("todo", "decide", "wiki")),
    ("log", "紀錄", ("work", "done")),
]
REPLY_TITLES = {"todo": "要你動手的", "decide": "待決策", "wiki": "待同意的提案"}
STATES = ("doing", "ok", "hold")
VOID = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"}
SKIP_TEXT = {"script", "style", "template"}


class Node:
    def __init__(self, tag, attrs, parent):
        self.tag, self.attrs, self.parent, self.children = tag, dict(attrs), parent, []

    def cls(self):
        return (self.attrs.get("class") or "").split()

    def walk(self):
        for c in self.children:
            if isinstance(c, Node):
                yield c
                yield from c.walk()

    def find_all(self, pred):
        return [n for n in self.walk() if pred(n)]

    def find(self, pred):
        for n in self.walk():
            if pred(n):
                return n
        return None

    def text(self, skip=lambda n: False):
        out = []
        def rec(node):
            for c in node.children:
                if isinstance(c, str):
                    out.append(c)
                elif c.tag not in SKIP_TEXT and not skip(c):
                    rec(c)
        rec(self)
        return re.sub(r"\s+", " ", "".join(out)).strip()


class TreeBuilder(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.root = Node("#root", {}, None)
        self.stack = [self.root]

    def handle_starttag(self, tag, attrs):
        node = Node(tag, attrs, self.stack[-1])
        self.stack[-1].children.append(node)
        if tag not in VOID:
            self.stack.append(node)

    def handle_startendtag(self, tag, attrs):
        node = Node(tag, attrs, self.stack[-1])
        self.stack[-1].children.append(node)

    def handle_endtag(self, tag):
        for i in range(len(self.stack) - 1, 0, -1):
            if self.stack[i].tag == tag:
                del self.stack[i:]
                return

    def handle_data(self, data):
        self.stack[-1].children.append(data)


def width(s):
    w = 0.0
    for ch in s:
        w += 1.0 if unicodedata.east_asian_width(ch) in ("W", "F", "A") else 0.5
    return w


def fmt(n):
    return str(int(n)) if n == int(n) else f"{n:.1f}"


def short(s, n=18):
    return s if len(s) <= n else s[:n] + "…"


def has_attr(name):
    return lambda n: name in n.attrs


def check(path):
    tb = TreeBuilder()
    tb.feed(open(path, encoding="utf-8").read())
    tb.close()
    root = tb.root
    warns = []

    def warn(sec, item, msg):
        warns.append(f"[{SECTION_NAMES.get(sec, sec)}] {item}：{msg}")

    sections = {n.attrs["id"]: n for n in root.find_all(lambda n: n.tag == "section" and n.attrs.get("id"))}

    def items(sid):
        sec = sections.get(sid)
        return sec.find_all(has_attr("data-n")) if sec else []

    def label_of(node, i):
        k = node.find(lambda n: "k" in n.cls())
        b = node.find(lambda n: n.tag in ("b", "h3"))
        name = (k.text() + " " if k else "") + (short(b.text(lambda n: "k" in n.cls()).lstrip("· ")) if b else "")
        return f"第 {i} 件「{name.strip()}」" if name.strip() else f"第 {i} 件"

    # 1. 分頁：8 段各在正確的分頁；分頁鈕數字＝該分頁所有段落 data-n 的總和；「要你回覆」三段標題寫件數
    if any(sid in sections for sid in SECTION_NAMES):
        panels = {n.attrs["id"]: n for n in root.find_all(
            lambda n: n.attrs.get("role") == "tabpanel" and n.attrs.get("id"))}
        tabs = root.find_all(lambda n: n.attrs.get("role") == "tab")
        if not panels or not tabs or not root.find(lambda n: n.attrs.get("role") == "tablist"):
            warn("分頁", "版面", "找不到分頁（role=\"tablist\"／\"tab\"／\"tabpanel\"）；8 段要分別放進 #progress／#reply／#log")
        else:
            want = [pid for pid, _, _ in TABS]
            got = [t.attrs.get("aria-controls", "") for t in tabs]
            if got != want:
                warn("分頁", "分頁鈕", f"順序要是 {'／'.join(want)}，實際 {'／'.join(got) or '（無）'}")

            def panel_of(node):
                p = node.parent
                while p is not None:
                    if p.attrs.get("role") == "tabpanel":
                        return p.attrs.get("id", "")
                    p = p.parent
                return None

            for pid, pname, sids in TABS:
                if pid not in panels:
                    warn("分頁", f"「{pname}」", f"找不到 <div role=\"tabpanel\" id=\"{pid}\">")
                for sid in sids:
                    if sid not in sections:
                        warn(sid, "段落", f"找不到 <section id=\"{sid}\">（空段也要留著，寫「目前沒有」）")
                        continue
                    where = panel_of(sections[sid])
                    if where != pid:
                        warn(sid, "段落", f"要放在「{pname}」分頁（#{pid}），實際在{'分頁外' if where is None else f' #{where}'}")
            spec = {pid: (pname, sids) for pid, pname, sids in TABS}
            for t in tabs:
                pid = t.attrs.get("aria-controls", "")
                label = t.text(lambda n: n.tag == "b") or pid
                if pid not in spec:
                    warn("分頁", f"分頁鈕「{label}」", f"aria-controls=\"{pid}\" 不是 progress／reply／log")
                    continue
                pname, sids = spec[pid]
                b = t.find(lambda n: n.tag == "b")
                real = sum(len(items(sid)) for sid in sids)
                parts = "＋".join(f"{SECTION_NAMES[sid]} {len(items(sid))}" for sid in sids)
                if not b:
                    if pid != "log":
                        warn("分頁", f"分頁鈕「{label}」", f"缺數字（<b>{real}</b>）")
                    continue
                shown = b.text()
                if not shown.isdigit() or int(shown) != real:
                    warn("分頁", f"分頁鈕「{label}」", f"鈕上寫 {shown or '（空）'}，實際 {real} 件（{parts}，data-n）")
        for sid, title in REPLY_TITLES.items():
            if sid not in sections:
                continue
            h2 = sections[sid].find(lambda n: n.tag == "h2")
            t = h2.text() if h2 else ""
            real = len(items(sid))
            m = re.search(r"(\d+)\s*[件條]", t)
            ok = (m and int(m.group(1)) == real) or (real == 0 and "目前沒有" in t)
            if not ok:
                hint = f"「{title} · {real} 件」" if real else f"「{title} · 目前沒有」"
                warn(sid, "段落標題", f"標題「{t or '（空）'}」要寫件數，例如{hint}（data-n 實際 {real} 件）")

    # 2. 第 1 段：標題、狀態標籤、可見文字
    for i, it in enumerate(items("now"), 1):
        name = label_of(it, i)
        b = it.find(lambda n: n.tag == "b")
        title = b.text() if b else ""
        if not title:
            warn("now", name, "缺標題（每件第一個 <b>）")
        elif width(title) > NOW_TITLE_MAX:
            warn("now", name, f"標題過長 — 實際 {fmt(width(title))} 字，上限 {NOW_TITLE_MAX} 字（手機一行）")
        if not it.find(lambda n: "st" in n.cls()):
            warn("now", name, "缺狀態標籤（.st）")
        body = it.text(lambda n: n is b or n.tag == "details" or "k" in n.cls() or "st" in n.cls())
        if width(body) > NOW_BODY_MAX:
            warn("now", name, f"可見文字過長（不含標題、標籤、<details>）— 實際 {fmt(width(body))} 字，上限 {NOW_BODY_MAX} 字（手機 {NOW_LINES} 行），細節收進 <details>")

    # 狀態標籤字數（第 1 段每件、第 3 段每列）；第 3 段每列都要有 data-state
    roadmap_rows = []
    if "roadmap" in sections:
        roadmap_rows = sections["roadmap"].find_all(
            lambda n: n.tag == "li" and n.parent is not None and "rows" in n.parent.cls())
        for i, row in enumerate(roadmap_rows, 1):
            if "data-state" not in row.attrs:
                warn("roadmap", label_of(row, i), "缺 data-state（doing／ok／hold）")
    for sid, rows in (("now", items("now")), ("roadmap", roadmap_rows)):
        for i, it in enumerate(rows, 1):
            for st in it.find_all(lambda n: "st" in n.cls()):
                t = st.text()
                if width(t) > LABEL_MAX:
                    warn(sid, label_of(it, i), f"狀態標籤「{short(t)}」過長 — 實際 {fmt(width(t))} 字，上限 {LABEL_MAX} 字")

    # 3. 第 7 段每件一行（攤開與摺疊區都檢查）
    for i, it in enumerate(items("work"), 1):
        t = it.text(lambda n: "k" in n.cls())
        if width(t) > LINE_MAX:
            warn("work", label_of(it, i), f"過長 — 實際 {fmt(width(t))} 字，上限 {LINE_MAX} 字（只留結果與一個關鍵數字）")

    # 4. data-item／data-state 一致
    seen = {}
    for sid, sec in sections.items():
        for n in sec.find_all(has_attr("data-state")):
            state = n.attrs["data-state"]
            key = n.attrs.get("data-item", "")
            where = f"data-item=\"{key}\"" if key else label_of(n, "?")
            if state not in STATES:
                warn(sid, where, f"data-state=\"{state}\" 不是 doing／ok／hold")
                continue
            for st in n.find_all(lambda x: "st" in x.cls()):
                other = [c for c in st.cls() if c in STATES and c != state]
                if other:
                    warn(sid, where, f"標籤顏色 class 是 {other[0]}，data-state 是 {state}")
            if key:
                seen.setdefault(key, []).append((sid, state))
    for key, places in seen.items():
        if len({s for _, s in places}) > 1:
            desc = "、".join(f"{SECTION_NAMES.get(sid, sid)}={s}" for sid, s in places)
            warn("跨段", f"data-item=\"{key}\"", f"狀態不一致：{desc}（以第 3 段為準）")

    # 5. A／W 編號
    num_re = re.compile(r"^([AW])(\d+)$")
    pending = {}
    for sid, prefix in (("decide", "A"), ("wiki", "W")):
        got = []
        for i, it in enumerate(items(sid), 1):
            pk = it.find(has_attr("data-pick"))
            k = it.find(lambda n: "k" in n.cls())
            no = (pk.attrs["data-pick"] if pk else (k.text() if k else "")).strip()
            if not num_re.match(no):
                warn(sid, label_of(it, i), f"讀不到編號（要像 {prefix}12），實際「{no}」")
                continue
            if not no.startswith(prefix):
                warn(sid, label_of(it, i), f"{no} 放錯段（這段只放 {prefix} 開頭）")
            if no in got:
                warn(sid, label_of(it, i), f"{no} 在同一段重複")
            got.append(no)
            pending[no] = sid
    def folded(node):
        p = node.parent
        while p is not None:
            if p.tag == "details" and "earlier" in p.cls():
                return True
            p = p.parent
        return False

    done = []
    for i, it in enumerate(items("done"), 1):
        k = it.find(lambda n: "k" in n.cls())
        no = k.text() if k else ""
        if not num_re.match(no):
            warn("done", f"第 {i} 件", f"讀不到編號（每件第一個 .k 要像 A12／W3），實際「{no}」")
            continue
        if no in [d for d, _, _ in done]:
            warn("done", f"{no}", "在同一段重複")
        if no in pending:
            warn("done", f"{no}", f"同時出現在{SECTION_NAMES[pending[no]]}和已處理（決定過就從原段刪掉）")
        done.append((no, i, folded(it)))
    # 攤開區（這一輪）與摺疊區（更早的）各自照 A 再 W、遞增
    for region, fold in (("攤開區", False), ("摺疊區「更早的」", True)):
        last = None
        for no, i, f in done:
            if f != fold:
                continue
            p, n = no[0], int(no[1:])
            if last:
                lp, ln, lno = last
                if p == "A" and lp == "W":
                    warn("done", no, f"{region}裡 A 要排在 W 前面（排在 {lno} 後面）")
                elif p == lp and n <= ln:
                    warn("done", no, f"{region}裡編號沒有遞增（排在 {lno} 後面）")
            last = (p, n, no)

    # 5b. 「更早的 N 件」摺疊區：N＝裡面 data-n 件數；要留意的（watch）不帶 data-n
    for sid in ("work", "done"):
        sec = sections.get(sid)
        if not sec:
            continue
        for d in sec.find_all(lambda n: n.tag == "details" and "earlier" in n.cls()):
            sm = d.find(lambda n: n.tag == "summary")
            t = sm.text() if sm else ""
            real = len(d.find_all(has_attr("data-n")))
            m = re.search(r"更早的\s*(\d+)\s*件", t)
            if not m:
                warn(sid, "摺疊區", f"摘要「{t or '（空）'}」要寫「更早的 {real} 件」")
            elif int(m.group(1)) != real:
                warn(sid, "摺疊區", f"摘要寫 {m.group(1)} 件，裡面實際 {real} 件（data-n）")
    if "watch" in sections and sections["watch"].find(has_attr("data-n")):
        warn("watch", "段落", "要留意的不計件，項目不要帶 data-n（「進度」的數字只算進行中）")

    # 6. 修改過程字眼
    body = root.text()
    for w in PROCESS_WORDS:
        for m in re.finditer(re.escape(w), body):
            ctx = body[max(0, m.start() - 10): m.end() + 10]
            warn("全文", f"「{w}」", f"出現修改過程字眼：…{ctx}…（只寫現況）")

    # 7. 待決策／提案（以及要你動手的）每件要有選項框
    for sid in ("todo", "decide", "wiki"):
        for i, it in enumerate(items(sid), 1):
            if not it.find(has_attr("data-pick")):
                warn(sid, label_of(it, i), "沒有選項框（<div class=\"pick\" data-pick=… data-opts=…>）")

    return warns


def run_check(path):
    warns = check(path)
    if warns:
        print(f"檢查 {path}：{len(warns)} 個警告")
        for w in warns:
            print("  - " + w)
    else:
        print(f"檢查通過：{path}")
    return 1 if warns else 0


def to_uri(spec):
    from PIL import Image  # 延遲載入：--check 不需要 Pillow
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


def build(mpath):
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
    run_check(out)  # 只印警告，不擋產出


def main():
    args = sys.argv[1:]
    if len(args) == 2 and args[0] == "--check":
        sys.exit(run_check(args[1]))
    if len(args) == 1 and not args[0].startswith("-"):
        build(args[0])
        return
    print("用法：python build.py <manifest.json>  或  python build.py --check <report.html>", file=sys.stderr)
    sys.exit(2)


if __name__ == "__main__":
    main()
