# 總表工具：檢查 .claude/overview.md 的格式，並把它轉成給使用者看的總表頁面（單檔 HTML，可直接發 Artifact）。
# 只用標準函式庫。
#
# 用法：
#   python overview.py --check <overview.md>          有問題逐條印出、exit 1；全過印「檢查通過」、exit 0
#   python overview.py --page <overview.md> [-o out]  先檢查（有錯就不產出、exit 1），再輸出 HTML（預設 overview.html，和 overview.md 同目錄）
#
# 總表格式（正本規則在 SKILL.md；這裡只寫檢查依賴的部分）：
#
#   # 總表：<系統名>                 ← 沒有進行中的系統時寫「# 總表：目前沒有進行中的系統」
#   - 狀態：進行中｜結束中｜沒有系統
#   - 開始：YYYY-MM-DD               ← 「沒有系統」時寫「—」
#   - 頁面：<總表頁面網址>｜未發佈
#   - 下一個插件編號：X<n>
#   - 更新：YYYY-MM-DD HH:MM
#   - 現況：<一句>
#   - 下一個決定編號：A<n>            ← 有「## 等你決定」的列時一定要有；加了就一直留著（整區刪掉也不刪）
#
#   ## 等你決定                      ← 可省略；不屬於任何一項的問題（分組、合併哪些、要不要新增或拆工項）
#   | 編號 | 問題 | 選項 |
#   |---|---|---|
#   | A1 | X9、X10 要同時做嗎？ | a：同時做（建議）；b：先 X9 再 X10 |
#
#   ## 工項
#   | 編號 | 工項 | 狀態 | 等你 | 細節 |
#   |---|---|---|---|---|
#   | P1 | … | 進行中 | T1, A2 | [報告](https://…) · 進度檔 .claude/state/x.md |
#   | P2 | …（大工項，拆成子項） | 進行中 | — | [報告](https://…) |
#   | P2-1 | … | 完成 | — | [報告](https://…) |      ← 子項：緊接在母項底下，編號 <母項>-<n>
#   | P2-2 | … | 等你 | A1 | [報告](https://…) |
#
#   ## 插件
#   （同上，編號 X<n>）
#
#   ## 結束檢查
#   - todo.md：未過｜已過 YYYY-MM-DD
#
# 規則：表格空的時候只放表頭（或一行「目前沒有」）；編號 P 在本總表內不重複、X 全專案不重複且小於「下一個插件編號」；
# 狀態只能是 STATUSES；「等你」是「—」或 T／A／W 編號以「, 」分隔；細節裡的連結用 [文字](網址)。
# 子項（P3-1、X5-2）：母項要在同一區、在它上面；同一個母項的子項連在一起、緊接在母項底下；
# 母項要等子項都完成或放棄才能「完成」。頁面上子項縮排顯示在母項底下，做完的子項收進「完成 N 項」。
# 「## 等你決定」（可省略，有的話放在「## 工項」前面）：編號 A<n> 一路往下編、不重用（小於頁首「下一個決定編號」），選項欄至少有「a：」「b：」；
# 跨項目提到時寫「總表-A1」；回答完就刪掉那一列。頁面上放在最上面。

import html
import os
import re
import sys

STATUSES = ["排隊", "進行中", "等你", "卡住", "完成", "放棄"]
HEADER_FIELDS = ["狀態", "開始", "頁面", "下一個插件編號", "更新", "現況"]
OVERVIEW_STATES = ["進行中", "結束中", "沒有系統"]
SECTIONS = ["工項", "插件", "結束檢查"]
ASK = "等你決定"  # 可省略的區段，放在最前面
COLUMNS = ["編號", "", "狀態", "等你", "細節"]  # 第 2 欄名稱依區段：工項／插件
MAX_BYTES = 8 * 1024
WAIT_RE = re.compile(r"^(—|-|[TAW]\d+(\s*,\s*[TAW]\d+)*)$")
LINK_RE = re.compile(r"\[([^\]]+)\]\((https?://[^)\s]+)\)", re.IGNORECASE)


def parse(text):
    """回 (data, errors)。data = {title, fields{}, sections{name: rows[dict]}, close_line}"""
    errors = []
    text = text.lstrip("\ufeff")
    lines = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    data = {"title": None, "fields": {}, "sections": {}, "close": None}
    i = 0
    while i < len(lines) and not lines[i].strip():
        i += 1
    if i >= len(lines) or not lines[i].startswith("# 總表："):
        errors.append("第一行要是「# 總表：<系統名>」（沒有系統寫「# 總表：目前沒有進行中的系統」）")
        return data, errors
    data["title"] = lines[i][len("# 總表："):].strip()
    i += 1
    # 頁首欄位
    while i < len(lines) and not lines[i].startswith("## "):
        m = re.match(r"^- ([^：]+)：(.*)$", lines[i].strip())
        if m:
            data["fields"][m.group(1).strip()] = m.group(2).strip()
        i += 1
    for f in HEADER_FIELDS:
        if f not in data["fields"]:
            errors.append(f"頁首少了「- {f}：…」")
    st = data["fields"].get("狀態")
    if st is not None and st not in OVERVIEW_STATES:
        errors.append(f"頁首「狀態」只能是 {'／'.join(OVERVIEW_STATES)}，現在是「{st}」")
    started = data["fields"].get("開始")
    if started is not None and not re.fullmatch(r"\d{4}-\d{2}-\d{2}|—", started):
        errors.append(f"「開始」寫 YYYY-MM-DD（沒有系統寫「—」），現在是「{started}」")
    updated = data["fields"].get("更新")
    if updated is not None and not re.fullmatch(r"\d{4}-\d{2}-\d{2} \d{2}:\d{2}", updated):
        errors.append(f"「更新」寫 YYYY-MM-DD HH:MM（用指令讀時間），現在是「{updated}」")
    nxt = data["fields"].get("下一個插件編號")
    if nxt is not None and not re.fullmatch(r"X\d+", nxt):
        errors.append(f"「下一個插件編號」要寫成 X<數字>，現在是「{nxt}」")
    # 區段
    current = None
    order = []
    header_seen = {}
    while i < len(lines):
        line = lines[i]
        if line.startswith("## "):
            current = line[3:].strip()
            order.append(current)
            data["sections"].setdefault(current, [])
        elif current == ASK and line.strip().startswith("|"):
            cells = [c.strip() for c in line.strip().strip("|").split("|")]
            if cells and cells[0] == "編號":
                header_seen[current] = True
                if cells != ["編號", "問題", "選項"]:
                    errors.append(f"「## {ASK}」的表頭要是「| 編號 | 問題 | 選項 |」")
            elif cells and re.fullmatch(r"-+", cells[0].replace(":", "")):
                pass
            else:
                if not header_seen.get(current):
                    errors.append(f"「## {ASK}」第 {i + 1} 行：表格前面要先有表頭「| 編號 | 問題 | 選項 |」")
                if len(cells) != 3:
                    errors.append(f"「## {ASK}」第 {i + 1} 行要剛好 3 欄，現在 {len(cells)} 欄")
                else:
                    data["sections"][current].append({"id": cells[0], "q": cells[1], "opts": cells[2], "line": i + 1})
        elif current == ASK and line.strip() and line.strip() != "目前沒有":
            errors.append(f"「## {ASK}」第 {i + 1} 行不是表格列：問題一律寫在表格裡（沒有就刪掉這一區或寫「目前沒有」）")
        elif current in ("工項", "插件") and line.strip().startswith("|"):
            cells = [c.strip() for c in line.strip().strip("|").split("|")]
            if cells and cells[0] == "編號":
                header_seen[current] = True
                expect = COLUMNS[:]
                expect[1] = current
                if cells != expect:
                    errors.append(f"「## {current}」的表頭要是「| {' | '.join(expect)} |」")
            elif cells and re.fullmatch(r"-+", cells[0].replace(":", "")):
                pass
            else:
                if not header_seen.get(current):
                    errors.append(f"「## {current}」第 {i + 1} 行：表格前面要先有表頭「| 編號 | {current} | 狀態 | 等你 | 細節 |」")
                if len(cells) != 5:
                    errors.append(f"「## {current}」第 {i + 1} 行要剛好 5 欄，現在 {len(cells)} 欄")
                else:
                    data["sections"][current].append(
                        {"id": cells[0], "name": cells[1], "status": cells[2], "wait": cells[3], "detail": cells[4], "line": i + 1}
                    )
        elif current in ("工項", "插件") and line.strip() and line.strip() != "目前沒有":
            errors.append(f"「## {current}」第 {i + 1} 行不是表格列：工項／插件一律寫在表格裡（空的時候只放表頭或寫「目前沒有」）")
        elif current == "結束檢查":
            m = re.match(r"^- todo\.md：(.*)$", line.strip())
            if m:
                data["close"] = m.group(1).strip()
        i += 1
    if order not in (SECTIONS, [ASK] + SECTIONS):
        errors.append(
            f"區段要依序是 {'、'.join('## ' + s for s in SECTIONS)}（「## {ASK}」可省略，有的話放最前面），"
            f"現在是 {'、'.join('## ' + s for s in order) or '沒有'}"
        )
    seen_ask = set()
    for r in data["sections"].get(ASK, []):
        where = f"「## {ASK}」第 {r['line']} 行"
        if not re.fullmatch(r"A\d+", r["id"]):
            errors.append(f"{where}：編號要是 A<數字>，現在是「{r['id']}」")
        elif r["id"] in seen_ask:
            errors.append(f"{where}：編號 {r['id']} 重複")
        seen_ask.add(r["id"])
        if not r["q"]:
            errors.append(f"{where}：問題是空的")
        if not (re.search(r"(^|[；;\s])a[：:]", r["opts"]) and re.search(r"(^|[；;\s])b[：:]", r["opts"])):
            errors.append(f"{where}：選項欄至少要有「a：…」「b：…」，用「；」隔開")
    nd = data["fields"].get("下一個決定編號")
    if nd is not None and not re.fullmatch(r"A\d+", nd):
        errors.append(f"「下一個決定編號」要寫成 A<數字>，現在是「{nd}」")
    elif data["sections"].get(ASK):
        if nd is None:
            errors.append(f"有「## {ASK}」的問題時，頁首要有「- 下一個決定編號：A<n>」（一路往下編、不重用，回答完刪掉的編號不再用）")
        else:
            for r in data["sections"][ASK]:
                if re.fullmatch(r"A\d+", r["id"]) and int(r["id"][1:]) >= int(nd[1:]):
                    errors.append(f"「## {ASK}」{r['id']} 不小於「下一個決定編號」{nd}：新增一件後要把它加一")
    if data["close"] is None:
        errors.append("「## 結束檢查」要有一行「- todo.md：未過」或「- todo.md：已過 YYYY-MM-DD」")
    elif not re.fullmatch(r"未過|已過 \d{4}-\d{2}-\d{2}", data["close"]):
        errors.append(f"「todo.md：」後面只能是「未過」或「已過 YYYY-MM-DD」，現在是「{data['close']}」")
    # 列
    for sec, prefix in (("工項", "P"), ("插件", "X")):
        seen = set()
        rows = data["sections"].get(sec, [])
        prev_parent = None  # 上一列所屬的母項編號（母項本身或它的子項）
        for r in rows:
            where = f"「## {sec}」第 {r['line']} 行"
            m = re.fullmatch(prefix + r"(\d+)(?:-(\d+))?", r["id"])
            if not m:
                errors.append(f"{where}：編號要是 {prefix}<數字>（子項 {prefix}<數字>-<數字>），現在是「{r['id']}」")
                prev_parent = None
            else:
                if r["id"] in seen:
                    errors.append(f"{where}：編號 {r['id']} 重複")
                parent = prefix + m.group(1)
                if m.group(2):
                    if parent not in seen:
                        errors.append(f"{where}：子項 {r['id']} 的母項 {parent} 要在它上面")
                    elif prev_parent != parent:
                        errors.append(f"{where}：子項 {r['id']} 要緊接在母項 {parent} 和它的其他子項底下")
                prev_parent = parent
            seen.add(r["id"])
            if r["status"] not in STATUSES:
                errors.append(f"{where}：狀態只能是 {'／'.join(STATUSES)}，現在是「{r['status']}」")
            if not WAIT_RE.match(r["wait"]):
                errors.append(f"{where}：「等你」寫「—」或 T／A／W 編號以「, 」分隔，現在是「{r['wait']}」")
            if r["status"] in ("完成", "放棄") and r["wait"] not in ("—", "-"):
                errors.append(f"{where}：已經「{r['status']}」，「等你」欄要清成「—」")
            if r["status"] == "等你" and r["wait"] in ("—", "-"):
                errors.append(f"{where}：狀態是「等你」，「等你」欄要寫是哪幾個編號")
            if not r["name"]:
                errors.append(f"{where}：名稱是空的")
        for r in rows:
            kids = [c for c in rows if c["id"].startswith(r["id"] + "-")]
            open_kids = [c["id"] for c in kids if c["status"] not in ("完成", "放棄")]
            if r["status"] == "完成" and open_kids:
                errors.append(f"「## {sec}」第 {r['line']} 行：{r['id']} 還有子項 {'、'.join(open_kids)} 沒完成或放棄，不能標「完成」")
    if nxt and re.fullmatch(r"X\d+", nxt):
        limit = int(nxt[1:])
        for r in data["sections"].get("插件", []):
            if re.fullmatch(r"X\d+", r["id"]) and int(r["id"][1:]) >= limit:
                errors.append(f"插件 {r['id']} 不小於「下一個插件編號」{nxt}：新開插件後要把它加一")
    if st == "沒有系統" and data["sections"].get("工項"):
        errors.append("頁首「狀態」是「沒有系統」，「## 工項」應該是空的")
    if st == "結束中":
        open_p = [r["id"] for r in data["sections"].get("工項", []) if r["status"] not in ("完成", "放棄")]
        if open_p:
            errors.append(f"頁首「狀態」是「結束中」，但工項 {'、'.join(open_p)} 還沒完成或放棄")
    size = len(text.encode("utf-8"))
    if size > MAX_BYTES:
        errors.append(f"總表 {size} bytes，超過 {MAX_BYTES}：完成的插件只留最近 10 件、細節移到進度檔或報告")
    return data, errors


def _cell(text):
    """細節欄：[文字](網址) 變成連結，其餘照原樣 escape"""
    out, last = [], 0
    for m in LINK_RE.finditer(text):
        out.append(html.escape(text[last:m.start()]))
        out.append(f'<a href="{html.escape(m.group(2))}">{html.escape(m.group(1))}</a>')
        last = m.end()
    out.append(html.escape(text[last:]))
    return "".join(out)


STATE_CLASS = {"排隊": "hold", "進行中": "doing", "等你": "wait", "卡住": "stuck", "完成": "ok", "放棄": "hold"}


def _kid(r):
    """子項的母項編號（P3-1 → P3）；不是子項回 None"""
    m = re.fullmatch(r"([PX]\d+)-\d+", r["id"])
    return m.group(1) if m else None


def _rows(rows, empty):
    if not rows:
        return f'<p class="empty">{empty}</p>'
    out = ['<ul class="rows">']
    for r in rows:
        if _kid(r):
            continue  # 子項畫在母項底下
        kids = [c for c in rows if _kid(c) == r["id"]]
        out.append(_row(r, _kids(kids)))
    out.append("</ul>")
    return "".join(out)


def _kids(kids):
    """母項底下的子項：還沒做完的攤開，完成／放棄的收進「完成 N 項」"""
    if not kids:
        return ""
    live = [c for c in kids if c["status"] not in ("完成", "放棄")]
    done = [c for c in kids if c["status"] in ("完成", "放棄")]
    out = []
    if live:
        out.append('<ul class="rows sub">' + "".join(_row(c) for c in live) + "</ul>")
    if done:
        out.append(
            f'<details class="subdone"><summary>完成 {len(done)} 項</summary><ul class="rows sub">'
            + "".join(_row(c) for c in done)
            + "</ul></details>"
        )
    return "".join(out)


def _row(r, extra=""):
    """一列（母項或子項）；extra 是畫在它底下的子項"""
    wait = ""
    if r["wait"] not in ("—", "-"):
        chips = "".join(f'<span class="chip">{html.escape(r["id"])}-{html.escape(w.strip())}</span>' for w in r["wait"].split(","))
        wait = f'<p class="wait">等你：{chips}</p>'
    detail = "" if r["detail"] in ("", "—", "-") else f'<p class="detail">{_cell(r["detail"])}</p>'
    # 有報告的項目：標題本身就是連到報告的連結（細節欄第一個文字是「報告」的連結）
    report = next((m.group(2) for m in LINK_RE.finditer(r["detail"]) if m.group(1).strip() == "報告"), "")
    name = html.escape(r["name"])
    title = f'<a class="title" href="{html.escape(report)}">{name}</a>' if report else name
    return (
        f'<li id="{html.escape(r["id"].lower())}"><span class="k">{html.escape(r["id"])}</span><div>'
        f'<p class="head"><b>{title}</b><span class="st {STATE_CLASS.get(r["status"], "hold")}">{html.escape(r["status"])}</span></p>'
        f"{wait}{detail}{extra}</div></li>"
    )


def _asks(asks):
    """頁面最上面的「等你決定」：不屬於任何一項的問題；沒有就不畫"""
    if not asks:
        return ""
    out = ['<section id="ask"><h2>等你決定</h2><div class="card ask"><ul class="rows">']
    for r in asks:
        opts = "".join(f"<li>{_cell(o.strip())}</li>" for o in re.split(r"[；;]", r["opts"]) if o.strip())
        out.append(
            f'<li id="ask-{html.escape(r["id"].lower())}"><span class="k">{html.escape(r["id"])}</span><div>'
            f'<p class="head"><b>{_cell(r["q"])}</b><span class="chip">總表-{html.escape(r["id"])}</span></p>'
            f'<ul class="opts">{opts}</ul></div></li>'
        )
    out.append('</ul><p class="hint">在對話回「總表-A1 a」這樣的編號加選項就行。</p></div></section>')
    return "".join(out)


CSS = """
:root{--ground:#F2F4F6;--surface:#FFF;--surface-2:#E9EDF1;--ink:#1B2430;--ink-2:#4E5A68;--muted:#7B8896;--line:#D6DCE3;
--accent:#3E5C9A;--accent-ink:#2D4578;--decide:#B8790F;--decide-bg:#FBF3E2;--ok:#2E7D5B;--ok-bg:#E6F3EC;--hold:#6F7C89;--first:#B8322E;--first-bg:#FBE9E8}
@media (prefers-color-scheme:dark){:root{--ground:#12171E;--surface:#1A212B;--surface-2:#232C38;--ink:#E6EAF0;--ink-2:#B4BDC8;--muted:#8894A2;--line:#2E3843;
--accent:#8FA8E0;--accent-ink:#B4C6F0;--decide:#E0A63A;--decide-bg:#2E2614;--ok:#5CC08F;--ok-bg:#15291F;--hold:#98A4B1;--first:#F07A76;--first-bg:#331A19;color-scheme:dark}}
*{box-sizing:border-box}body{margin:0;background:var(--ground);color:var(--ink);font-family:"Noto Sans TC","PingFang TC","Microsoft JhengHei",system-ui,sans-serif;font-size:15px;line-height:1.7}
main{max-width:760px;margin:0 auto;padding:28px max(16px,env(safe-area-inset-left,0px)) 64px}
h1{font-size:26px;line-height:1.3;margin:0}h2{font-size:18px;margin:0 0 8px}p{margin:0}
.eyebrow{font-size:12px;letter-spacing:.12em;color:var(--muted)}
header{display:flex;flex-direction:column;gap:8px;padding-bottom:8px}header .now{color:var(--ink-2)}
section{margin-top:28px}.card{background:var(--surface);border:1px solid var(--line);border-radius:10px;padding:4px 16px}
.rows{list-style:none;margin:0;padding:0}.rows>li{display:grid;grid-template-columns:44px 1fr;gap:10px;padding:10px 0;border-bottom:1px solid var(--line)}
.rows>li:last-child{border-bottom:0}.rows>li>div{min-width:0}
.k{font-family:"JetBrains Mono",Consolas,monospace;font-weight:600;color:var(--accent-ink)}
.head{display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 8px}
.st{font-weight:700;font-size:12px;padding:2px 8px;border-radius:999px;white-space:nowrap}
.st.doing{background:var(--decide-bg);color:var(--decide)}.st.ok{background:var(--ok-bg);color:var(--ok)}
.st.hold{background:var(--surface-2);color:var(--hold)}.st.wait,.st.stuck{background:var(--first-bg);color:var(--first)}
.wait{font-size:13px;color:var(--ink-2);margin-top:2px}.chip{display:inline-block;margin-left:4px;padding:0 7px;border-radius:999px;font-size:12px;font-weight:700;background:var(--decide-bg);color:var(--decide)}
.detail{font-size:13.5px;color:var(--ink-2);margin-top:2px;overflow-wrap:anywhere}a{color:var(--accent-ink)}
a.title{color:var(--ink);text-decoration:underline;text-decoration-color:var(--accent);text-underline-offset:3px}a.title:hover{color:var(--accent-ink)}
.rows.sub{margin-top:6px;padding-left:10px;border-left:2px solid var(--line)}.rows.sub>li{grid-template-columns:52px 1fr;padding:6px 0;font-size:14px}
.subdone{margin-top:4px;font-size:13px;color:var(--ink-2)}.subdone>summary{cursor:pointer;color:var(--accent-ink)}
.card.ask{border-color:var(--decide);box-shadow:inset 3px 0 0 var(--decide)}.opts{margin:4px 0 0;padding-left:18px;font-size:14px;color:var(--ink-2)}
.hint{font-size:12.5px;color:var(--muted);padding:6px 0 8px}
.empty{color:var(--ink-2);padding:10px 0;font-size:14px}footer{margin-top:36px;font-size:12.5px;color:var(--muted)}
@media (max-width:560px){h1{font-size:22px}.rows>li{grid-template-columns:38px 1fr}.rows.sub>li{grid-template-columns:46px 1fr}}
"""


def render(data):
    f = data["fields"]
    title = data["title"] or "總表"
    asks = data["sections"].get(ASK, [])
    waiting = len(asks) + sum(
        1 for sec in ("工項", "插件") for r in data["sections"].get(sec, []) if r["wait"] not in ("—", "-")
    )
    alert = f"；{waiting} 件在等你" if waiting else ""
    parts = [
        "<!DOCTYPE html>",
        '<html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
        f"<title>{html.escape('總表：' + title)}</title>",
        f'<meta name="claude:search" content="{html.escape("專案總表：" + title + "。列出這個系統的工項與臨時插件、各自的狀態、等用戶回覆的編號，以及各項報告的連結。")}">',
        f"<style>{CSS}</style></head><body><main>",
        "<header>",
        f'<p class="eyebrow">總表 · {html.escape(f.get("狀態", ""))} · 更新於 {html.escape(f.get("更新", ""))}</p>',
        f"<h1>{html.escape(title)}</h1>",
        f'<p class="now">{html.escape(f.get("現況", ""))}{html.escape(alert)}</p>',
        "</header>",
        _asks(asks),
        '<section id="items"><h2>工項</h2><div class="card">',
        _rows(data["sections"].get("工項", []), "目前沒有進行中的系統" if f.get("狀態") == "沒有系統" else "目前沒有"),
        "</div></section>",
        '<section id="extras"><h2>插件</h2><div class="card">',
        _rows(data["sections"].get("插件", []), "目前沒有"),
        "</div></section>",
        f'<section id="close"><h2>結束檢查</h2><div class="card"><p class="empty">todo.md：{html.escape(data["close"] or "")}</p></div></section>',
        f'<footer>開始：{html.escape(f.get("開始", ""))}。正本是專案裡的 .claude/overview.md；這頁由 overview.py 轉出，不要直接改這頁。</footer>',
        "</main></body></html>",
    ]
    return "\n".join(parts)


def main(argv):
    try:
        sys.stdout.reconfigure(encoding="utf-8")  # Windows 主控台不是 UTF-8 時，印中文不會崩
    except Exception:
        pass
    if len(argv) >= 2 and argv[0] == "--check":
        with open(argv[1], encoding="utf-8-sig") as fh:
            text = fh.read()
        _, errors = parse(text)
        if errors:
            for e in errors:
                print(e)
            return 1
        print("檢查通過")
        return 0
    if len(argv) >= 2 and argv[0] == "--page":
        src = argv[1]
        out = argv[3] if len(argv) >= 4 and argv[2] == "-o" else os.path.join(os.path.dirname(os.path.abspath(src)), "overview.html")
        with open(src, encoding="utf-8-sig") as fh:
            text = fh.read()
        data, errors = parse(text)
        if errors:
            for e in errors:
                print(e)
            print("格式有問題，沒有產出頁面")
            return 1
        with open(out, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(render(data))
        print(out)
        return 0
    print("用法：python overview.py --check <overview.md> | --page <overview.md> [-o out.html]")
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
