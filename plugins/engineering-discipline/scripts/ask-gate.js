/**
 * ask-gate.js — Stop hook：这一段最后在对话里列了 a／b 选项要用户选，却没有写进报告或总表，就挡下一次
 *
 * 只在专案有总表（.claude/overview.md，worktree 里开的对话找主资料夹那一份）时作用：有总表的专案，
 * 要用户决定的事一律要有地方留下来——属于某一项的写进那一项的报告（A／T），不属于任何一项的
 * （分组、合并哪些、要不要新增或拆工项）写进总表的「## 等你决定」。只在对话里问，讯息一多就被洗掉。
 *
 *   「这一段」＝最近一笔不是工具结果的输入之后：用户的讯息、背景工作的结束通知（task-notification）、
 *   别的对话转来的讯息都算新的一段（调度对话一则用户讯息后面常接好几次通知，前面写过总表不代表后面的问题有写）。
 *   「列了选项」＝这一段最后一次工具呼叫之后的文字里（``` 程式码区块不算），有：
 *     - 两行以 a、b（或 A、B）开头的选项：「a：」「a.」「a、」「(a)」「- **a**：」「1. a：」「選項 a：」这类，A1 这种编号不算；或
 *     - 同一行的「a：…；b：…」（总表「等你决定」那一栏的写法）。
 *   「写进去了」＝这一段主对话有：会写入的 artifact 工具（名称含 publish／edit／update／db_write／db_str_replace／upload／
 *   create／copy，或 Claude Code 的 Artifact 工具、动作不是读类的）、Edit／Write／MultiEdit 改到总表、Bash 跑了
 *   overview.py --page，或用 SendMessage 传讯息（调度对话请那一项的背景对话把问题写进它的报告）。
 *   只读报告（read_artifact 之类）、只跑 overview.py --check、build.py 不算（发布报告靠 artifact 工具）。
 *   压缩摘要不算新的一段。提到总表上真的已经写好的编号的那一句（「总表-A1」在「等你决定」，「P5-A1」「X9 报告上有 A2」
 *   「P5 在等你：A1」在那一行的「等你」；只写「A2」时要总表上刚好只有一行有它），加上后面最多两行说明（空行不算）
 *   和接着的选项，是在解释或转述已经写好的那一件，不算；那几行出现「另外／新问题」或别的工项编号就结束。
 *   其余的文字里还有选项（同一段又问了新问题）照样挡。程式码（区块、行内、缩排但不是清单项目或带中文的选项）不算选项。
 *   选项写法：「a：」「A.」「(a)」「- **a**：」「1. a：」「選項／方案／Option A：」「A（建議）：」、表格列「| A | … |」、同一行「a：…；b：…」。
 *
 * 挡下（decision:block）时说明该写去哪里；之前几段已经写进去、这里只是再列一次，或那些选项不是要用户决定的，照原本的话结束即可。
 * stop_hook_active 时放行（同一次结束只挡一次）。设定 askGate: false 关掉。任何例外一律放行（不输出、exit 0）。
 */

"use strict";

const fs = require("fs");
const lib = require("./lib");
const H = require("./handoff-lib");

// 一行开头的选项：可有清单符号、「1.」、「選項／方案／Option」前缀、粗体、括号、字母后的短注（「A（建議）」）；
// a／b 后面要接分隔符号（A1 这种编号不算）；或表格列「| a | … |」
const OPT_RE =
  /^\s*(?:[-*•>]\s*)?(?:\d+[.)、．]\s*)?(?:\*\*|__)?(?:選項|选项|方案|[Oo]ption)?\s*(?:\*\*|__)?[(（]?([abAB])(?:[（(][^）)\n]{0,8}[）)])?(?:\*\*|__)?\s*(?:[.:)](?![0-9A-Za-z/])|[．、：）]|\*\*\s*[.．、:：])|^\s*\|\s*(?:\*\*|__)?([abAB])(?:\*\*|__)?\s*\|/;
// 同一行：a：…；b：…
const INLINE_RE = /(?:^|[^A-Za-z0-9_\s]|(?:^|[^A-Za-z0-9_])\s)[aA]\s*(?:：|:(?![0-9A-Za-z/])).+?[；;，,\s]\s*[bB]\s*(?:：|:(?![0-9A-Za-z/]))/;

function stripCode(text) {
  return String(text || "")
    .replace(/(```|~~~)[\s\S]*?(\1|$)/g, "") // 程式码区块
    .replace(/`[^`\n]*`/g, "") // 行内 code
    .replace(/^(?: {4}|\t).*$/gm, (line) => (/^\s*(?:[-*•+]|\d+[.)])\s/.test(line) || (OPT_RE.test(line) && /[\u3400-\u9fff]/.test(line)) ? line : "")); // 缩排的程式码（缩排的清单项目、带中文的选项不算）
}

/** 文字里有没有要用户选的 a、b 选项 */
function hasOptions(text) {
  const seen = new Set();
  for (const line of stripCode(text).split(/\r?\n/)) {
    if (INLINE_RE.test(line)) return true;
    const m = OPT_RE.exec(line);
    if (m) seen.add((m[1] || m[2]).toLowerCase());
  }
  return seen.has("a") && seen.has("b");
}

const WRITE_TOOL = /publish|edit|update|db_write|db_str_replace|upload|create|copy/i;
const READ_ACTION = /^(read|list|get|query|describe|guide|watch|unwatch|search|types?|status|info|comments?)$/i;

/** 这次工具呼叫算不算把问题写进报告或总表 */
function records(name, i) {
  name = String(name || "");
  if (name === "SendMessage") return true;
  if (/artifact/i.test(name)) {
    if (WRITE_TOOL.test(name.replace(/artifacts?/gi, ""))) return true;
    if (/^artifact$/i.test(name)) {
      for (const k of ["action", "operation", "command", "mode", "op"]) {
        if (typeof i[k] === "string" && READ_ACTION.test(i[k].trim())) return false;
      }
      return true; // Claude Code 的 Artifact：没写动作就是发布
    }
    return false;
  }
  if (/^(Edit|Write|MultiEdit)$/.test(name)) return H.isOverviewPath(String(i.file_path || ""));
  if (name === "Bash") {
    const cmd = String(i.command || "");
    return /\boverview\.py\b[^\n]*--page/.test(cmd); // build.py 只是组报告或检查，发布报告靠 artifact 工具（上面算过）
  }
  return false;
}

/** 这一段（最近一笔不是工具结果的输入之后）主对话的内容 */
function readSegment(transcriptPath) {
  const sizes = [1 << 20, 8 << 20, 64 << 20];
  for (const cap of sizes) {
    let text, complete;
    try {
      ({ text, complete } = lib.readTail(transcriptPath, cap));
    } catch (_) {
      return null;
    }
    const lines = text.split("\n");
    const assistant = [];
    for (let k = lines.length - 1; k >= 0; k--) {
      const line = lines[k];
      if (!line || line.startsWith('{"type":"api-request-blob"')) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch (_) {
        continue;
      }
      if (!rec || rec.isSidechain === true) continue;
      if (rec.type === "assistant") {
        const c = rec.message && rec.message.content;
        if (Array.isArray(c)) assistant.push(c);
      } else if (rec.type === "user") {
        const c = rec.message && rec.message.content;
        const onlyResults = Array.isArray(c) && c.length > 0 && c.every((b) => b && b.type === "tool_result");
        if (onlyResults || rec.isMeta === true || rec.isCompactSummary === true) continue; // 压缩摘要不是新的一段
        return assistant.reverse();
      }
    }
    if (complete) break; // 整个档都读完了
  }
  return null;
}

/** 这一段最后的文字（最后一次工具呼叫之后），以及这一段有没有写进报告／总表 */
function segmentInfo(assistant) {
  let tail = [];
  let recorded = false;
  for (const content of assistant) {
    for (const b of content) {
      if (!b) continue;
      if (b.type === "tool_use") {
        tail = [];
        if (records(b.name, b.input && typeof b.input === "object" ? b.input : {})) recorded = true;
      } else if (b.type === "text" && typeof b.text === "string") tail.push(b.text);
    }
  }
  return { last: tail.join("\n"), recorded };
}

/** 总表上已经写好的编号：总表-A1（「等你决定」）、各行「等你」栏里的 T／A／W */
function recordedIds(overviewText) {
  const ov = String(overviewText || "");
  const ask = new Set();
  const waits = {};
  let section = "";
  for (const line of ov.split(/\r?\n/)) {
    if (line.startsWith("## ")) section = line.slice(3).trim();
    const cells = line.trim().startsWith("|") ? line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim()) : null;
    if (!cells) continue;
    if (section === "等你決定" && /^A\d+$/.test(cells[0])) ask.add(cells[0]);
    if ((section === "工項" || section === "插件") && /^[PX]\d+(?:-\d+)?$/.test(cells[0]) && cells.length >= 4)
      waits[cells[0]] = new Set(cells[3].split(/\s*[,，、]\s*/).filter((w) => /^[TAW]\d+$/.test(w)));
  }
  return { ask, waits };
}

/** 这一小段文字有没有提到总表上真的已经写好的编号 */
/** 这一小段文字提到的、总表上真的已经写好的编号；回 { item, rest }（rest＝拿掉这些编号后的文字），没有回 null */
function mentionsId(unit, ids) {
  const has = (item, w) => ids.waits[item] && ids.waits[item].has(w);
  let item = "";
  let rest = unit;
  const hit = (m, it) => {
    item = item || it;
    rest = rest.replace(m[0], " ");
  };
  for (const m of unit.matchAll(/總表-(A\d+)/g)) if (ids.ask.has(m[1])) hit(m, "總表");
  for (const m of unit.matchAll(/\b([PX]\d+(?:-\d+)?)-([TAW]\d+)\b/g)) if (has(m[1], m[2])) hit(m, m[1]);
  for (const m of unit.matchAll(/\b([PX]\d+(?:-\d+)?)\s*報告上(?:有|的)?(?:新的)?\s*([TAW]\d+)\b/g)) if (has(m[1], m[2])) hit(m, m[1]);
  for (const m of unit.matchAll(/\b([PX]\d+(?:-\d+)?)\s*在等你\s*[：:]\s*([TAW]\d+(?:\s*[、,，]\s*[TAW]\d+)*)/g)) {
    if (m[2].split(/\s*[、,，]\s*/).some((w) => has(m[1], w))) hit(m, m[1]);
  }
  if (!item) {
    // 工项对话只说「报告上有 A2」「A2 是…」：总表上刚好只有一行的「等你」有这个编号，才算
    for (const m of unit.matchAll(/(?<![\w-])([TAW]\d+)(?![\w-])/g)) {
      const rows = Object.keys(ids.waits).filter((k) => ids.waits[k].has(m[1]));
      if (rows.length === 1) hit(m, rows[0]);
    }
  }
  return item ? { item, rest } : null;
}

const NEW_Q = /另外|新問題|新问题|也要你|還有一個|还有一个|再問|再问/;

/** 文字里有没有提到别的工项／插件（不是 owner 那一项） */
function otherItem(text, owner) {
  if (owner === "總表") return false; // 总表的决定本来就会提到好几项（分组、合并哪些）
  for (const m of String(text).matchAll(/\b([PX]\d+(?:-\d+)?)\b/g)) if (m[1] !== owner) return true;
  return false;
}

/**
 * 拿掉「讲已经写好的那一件」的部分：提到真编号的那一句，以及紧接在它后面的选项行（到空行或别的句子为止）。
 * 剩下的才拿来判断有没有新的问题——提到一个真编号、同一段又问新问题的，照样挡。
 */
function withoutRecorded(text, overviewText) {
  const ids = recordedIds(overviewText);
  const kept = [];
  let state = ""; // ""：没有；"pre"：提到编号、选项还没开始；"opts"：在那一件的选项里
  let owner = "";
  let budget = 0;
  for (const line of stripCode(text).split(/\r?\n/)) {
    if (!line.trim()) continue; // 空行不改变状态（「编号 → 空行 → 选项清单」是常见写法）
    let spent = false; // 说明行一行只扣一次（一行里好几句也算一行）
    for (const unit of line.split(/(?<=[。？?！!])/)) {
      const id = mentionsId(unit, ids);
      if (id && !NEW_Q.test(id.rest) && !otherItem(id.rest, id.item)) {
        state = "pre";
        owner = id.item;
        budget = 2;
      } else if (state && OPT_RE.test(unit)) {
        state = "opts"; // 那一件的选项（只认行首的选项，同一句里夹着的「a：…；b：…」不算）
      } else if (state === "pre" && (budget > 0 || spent) && !NEW_Q.test(unit) && !otherItem(unit, owner)) {
        if (!spent) budget--; // 编号和选项之间的一两行说明（例如那一件的问题本身）
        spent = true;
      } else {
        state = "";
        kept.push(unit);
      }
    }
  }
  return kept.join("\n");
}

const REASON =
  `${lib.TAG} 這一段最後在對話裡列了 a／b 選項要用戶選，但這一段沒有寫進報告或總表；只在對話裡問，訊息一多就被洗掉。` +
  "屬於某一項的：寫進那一項的報告（A／T），同步總表那一行的「等你」；調度對話發現的、屬於某一項的：傳給那一項的背景對話，請它寫進它的報告。" +
  "不屬於任何一項的（怎麼分組、要合併哪些、要不要新增或拆工項）：寫進總表的「## 等你決定」（overview skill 第 1 節），重發總表頁面。" +
  "寫好後對話裡只說編號（例如「X9 報告上有 A2」「總表-A1」）。" +
  "已經在前面寫進報告或總表、這裡只是再列一次，或這些選項不是要用戶做決定（例如只是舉例說明），照原本的話結束即可，不要重寫一件。";

function onStop(data) {
  if (data.stop_hook_active) return null;
  if (!lib.findOverview()) return null;
  const seg = readSegment(data.transcript_path);
  if (!seg) return null;
  const info = segmentInfo(seg);
  if (info.recorded || !hasOptions(info.last)) return null;
  let ovText = "";
  try {
    ovText = fs.readFileSync(lib.findOverview(), "utf8");
  } catch (_) {}
  if (!hasOptions(withoutRecorded(info.last, ovText))) return null; // 讲的是已经写好的那一件（解释选项、转述「P5 在等你：A1」）
  return { decision: "block", reason: REASON };
}

async function main() {
  const data = await lib.readStdinJson();
  if (!data || data.agent_id || data.hook_event_name !== "Stop") return;
  if (!data.transcript_path || !fs.existsSync(data.transcript_path)) return;
  const cfg = lib.loadConfig(lib.projectRoot());
  if (cfg.askGate === false) return;
  const out = onStop(data);
  if (out) await lib.emit(JSON.stringify(out));
}

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch(() => process.exit(0));
}

module.exports = { hasOptions, records, readSegment, segmentInfo, withoutRecorded, onStop };
