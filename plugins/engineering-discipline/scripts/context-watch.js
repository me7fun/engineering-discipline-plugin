/**
 * context-watch.js — PostToolUse（所有工具）＋ Stop hook：context 快满时提醒 Claude 自动交接
 *
 * 门槛以「离自动压缩点还剩多少 tokens」计（预设软 80K、硬 40K，设定 autoHandoff 可改；压缩点算法见 handoff-lib.js）。
 * 检查本身不进 context：没到门槛什么都不输出。只有提醒那段文字会进 context。
 *
 *   「一步完成」＝ Agent 回报（背景派工不算）、git commit 成功、写进度档或总表、任务清单打勾（TaskUpdate completed／TodoWrite）、回合结束（Stop）。
 *
 *   剩余 > 软门槛：不提醒。
 *   第一次到软门槛：等到「一步完成」才提醒「写一次完整交接档」（剩余 ≤ 硬门槛时不等）。
 *   之后：每次「一步完成」提醒「只更新现况／下一步」；交接档刚更新过（2 个工具呼叫内）就不提醒。
 *   剩余 ≤ 硬门槛：其他工具呼叫也提醒，但离上次提醒或上次更新至少多用 hardEvery（预设 10K）才再提醒。
 *   记过的进度档被删了（任务结案）：暂停提醒、Stop 也不挡；写了新进度档、旧档又出现、又多用 10K、或压缩后（context 变小）就恢复。
 *   Stop：本轮动过手（改档、跑指令、派 agent），而交接档本轮没更新、或更新后又做了不少事 → 挡下一次，请 Claude 先更新再结束。
 *   没到软门槛也没写进度档的工具呼叫：读对话纪录尾端算用量、读一下状态档，不写、不输出。
 *   基准（提醒时、写交接档时的用量）一律用对话纪录里的真实用量，不含工具输出的估计，避免估计偏高让阶段误归零。
 *
 * Claude 写进度档（.claude/state/ 第一层的 .md，todo／away／ledger-stats 除外）时，记下这个对话的交接档路径与时间；
 * 压缩前的自动记录（precompact.js）与压缩后、/clear 后的提示（session-start.js）都靠这份纪录找交接档。
 *
 * 子代理内的工具呼叫（输入带 agent_id）不管。任何例外一律不输出、exit 0。
 */

"use strict";

const fs = require("fs");
const lib = require("./lib");
const H = require("./handoff-lib");

const K = (n) => Math.round(n / 1000) + "K";
const WORK_TOOLS = /^(Edit|Write|MultiEdit|NotebookEdit|Bash|Agent|Task)$/;
const GIT_COMMIT_RE = /\bgit\s+(?:-[Cc]\s+(?:"[^"]*"|'[^']*'|\S+)\s+|--(?:git-dir|work-tree|namespace)\s+(?:"[^"]*"|'[^']*'|\S+)\s+|--?[\w-]+(?:=\S+)?\s+)*commit(?![\w-])/; // git [全域选项] commit
const SHRINK_MARGIN = 20000; // 用量比基准少这么多＝context 变小了（压缩过）
const FRESH_CALLS = 2; // 交接档更新后这么多个工具呼叫内到段落，视为已经是最新

function fullText(u, cp, remaining) {
  return (
    `${lib.TAG} context 已用約 ${K(u.tokens)}，離自動壓縮約剩 ${K(remaining)}（壓縮點約 ${K(cp.at)}，來源：${cp.source}）。` +
    "進入自動交接：載入 /engineering-discipline:handoff，照「自動交接」寫一次完整交接檔（把本任務進度檔整份覆寫成交接格式），" +
    "檔裡有「交接後變動（自動記錄）」那段就把內容併進「現況」，再連同結尾標記刪掉；" +
    "跟下一個工具呼叫放在同一則送出；寫完繼續做，不要停下來、不要問用戶。之後每做完一步，只更新交接檔的「現況」「下一步」兩段。"
  );
}

function shortText(remaining, file) {
  return (
    `${lib.TAG} 離自動壓縮約剩 ${K(remaining)}：用 Edit 更新交接檔 ${file} 的「現況」「下一步」兩段（10 行內，不重讀、不重寫整份；` +
    "有「交接後變動（自動記錄）」段就併進現況後連同結尾標記刪掉），跟下一個工具呼叫放在同一則送出，然後繼續。"
  );
}

function stopText(file, remaining) {
  const what = file
    ? `用 Edit 更新交接檔 ${file} 的「現況」「下一步」兩段（10 行內，不重讀、不重寫整份；有「交接後變動（自動記錄）」段就併進現況後連同結尾標記刪掉）`
    : "載入 /engineering-discipline:handoff，照「自動交接」把本任務進度檔整份覆寫成交接格式（有「交接後變動（自動記錄）」段就併進現況，連同結尾標記刪掉）";
  return `${lib.TAG} 離自動壓縮約剩 ${K(remaining)}，這一輪做了事但交接檔還沒跟上：結束這一輪之前，先${what}。更新完再處理其他收工要求（如果有），然後照原本要說的話結束這一輪；不用另外向用戶回報這件事。`;
}

/** 这次工具呼叫算不算「一步完成」 */
function isBoundary(name, input, response) {
  if (name === "Agent" || name === "Task") return input.run_in_background !== true;
  if (name === "Bash") {
    if (typeof response === "string") return false; // 失败的呼叫
    return GIT_COMMIT_RE.test(String(input.command || ""));
  }
  if (/^(Edit|Write|MultiEdit)$/.test(name)) {
    return H.isHandoffPath(input.file_path) || H.isOverviewPath(input.file_path);
  }
  if (name === "TaskUpdate") return input.status === "completed";
  if (name === "TodoWrite") return true;
  return false;
}

const IMAGE_TOKENS = 1600; // 一张图大约占的 tokens（图片以 base64 传进来，照字数算会高估上百倍）

const EDIT_RESPONSE_TOKENS = 300; // Edit／Write 的回应里有整份原档、差异，模型实际只看到一行结果

/** 工具输出大约占多少 tokens（还没算进上一笔用量）；图片与 base64 每张算 IMAGE_TOKENS */
function responseTokens(response, toolName) {
  if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(String(toolName || ""))) return EDIT_RESPONSE_TOKENS;
  let chars = 0;
  let images = 0;
  const walk = (v, depth) => {
    if (depth > 8 || v == null) return;
    if (typeof v === "string") {
      const head = v.slice(0, 2000);
      // 长串 base64（图片、档案）：只有 base64 字元，而且大小写字母、数字都有
      if (v.length > 10000 && /^[A-Za-z0-9+/=]+$/.test(head) && /[A-Z]/.test(head) && /[a-z]/.test(head) && /\d/.test(head)) images++;
      else chars += v.length;
      return;
    }
    if (typeof v !== "object") return;
    if (v.type === "image" || (v.source && v.source.type === "base64")) {
      images++;
      return;
    }
    if (Array.isArray(v)) for (const x of v) walk(x, depth + 1);
    else for (const k of Object.keys(v)) walk(v[k], depth + 1);
  };
  try {
    walk(response, 0);
  } catch (_) {}
  return Math.min(Math.ceil(chars / 3) + images * IMAGE_TOKENS, 200000);
}

/** 压缩点；用真实用量检查推算对不对。这个对话已经修正过（raisedAt）就从修正后的点再检查，直到下一次压缩 */
function pointFor(usage, root, cfg, st) {
  let cp = H.compactPoint(usage.model, root, cfg, st && st.model);
  // 修正过的点只套在同一个模型上（中途 /model 换了就照新模型重算）
  if (st && st.raised && st.raisedAt > cp.at && !cp.fixed && st.raisedModel === usage.model) {
    cp = Object.assign({}, cp, { at: st.raisedAt, estimate: Math.max(cp.estimate, st.raisedAt), source: "這個對話先前修正過的壓縮點", raised: true });
  }
  const checked = H.sanityCheck(cp, usage.tokens, root, cfg);
  if (checked && checked.badObserved) {
    try {
      H.forgetObserved(cp.model, cp.window);
    } catch (_) {}
  }
  return checked;
}

/**
 * 记过的交接档已经不在（任务结案、进度档删了）：暂停提醒，免得一直要 Claude 去改一个不存在的档。
 * 暂停只到这几种情况为止：写了新的进度档、旧档又出现（stash、改名回来）、之后又多用了 hardEvery（预设 10K），或压缩过。
 * 过期后回到「没有交接档、阶段 0」，下一个任务照样会收到「写一次完整交接档」的提醒。
 * 回传这次呼叫是不是还在暂停中；有改到状态时 st.dirty = true。
 */
function closedNow(st, api, every) {
  if (st.path && !fs.existsSync(st.path)) {
    Object.assign(st, { closedPath: st.path, path: "", closed: true, closedTokens: api, phase: 0, remindTokens: 0, writeTokens: 0, calls: 0, dirty: true });
  }
  if (!st.closed) return false;
  if (st.closedPath && fs.existsSync(st.closedPath)) {
    Object.assign(st, { path: st.closedPath, closedPath: "", closed: false, dirty: true });
    return false;
  }
  // 多用了 every，或 context 明显变小（压缩了但压缩前 hook 没存到状态）都算暂停结束
  if (api - (st.closedTokens || 0) >= every || api + SHRINK_MARGIN < (st.closedTokens || 0)) {
    Object.assign(st, { closedPath: "", closed: false, dirty: true });
    return false;
  }
  return true;
}

function save(root, sid, st, now) {
  try {
    H.saveState(root, sid, st, now);
  } catch (_) {} // 存不了也照样送出提醒
}

function onPostToolUse(data, root, cfg, now) {
  const ah = cfg.autoHandoff;
  const name = String(data.tool_name || "");
  const input = data.tool_input && typeof data.tool_input === "object" ? data.tool_input : {};
  const usage = H.readUsage(data.transcript_path);
  const api = usage ? usage.tokens : 0; // 真实用量（上一笔回应），当基准
  const tokens = usage ? api + responseTokens(data.tool_response, name) : 0; // 加上这次工具输出的估计，判断离压缩点多远
  const wroteHandoff = /^(Edit|Write|MultiEdit)$/.test(name) && H.isHandoffPath(input.file_path) && typeof data.tool_response !== "string";
  const st0 = usage ? H.loadState(root, data.session_id) : null;
  const cp = usage ? pointFor(usage, root, cfg, st0) : null;
  const remaining = cp ? cp.at - tokens : Infinity;
  const near = remaining <= ah.softRemaining;
  const shrank = (st) => st.phase !== 0 && api + SHRINK_MARGIN < Math.max(st.remindTokens, st.writeTokens);
  if (!wroteHandoff && !near) {
    if (st0) {
      // context 变小了（压缩前 hook 没跑到）或推算刚被修正：提醒阶段归零，之后重新从软门槛算
      const newlyRaised = cp.raised && (cp.at !== st0.raisedAt || st0.raisedModel !== usage.model);
      if (shrank(st0) || newlyRaised) {
        Object.assign(st0, { phase: 0, remindTokens: 0, writeTokens: 0, calls: 0, dirty: true });
        if (cp.raised) Object.assign(st0, { raised: true, raisedAt: cp.at, raisedModel: usage.model });
      }
      if (st0.closed) closedNow(st0, api, ah.hardEvery); // 结案暂停：context 变小或多用了 10K 就结束
      if (st0.dirty) save(root, data.session_id, st0, now);
    }
    return null;
  }

  const st = st0 || H.loadState(root, data.session_id);
  if (shrank(st)) Object.assign(st, { phase: 0, remindTokens: 0, writeTokens: 0, calls: 0 });
  if (cp && cp.raised) Object.assign(st, { raised: true, raisedAt: cp.at, raisedModel: usage.model });
  const paused = !wroteHandoff && closedNow(st, api, ah.hardEvery);
  if (wroteHandoff) {
    st.path = String(input.file_path);
    st.closed = false;
    st.closedPath = "";
    st.writeAt = now;
    st.writeTokens = api;
    st.calls = 0;
  } else {
    st.calls = (st.calls || 0) + 1;
  }
  let msg = null;
  if (near && !paused) {
    const boundary = isBoundary(name, input, data.tool_response);
    if (st.phase === 0) {
      if (boundary || remaining <= ah.hardRemaining) {
        msg = fullText({ tokens }, cp, remaining);
        st.phase = 1;
      }
    } else if (!wroteHandoff) {
      const again = () => (st.path ? shortText(remaining, st.path) : fullText({ tokens }, cp, remaining));
      const fresh = st.writeAt > 0 && st.writeAt >= st.remindAt && st.calls <= FRESH_CALLS; // 刚更新过交接档
      if (boundary && !fresh) msg = again();
      else if (remaining <= ah.hardRemaining && api - Math.max(st.remindTokens, st.writeTokens) >= ah.hardEvery) msg = again();
    }
    if (msg) {
      st.remindAt = now;
      st.remindTokens = api;
    }
  }
  save(root, data.session_id, st, now);
  if (!msg) return null;
  return { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: msg } };
}

function onStop(data, root, cfg, now) {
  if (data.stop_hook_active) return null;
  const ah = cfg.autoHandoff;
  const usage = H.readUsage(data.transcript_path);
  if (!usage) return null;
  const st = H.loadState(root, data.session_id);
  const paused = closedNow(st, usage.tokens, ah.hardEvery);
  if (st.dirty) save(root, data.session_id, st, now);
  if (paused) return null; // 任务刚结案（进度档删了），不要求更新
  const cp = pointFor(usage, root, cfg, st);
  const remaining = cp.at - usage.tokens;
  if (remaining > ah.softRemaining) return null;

  const turn = lib.readTurn(data.transcript_path);
  if (!turn.found) return null;
  const worked = turn.assistant.some((c) => c.some((b) => b && b.type === "tool_use" && WORK_TOOLS.test(b.name)));
  if (!worked) return null;
  // 本轮已经更新过交接档、之后只再做了几个呼叫 → 不挡
  if (st.phase !== 0 && st.writeAt && st.writeAt >= (turn.userAt || 0) && (st.calls || 0) <= FRESH_CALLS) return null;

  const reason = stopText(st.phase === 0 || !st.path ? "" : st.path, remaining);
  st.phase = 1;
  st.remindAt = now;
  st.remindTokens = usage.tokens;
  save(root, data.session_id, st, now);
  return { decision: "block", reason };
}

async function main() {
  const data = await lib.readStdinJson();
  if (!data || data.agent_id) return;
  if (!data.transcript_path || !fs.existsSync(data.transcript_path)) return;
  const root = lib.projectRoot();
  const cfg = lib.loadConfig(root);
  if (!cfg.autoHandoff || cfg.autoHandoff.enabled === false) return;
  const now = Date.now();
  let out = null;
  if (data.hook_event_name === "Stop") out = onStop(data, root, cfg, now);
  else if (data.hook_event_name === "PostToolUse") out = onPostToolUse(data, root, cfg, now);
  if (out) await lib.emit(JSON.stringify(out));
}

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch(() => process.exit(0));
}

module.exports = { isBoundary, responseTokens, onPostToolUse, onStop };
