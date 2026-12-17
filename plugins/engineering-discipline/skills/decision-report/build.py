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
#    專案有總表（.claude/overview.md，從目前目錄或 CLAUDE_PROJECT_DIR 找，worktree 找主資料夾那一份）、而且總表頁面已發佈時，
#    另外檢查頁首有「← 總表」連結、網址和總表的「頁面」相同（尾巴的 / 不計）。總表還沒發佈只印一行提示，不算警告。
#    用法：python build.py --check <report.html>
#    有任何警告 → 逐條印出（哪一段、哪一件、問題、實際值 vs 上限），exit code 1；全過 → 印「檢查通過」，exit 0。
#
# 檢查依賴的標記（寫法見 SKILL.md 與 examples/progress-decisions.html）：
#   - 段落 id：now／watch／roadmap／todo／decide／wiki／work／done（對應第 1～8 段，即畫面上的順序）。
#   - 分頁：<div role="tabpanel" id="progress|reply|log">，段落放法固定（TABS）：progress＝now＋watch＋roadmap、
#     reply＝todo＋decide＋wiki、log＝work＋done。分頁鈕 <button role="tab" aria-controls="分頁id"><span>名稱</span><b>數字</b></button>，
#     依序 progress／reply／log。
#   - 件數照結構算（ROWS）：now／work／done 是 <ul class="rows"> 的每個 <li>（含摺疊區），todo／decide／wiki 是每張
#     <article class="item">。這些列都要帶 data-n，少了就警告；watch、roadmap 不計件，帶了 data-n 也警告。
#     分頁鈕上的數字＝該分頁各段件數的總和（所以「進度」＝進行中件數）。「進度」「要你回覆」一定要有數字，「紀錄」可省略。
#   - 做完的工作（work）與已處理（done）全部留在報告：這一輪的攤開，更早的收進同一段底下的
#     <details class="earlier"><summary>更早的 N 件</summary>…</details>，N＝摺疊區件數。兩段的 <h2> 不寫件數。
#     第 7、8 段每一行帶 id（work-流水號／小寫編號），全頁的 href="#x" 都要找得到 id="x"，id 不能重複。
#     第 7 段流水號整段不重複、各區遞增、攤開區比摺疊區大；同一列（不含編號）不能同時在攤開區和摺疊區。
#   - 「要你回覆」三段的 <h2> 寫件數：「待決策 · 2 件」；空段「待決策 · 目前沒有」。頁首摘要不寫件數。
#   - 選項框：todo／decide／wiki 每張卡一個 [data-pick]，T／A／W＋數字、字首合段、全頁不重複、等於卡片第一個 .k；
#     data-opts 2～3 項、依序 a／b／c、每項 ^[a-z]:[^|"\\]+$；todo 固定 a:做好了|b:卡住了，wiki 固定 a:同意|b:不同意。
#   - 提案卡（wiki）：<h3> 編號後的標題開頭是【新頁】、【補寫】或【改寫】（簡體也收）；補寫、改寫卡要有 <p class="wiki-target wiki-had">（那頁已經有什麼）。
#   - 第 1 段每件：第一個 <b> 是標題，.st 是狀態標籤，其餘可見文字（不含 .k 編號、<details> 內）是「現在到哪、下一步」。
#   - 階段狀態：data-item="key" data-state="doing|ok|hold"；同一 key 在各段要一致，項目裡的 .st 顏色 class 也要一致。
#   - 編號：已處理取每件第一個 .k 的文字，攤開區與摺疊區各自照 A 再 W、遞增，整段不重複。
#   - 版本：<style> 和每段 <script> 帶 data-dr，不能比 DR_CURRENT 舊（帶 data-dr-own 的是報告自己加的，跳過）；<main data-poll="on|off">（off＝預設，不定期讀；on＝使用者要求、排程已建）。
#   - 沒有這些標記的頁面（例如修前修後圖範本）對應的檢查直接略過。
import base64, io, json, math, os, re, sys, unicodedata
from html.parser import HTMLParser

# ---------- 長度上限：由手機寬度推算 ----------
# 以 360px 寬的手機為準，數值對照 examples/progress-decisions.html 在 max-width:560px 時的 CSS：
#   main 左右 padding 16px ×2          → 360 - 32 = 328
#   .card 左右邊框 1px ×2              → 328 - 2  = 326
#   .card 左右 padding 16px ×2         → 326 - 32 = 294
#   .rows li 編號欄 38px ＋ 欄間距 10px  → 294 - 48 = 246px 可放字（Edge 360px 實測 246）
#   第 1 段內文 .now 字級 13.5px        → 246 / 13.5 = 18.2 → 一行 18 個中文字，×3 行 = 54
#   第 1 段標題 <b> 字級 14.5px         → 246 / 14.5 = 16.9 → 標題一行 16 個中文字
# 字數用「中文字寬」算：全形／中日韓字算 1，半形英數與空白算 0.5（Ascii 在 Noto Sans TC 約半個中文字寬）。
PHONE_W, MAIN_PAD, CARD_BORDER, CARD_PAD, KEY_COL, KEY_GAP = 360, 16, 1, 16, 38, 10
NOW_BODY_PX, NOW_TITLE_PX, NOW_LINES = 13.5, 14.5, 3
TEXT_W = PHONE_W - 2 * MAIN_PAD - 2 * CARD_BORDER - 2 * CARD_PAD - KEY_COL - KEY_GAP   # 246
NOW_BODY_MAX = math.floor(TEXT_W / NOW_BODY_PX) * NOW_LINES   # 54
NOW_TITLE_MAX = math.floor(TEXT_W / NOW_TITLE_PX)             # 16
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
PICK_PREFIX = {"todo": "T", "decide": "A", "wiki": "W"}
FIXED_OPTS = {"todo": "a:做好了|b:卡住了", "wiki": "a:同意|b:不同意"}
# 件數：阿拉伯數字或中文數字（一～十、百、兩、幾）＋件／條
COUNT_RE = re.compile(r"(?:\d+|(?<![這每哪同任])[一二三四五六七八九十百兩幾]+)\s*[件條]")  # 「這一件」「每一件」不算件數
ID_RE = re.compile(r"(?<![A-Za-z0-9])[TAW]\d+")
# 範例的 <style>／<script> 目前的版本（data-dr）。範例改了樣式或腳本就把兩邊一起加版本。
DR_CURRENT = "0.9.2"
POLL_VALUES = ("on", "off")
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

    def is_row(n):
        return n.tag == "li" and n.parent is not None and n.parent.tag == "ul" and "rows" in n.parent.cls()

    # 件數照結構算，不靠 data-n：少寫 data-n 的列也算進來，另外警告
    def items(sid):
        sec = sections.get(sid)
        if not sec:
            return []
        if sid in PICK_PREFIX:
            return sec.find_all(lambda n: n.tag == "article" and "item" in n.cls())
        if sid in ("now", "work", "done"):
            return sec.find_all(is_row)
        return []

    def folded(node):
        p = node.parent
        while p is not None:
            if p.tag == "details" and "earlier" in p.cls():
                return True
            p = p.parent
        return False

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
                    diff = f"差 {real - int(shown):+d}；" if shown.isdigit() else ""
                    warn("分頁", f"分頁鈕「{label}」", f"鈕上寫 {shown or '（空）'}，實際 {real} 件（{diff}{parts}）；件數照結構算，也確認每件都有 data-n")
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
                warn(sid, "段落標題", f"標題「{t or '（空）'}」要寫件數，例如{hint}（實際 {real} 件）")
        # 第 7、8 段的標題、頁首摘要不寫件數（件數只在分頁鈕和「要你回覆」三段標題，由檢查比對）
        for sid in ("work", "done"):
            h2 = sections[sid].find(lambda n: n.tag == "h2") if sid in sections else None
            if h2 and (COUNT_RE.search(h2.text()) or ID_RE.search(h2.text())):
                warn(sid, "段落標題", f"標題「{h2.text()}」不要寫件數或編號（含中文數字、A54～A56 這類範圍），改用固定標題（例如「這一輪的攤開，更早的收在下面」）")
        # 樣式與腳本的版本：舊報告用小幅修改更新時，腳本還是舊的
        def ver(v):
            return tuple(int(x) for x in v.split(".")) if re.fullmatch(r"\d+(\.\d+)*", v or "") else None
        # 報告自己加的 <style data-dr-own>／<script data-dr-own> 不比版本，升級時原樣保留
        blocks = root.find_all(lambda n: n.tag in ("style", "script") and "src" not in n.attrs and "data-dr-own" not in n.attrs)
        for n in blocks:
            v = n.attrs.get("data-dr")
            if ver(v) is None or ver(v) < ver(DR_CURRENT):
                warn("版本", f"<{n.tag}>", f"腳本或樣式是舊版（data-dr={v or '沒有'}，目前 {DR_CURRENT}），整段換成範例目前的版本；報告自己的設定（例如 <main data-poll>）保留，報告自己加的樣式或腳本改放進 data-dr-own 段落")
        main = root.find(lambda n: n.tag == "main")
        poll = main.attrs.get("data-poll") if main else None
        if poll not in POLL_VALUES:
            warn("版本", "<main>", f"data-poll 要是 on 或 off，實際「{poll or '沒有'}」（off＝預設，不定期讀；on＝使用者要求、排程已建）")
        header = root.find(lambda n: n.tag == "header")
        if header:
            for m in COUNT_RE.finditer(header.text()):
                ht = header.text()
                warn("頁首", "摘要", f"不要寫件數（…{ht[max(0, m.start() - 8): m.end() + 8]}…），件數看分頁鈕")

    # 計件的列都要帶 data-n；第 2、3 段不計件
    for sid in ("now", "todo", "decide", "wiki", "work", "done"):
        for i, it in enumerate(items(sid), 1):
            if "data-n" not in it.attrs:
                warn(sid, label_of(it, i), "這一列沒有 data-n（每件都要帶，件數才對得上）")
    for sid in ("watch", "roadmap"):
        if sid in sections and sections[sid].find(has_attr("data-n")):
            warn(sid, "段落", f"{SECTION_NAMES[sid]}不計件，項目不要帶 data-n（「進度」的數字只算進行中）")

    # 連結與 id：每個 href="#x" 都要有 id="x"；id 不能重複（搬段後舊卡片沒刪，連結會跑到舊的那張）
    ids = {}
    for n in root.walk():
        if "id" in n.attrs:
            ids[n.attrs["id"]] = ids.get(n.attrs["id"], 0) + 1
    for k, c in ids.items():
        if c > 1:
            warn("全文", f"id=\"{k}\"", f"重複 {c} 次")
    for a in root.find_all(lambda n: (n.attrs.get("href") or "").startswith("#") and len(n.attrs["href"]) > 1):
        tid = a.attrs["href"][1:]
        if tid not in ids:
            warn("連結", f"「{a.text() or a.attrs['href']}」", f"連到 #{tid}，但頁面上沒有 id=\"{tid}\"（搬到第 7、8 段的列要帶小寫編號的 id，或改連結）")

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

    # 3. 第 7 段：流水號、同一列不能在攤開區和摺疊區各一份
    seen_no, seen_txt, regions = {}, {}, {False: [], True: []}
    for i, it in enumerate(items("work"), 1):
        k = it.find(lambda n: "k" in n.cls())
        no = k.text() if k else ""
        txt = it.text(lambda n: "k" in n.cls())
        if not no.isdigit():
            warn("work", label_of(it, i), f"流水號要是數字（第一個 .k），實際「{no}」")
        else:
            if no in seen_no:
                warn("work", label_of(it, i), f"流水號 {no} 重複")
            seen_no[no] = True
            regions[folded(it)].append(int(no))
        if txt in seen_txt:
            where = "攤開區和摺疊區都有" if seen_txt[txt] != folded(it) else "同一區出現兩次"
            warn("work", label_of(it, i), f"同一列{where}（開新一輪時移進摺疊區，原處要刪）")
        seen_txt[txt] = folded(it)
    for fold, nums in regions.items():
        if nums != sorted(nums):
            warn("work", "流水號", f"{'摺疊區' if fold else '攤開區'}要照號碼遞增，實際 {nums}")
    if regions[False] and regions[True] and min(regions[False]) < max(regions[True]):
        warn("work", "流水號", "攤開區（這一輪）的流水號要比摺疊區大：新一輪接著最大號往下編，舊的不重排")

    # 3b. 第 7 段每件一行（攤開與摺疊區都檢查）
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

    # 4b. 提案卡（第 6 段）：標題開頭標【新頁】【補寫】【改寫】；補寫、改寫要有 <p class="wiki-had">（那頁已經有什麼、哪個 W 寫的）
    for i, it in enumerate(items("wiki"), 1):
        name = label_of(it, i)
        h = it.find(lambda n: n.tag == "h3")
        title = re.sub(r"^[^\w【]+", "", h.text(lambda n: "k" in n.cls())) if h else ""  # 編號後的點、句點、頓號、空白都去掉
        tag = re.match(r"^【(新頁|新页|補寫|补写|改寫|改写)】", title)
        if not tag:
            warn("wiki", name, f"標題開頭要標【新頁】（新開一頁）、【補寫】（在已有的頁加內容）或【改寫】（改、合併、刪已有的內容）；現在讀到的開頭是「{title[:12] or '（空）'}」")
        elif tag.group(1) not in ("新頁", "新页") and not it.find(lambda n: "wiki-had" in n.cls()):
            warn("wiki", name, f"【{tag.group(1)}】要有 <p class=\"wiki-target wiki-had\">已有：那頁現在寫了什麼（之前哪個 W 寫的）</p>，「寫到」那行只寫這次的變動")

    # 5. 選項框：data-pick 與 data-opts（第 4～6 段每張卡）
    num_re = re.compile(r"^([AW])(\d+)$")
    pick_re = re.compile(r"^([TAW])(\d+)$")
    opt_re = re.compile(r'^[a-z]:[^|"\\]+$')
    pending, all_picks = {}, {}
    for sid, prefix in PICK_PREFIX.items():
        for i, it in enumerate(items(sid), 1):
            name = label_of(it, i)
            pk = it.find(has_attr("data-pick"))
            if not pk:
                warn(sid, name, "沒有選項框（<div class=\"pick\" data-pick=… data-opts=…>）")
                continue
            no = pk.attrs["data-pick"].strip()
            k = it.find(lambda n: "k" in n.cls())
            ktxt = k.text() if k else ""
            if not pick_re.match(no):
                warn(sid, name, f"data-pick「{no}」格式不對（要像 {prefix}12）")
            else:
                if no[0] != prefix:
                    warn(sid, name, f"data-pick {no} 放錯段（這段只放 {prefix} 開頭）")
                if no in all_picks:
                    warn(sid, name, f"data-pick {no} 重複（{SECTION_NAMES[all_picks[no]]}已經有）；複製卡片後要改 data-pick")
                else:
                    all_picks[no] = sid
                if prefix in "AW":
                    pending[no] = sid
            if ktxt != no:
                warn(sid, name, f"data-pick 是「{no}」，卡片編號（第一個 .k）是「{ktxt or '（空）'}」，兩個要一樣")
            opts = pk.attrs.get("data-opts")
            if not opts:
                warn(sid, name, "沒有 data-opts（例如 data-opts=\"a:說明|b:說明\"）")
                continue
            parts = opts.split("|")
            bad = [p for p in parts if not opt_re.match(p)]
            if bad:
                warn(sid, name, f"data-opts 的「{bad[0]}」寫法不對：每項寫成 a:說明，用半形冒號，說明裡不放 | \" \\")
            elif not 2 <= len(parts) <= 3:
                warn(sid, name, f"data-opts 要 2～3 項，實際 {len(parts)} 項")
            elif [p[0] for p in parts] != list("abc"[:len(parts)]):
                warn(sid, name, f"data-opts 的選項要依序 a、b、c，實際 {'、'.join(p[0] for p in parts)}")
            if sid in FIXED_OPTS and opts != FIXED_OPTS[sid]:
                warn(sid, name, f"這一段的 data-opts 固定寫 {FIXED_OPTS[sid]}，實際「{opts}」")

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
            real = len(d.find_all(is_row))
            m = re.search(r"更早的\s*(\d+)\s*件", t)
            if not m:
                warn(sid, "摺疊區", f"摘要「{t or '（空）'}」要寫「更早的 {real} 件」")
            elif int(m.group(1)) != real:
                warn(sid, "摺疊區", f"摘要寫 {m.group(1)} 件，裡面實際 {real} 件")
    # 要留意的「沒修 · N 條」：N＝摺疊清單的項目數
    if "watch" in sections:
        for d in sections["watch"].find_all(lambda n: n.tag == "details"):
            sm = d.find(lambda n: n.tag == "summary")
            m = re.search(r"(\d+)\s*條", sm.text() if sm else "")
            real = len(d.find_all(lambda n: n.tag == "li"))
            if m and int(m.group(1)) != real:
                warn("watch", "摺疊清單", f"摘要寫 {m.group(1)} 條，裡面實際 {real} 條")

    # 6. 修改過程字眼
    body = root.text()
    for w in PROCESS_WORDS:
        for m in re.finditer(re.escape(w), body):
            ctx = body[max(0, m.start() - 10): m.end() + 10]
            warn("全文", f"「{w}」", f"出現修改過程字眼：…{ctx}…（只寫現況）")

    # 有總表的專案：報告頁首要有「← 總表」連到總表頁面（overview skill 第 5 節）
    # 總表頁面還沒發佈（頁面：未發佈）就不檢查，只提示一行：網址還不存在，報告加不了連結
    ov = find_overview()
    page = overview_page(ov) if ov else ""
    if ov and not page:
        print("提示：總表頁面還沒發佈，發佈後在報告頁首補「← 總表」連結。", file=sys.stderr)
    elif page:
        norm = lambda u: u.strip().rstrip("/")
        header = root.find(lambda n: n.tag == "header")
        links = header.find_all(lambda n: n.tag == "a" and "總表" in n.text()) if header else []
        if not links:
            warn("header", "頁首", "專案有總表（" + ov + "），頁首第一行要放 <a class=\"jump\" href=\"" + page + "\">← 總表</a>")
        elif all(norm(l.attrs.get("href", "")) != norm(page) for l in links):
            warn("header", "頁首", "「← 總表」連結和總表頁首的「頁面」網址不同：" + page)
    return warns


def find_overview():
    """總表（.claude/overview.md）在主 checkout：先看 CLAUDE_PROJECT_DIR／目前目錄，再從 git common dir 推回主資料夾。找不到回 None。"""
    import subprocess
    root = os.environ.get("CLAUDE_PROJECT_DIR") or os.getcwd()
    direct = os.path.join(root, ".claude", "overview.md")
    if os.path.isfile(direct):
        return direct
    try:
        r = subprocess.run(["git", "rev-parse", "--git-common-dir"], cwd=root, capture_output=True, text=True, timeout=3)
    except Exception:
        return None
    if r.returncode != 0 or not r.stdout.strip():
        return None
    common = os.path.abspath(os.path.join(root, r.stdout.strip()))
    if os.path.basename(common) != ".git":
        return None
    main = os.path.join(os.path.dirname(common), ".claude", "overview.md")
    return main if os.path.isfile(main) else None


def overview_page(ov):
    """總表頁首「- 頁面：」的網址；未發佈或讀不到回空字串"""
    try:
        for line in open(ov, encoding="utf-8-sig"):
            m = re.match(r"\s*-\s*頁面[：:]\s*(https?://\S+)", line)
            if m:
                return m.group(1)
    except Exception:
        pass
    return ""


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
