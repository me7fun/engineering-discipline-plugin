/**
 * overview-sync.js — Stop hook：这一轮动了工项（改了进度档或 commit），总表却没动，就提醒一次同步总表
 *
 * 只在专案有总表（.claude/overview.md，worktree 里开的对话找主资料夹那一份）时作用。
 *
 *   「动了工项」＝本轮（最后一则用户输入之后）主对话有：写进度档（.claude/state/ 第一层的 .md，todo／away／ledger-stats 除外），
 *   或下了 git commit 指令（不看成败；派给子代理做的 commit 看不到）。只有 commit 时，要这个对话之前写过进度档（context-watch.js
 *   记下的路径）才算，不知道是哪一项就不挡（调度对话、跟工项无关的对话）。
 *   「总表没动」＝本轮主对话的工具呼叫没有写到总表（Edit／Write／MultiEdit 总表档，或 Bash 指令提到 overview.md）。
 *   不看总表档的修改时间：好几个对话会同时改总表，别的对话改过不代表这一行更新了。
 *   哪一行：用进度档的档名（前后要是边界，ui.md 不会配到 guild-ui.md；Windows 不分大小写）找总表里细节栏提到它的那一行。
 *   找不到那一行：只有 commit 时不挡；进度档每个档只提醒一次（可能是调度、跟总表无关的对话，提示里说不属于任何一项就不用改）。
 *   限制：自动交接关掉（autoHandoff.enabled=false）时没有记下进度档，只有 commit 的轮次不会挡；派给子代理做的 commit 看不到。
 *
 * 挡下一次（decision:block），请 Claude 看那一行的状态、等你、细节有没有变：有变就照 overview skill 第 5 节改那一行、
 * 重发总表页面；没变就不改。两种都不另外向用户回报，照原本要说的话结束这一轮。
 * 同一个对话 30 分钟内最多提醒一次（节流纪录放在自己的档，不跟 context-watch.js 的状态档共用，免得同时写互相盖掉）；
 * stop_hook_active 时放行。设定 overviewSync: false 关掉。任何例外一律放行（不输出、exit 0）。
 */

"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const lib = require("./lib");
const H = require("./handoff-lib");

const THROTTLE_MS = 30 * 60 * 1000;
const GIT_COMMIT_RE = /\bgit\s+(?:-[Cc]\s+(?:"[^"]*"|'[^']*'|\S+)\s+|--(?:git-dir|work-tree|namespace)\s+(?:"[^"]*"|'[^']*'|\S+)\s+|--?[\w-]+(?:=\S+)?\s+)*commit(?![\w-])/;

/** 本轮主对话写过的进度档、有没有下 commit、有没有写到总表 */
function turnWork(turn) {
  const files = [];
  let commit = false;
  let overview = false;
  for (const content of turn.assistant) {
    for (const b of content) {
      if (!b || b.type !== "tool_use") continue;
      const i = b.input && typeof b.input === "object" ? b.input : {};
      if (/^(Edit|Write|MultiEdit)$/.test(b.name)) {
        if (H.isHandoffPath(i.file_path) && !files.includes(String(i.file_path))) files.push(String(i.file_path));
        if (H.isOverviewPath(i.file_path)) overview = true;
      } else if (b.name === "Bash") {
        const cmd = String(i.command || "");
        if (GIT_COMMIT_RE.test(cmd)) commit = true;
        if (/overview\.md/.test(cmd)) overview = true;
      }
    }
  }
  return { files, commit, overview };
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 总表里细节栏提到这个档名的那一行的编号（P1／X3／子项 P3-1）；档名前后要是边界；找不到回 "" */
function rowFor(overviewText, file) {
  const base = path.basename(String(file || "").replace(/\\/g, "/"));
  if (!base) return "";
  const re = new RegExp("(^|[\\s/\\\\`(（：:、，,\\[])" + escapeRe(base) + "(?![\\w.-])", process.platform === "win32" ? "i" : "");
  for (const line of String(overviewText).split(/\r?\n/)) {
    const m = /^\s*\|\s*([PX]\d+(?:-\d+)?)\s*\|/.exec(line);
    if (m && re.test(line)) return m[1];
  }
  return "";
}

// 节流纪录：每个对话一个小档，不跟 context-watch.js 的状态档共用
function throttleFile(sid) {
  const id = String(sid || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 80);
  return id ? path.join(os.homedir(), ".claude", "engineering-discipline", "overview-sync", id + ".json") : "";
}

/** { at: 上次提醒时间, unmatched: [已经提醒过、总表里找不到的进度档档名] } */
function loadThrottle(sid) {
  try {
    const v = JSON.parse(fs.readFileSync(throttleFile(sid), "utf8"));
    return { at: Number.isFinite(v.at) ? v.at : 0, unmatched: Array.isArray(v.unmatched) ? v.unmatched : [] };
  } catch (_) {
    return { at: 0, unmatched: [] };
  }
}

function saveThrottle(sid, t) {
  const f = throttleFile(sid);
  if (!f) return;
  const now = t.at;
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(t));
  try {
    for (const name of fs.readdirSync(path.dirname(f))) {
      const p = path.join(path.dirname(f), name);
      if (now - fs.statSync(p).mtimeMs > 7 * 24 * 3600 * 1000) fs.unlinkSync(p);
    }
  } catch (_) {}
}

function reasonText(files, row, commitOnly, overview) {
  const file = files[files.length - 1];
  const what = commitOnly ? "這一輪 commit 了" : `這一輪改了進度檔 ${files.map((f) => path.basename(f)).join("、")}`;
  const which = row
    ? `總表 ${row} 那一行`
    : "總表裡這一項的那一行（總表還沒有任何一行提到 " + path.basename(file) + "：它屬於某一項，就把路徑寫進那一行的細節欄；" +
      "不屬於總表任何一項（例如調度、跟總表無關的工作）就不用改，這個檔之後不會再提醒）";
  return (
    `${lib.TAG} ${what}，但這一輪沒有改總表（${overview}）。看${which}的狀態、等你、細節有沒有變：` +
    "有變就照 /engineering-discipline:overview 第 5 節改那一行（先重讀、只精準替換那一行、更新「更新」時間），跑 overview.py --page 重發總表頁面；沒變就不用改。" +
    "兩種都不用另外向用戶回報這件事；更新完再處理其他收工要求（如果有），然後照原本要說的話結束這一輪。"
  );
}

function onStop(data, root, cfg, now) {
  if (data.stop_hook_active) return null;
  const overview = lib.findOverview();
  if (!overview) return null;
  const turn = lib.readTurn(data.transcript_path);
  if (!turn.found) return null;
  const work = turnWork(turn);
  if (work.overview) return null; // 本轮已经改过总表
  let files = work.files;
  if (!files.length) {
    if (!work.commit) return null;
    const st = H.loadState(root, data.session_id); // 只读，不写回
    if (!st.path || !fs.existsSync(st.path)) return null; // 只有 commit、不知道是哪一项：不挡
    files = [st.path];
  }
  const th = loadThrottle(data.session_id);
  if (th.at && now - th.at < THROTTLE_MS) return null;
  let text = "";
  try {
    text = fs.readFileSync(overview, "utf8");
  } catch (_) {
    return null;
  }
  let row = "";
  for (let i = files.length - 1; i >= 0 && !row; i--) row = rowFor(text, files[i]);
  if (!row) {
    // 总表里找不到：只有 commit 时多半跟总表无关，不挡；进度档每个档只提醒一次（调度、跟总表无关的对话不会一直被挡）
    if (!work.files.length) return null;
    const names = files.map((f) => path.basename(f).toLowerCase());
    if (names.every((n) => th.unmatched.includes(n))) return null;
    th.unmatched = Array.from(new Set(th.unmatched.concat(names))).slice(-50);
  }
  th.at = now;
  try {
    saveThrottle(data.session_id, th);
  } catch (_) {}
  return { decision: "block", reason: reasonText(files, row, !work.files.length, overview) };
}

async function main() {
  const data = await lib.readStdinJson();
  if (!data || data.agent_id || data.hook_event_name !== "Stop") return;
  if (!data.transcript_path || !fs.existsSync(data.transcript_path)) return;
  const root = lib.projectRoot();
  const cfg = lib.loadConfig(root);
  if (cfg.overviewSync === false) return;
  const out = onStop(data, root, cfg, Date.now());
  if (out) await lib.emit(JSON.stringify(out));
}

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch(() => process.exit(0));
}

module.exports = { turnWork, rowFor, onStop };
