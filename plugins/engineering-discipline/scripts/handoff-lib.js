/**
 * handoff-lib.js — 自动交接共用：context 用量、自动压缩点、每个对话的交接状态、压缩前的自动记录
 *
 * 用的人：context-watch.js（PostToolUse／Stop）、precompact.js（PreCompact）、session-start.js（compact／clear）。
 *
 * 用量：对话纪录（transcript_path，JSONL）里最后一笔主对话 assistant 纪录的 message.usage，
 *       input_tokens + cache_creation_input_tokens + cache_read_input_tokens（跟状态列 total_input_tokens 同一算法）。
 * 压缩点：自动压缩视窗 − 33K（官方文件：400K 视窗约 367K 压缩、1M 视窗约 967K 压缩）。视窗来源由高到低：
 *   设定 autoHandoff.compactAt（直接给压缩点）→ 环境变数 CLAUDE_CODE_AUTO_COMPACT_WINDOW →
 *   settings 档（local → 专案 → 使用者；同一档内 modelSettings[模型].autoCompactWindow 优先于 autoCompactWindow）→
 *   模型预设（原生 1M 的新模型 400K、设了 CLAUDE_CODE_DISABLE_1M_CONTEXT 则 200K；带 [1m] 的旧模型 1M；其余 200K）。
 *   视窗不超过模型上限。CLAUDE_AUTOCOMPACT_PCT_OVERRIDE（官方：自动压缩视窗的百分比；原生 1M 模型在云端以外的对话，
 *   有设它且没指定视窗时预设视窗变 1M）：压缩点取「视窗×百分比」与「视窗−33K」较早的那个。
 *   看不到的来源（--autocompact 旗标、受管设定、被放大的视窗）算不到。对话纪录里的真实用量超过推算的压缩点 20K 以上
 *   却还没压缩＝推算错了：先退回不含「上次实际压缩」的推算，还不够就用 1M 视窗（同样套百分比）重算；修正后的点记在状态里，
 *   下一次压缩（自动或手动）后清掉、重新照推算。
 *   同一个模型、同一个视窗之前真的自动压缩过（不是闲置压缩），当时的用量比推算早（不低于推算的六成）就用它。
 * 状态：~/.claude/engineering-discipline/handoff/sessions/<session_id>.json，一个对话一份，记着专案根；
 *   放在使用者层级，不在专案里建任何资料夹（专案有没有 .claude/state/ 会影响其他规则）。
 *
 * 全部 fail-soft：读不到、算不出来就回 null，呼叫端一律放行。
 */

"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const lib = require("./lib");

const RESERVE = 33000; // 视窗与实际压缩点的差距
const MIN_WINDOW = 100000;
const MAX_WINDOW = 1000000;
const NATIVE_1M_RE = /fable|mythos|sonnet-([5-9]|\d{2})(?!\d)|haiku-(5-[5-9]|[6-9]|\d{2})(?!\d)|opus-(4-([7-9]|\d{2})|[5-9]|\d{2})(?!\d)/i;
const STATE_KEEP_MS = 7 * 24 * 3600 * 1000;
const IDLE_MS = 30 * 60 * 1000; // 压缩前最后一笔回应超过这么久＝闲置压缩，不拿来校正压缩点
const NOT_HANDOFF = new Set(["todo.md", "away.md", "ledger-stats.md"]);

// ---------- 对话纪录 ----------

/**
 * 从尾端往回逐行（JSON）走，callback 回 true 就停；先读 1MB，不够再读 8MB（第二次跳过已经走过的行）。
 * 回传 true＝callback 喊停或整个档都走完；false＝读到 9MB 上限还没走完。
 */
function scanBack(transcriptPath, fn) {
  let done = 0;
  for (const cap of [1 << 20, 8 << 20]) {
    let t;
    try {
      t = lib.readTail(transcriptPath, cap);
    } catch (_) {
      return true;
    }
    const lines = t.text.split("\n");
    const from = lines.length - 1 - done;
    done = lines.length;
    for (let i = from; i >= 0; i--) {
      const line = lines[i];
      if (!line || line.startsWith('{"type":"api-request-blob"')) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch (_) {
        continue;
      }
      if (fn(rec) === true) return true;
    }
    if (t.complete) return true;
  }
  return false;
}

/** 最后一笔主对话 assistant 的用量：{ tokens, model, at } 或 null */
function readUsage(transcriptPath) {
  let out = null;
  scanBack(transcriptPath, (rec) => {
    if (!rec || rec.type !== "assistant" || rec.isSidechain === true) return false;
    const m = rec.message || {};
    const u = m.usage;
    if (!u || typeof u !== "object") return false;
    const n = (k) => (Number.isFinite(u[k]) ? u[k] : 0);
    const tokens = n("input_tokens") + n("cache_creation_input_tokens") + n("cache_read_input_tokens");
    if (!tokens) return false;
    out = { tokens, model: typeof m.model === "string" ? m.model : "", at: Date.parse(rec.timestamp) || 0 };
    return true;
  });
  return out;
}

// ---------- 压缩点 ----------

function readSettings(file) {
  try {
    const s = JSON.parse(fs.readFileSync(file, "utf8"));
    return s && typeof s === "object" && !Array.isArray(s) ? s : null;
  } catch (_) {
    return null;
  }
}

/** 视窗值：数字或字串「200000」「500k」「1M」；不带单位的数字就是 tokens（官方：CLAUDE_CODE_AUTO_COMPACT_WINDOW=200 是 200 tokens）；低于 100K 拉到 100K；看不懂回 0 */
function validWindow(v) {
  let n = 0;
  let unit = "";
  if (typeof v === "number") n = v;
  else if (typeof v === "string") {
    const m = /^\s*(\d+(?:\.\d+)?)\s*([kKmM]?)\s*$/.exec(v);
    if (!m) return 0;
    n = parseFloat(m[1]);
    unit = m[2].toLowerCase();
  }
  if (unit === "k") n *= 1000;
  else if (unit === "m") n *= 1000000;
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.max(Math.round(n), MIN_WINDOW);
}

const AUTO_DEFAULT = -1; // settings 明说用预设

/** settings 档里给这个模型的视窗；找不到回 0，明说用预设回 AUTO_DEFAULT */
function windowFromSettings(model, root) {
  const files = [
    path.join(root, ".claude", "settings.local.json"),
    path.join(root, ".claude", "settings.json"),
    path.join(os.homedir(), ".claude", "settings.json"),
  ];
  const base = String(model || "").replace(/\[1m\]$/i, "");
  for (const f of files) {
    const s = readSettings(f);
    if (!s) continue;
    const ms = s.modelSettings && typeof s.modelSettings === "object" ? s.modelSettings : null;
    if (ms && base) {
      // 完全相同，或只差日期后缀（claude-opus-4-5 对 claude-opus-4-5-20251101）；不能让 claude-opus-5 套到 claude-opus-5-5
      const key =
        Object.keys(ms).find((k) => k === model || k === base) ||
        Object.keys(ms).find((k) => k && base.startsWith(k) && /^-\d{8}$/.test(base.slice(k.length)));
      const v = key && ms[key] ? ms[key].autoCompactWindow : undefined;
      // 官方：/autocompact auto 在 modelSettings 存 "auto"＝回到为这个模型调的预设，而且优先于同档顶层的 autoCompactWindow
      if (typeof v === "string" && v.trim().toLowerCase() === "auto") return AUTO_DEFAULT;
      const w = validWindow(v);
      if (w) return w;
    }
    const w = validWindow(s.autoCompactWindow);
    if (w) return w;
  }
  return 0;
}

/** 模型上限与预设视窗 */
function modelDefaults(model) {
  const m = String(model || "");
  const native1m = NATIVE_1M_RE.test(m);
  const tagged1m = /\[1m\]/i.test(m);
  const disable1m = /^(1|true)$/i.test(String(process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT || ""));
  const max = (native1m || tagged1m) && !disable1m ? 1000000 : 200000;
  let def;
  if (native1m) def = disable1m ? 200000 : 400000;
  else def = max;
  return { max, def, native1m, disable1m };
}

function baseDir() {
  return path.join(os.homedir(), ".claude", "engineering-discipline", "handoff");
}

function observedFile() {
  return path.join(baseDir(), "observed.json");
}

/**
 * 开场 hook 拿到的模型名（可能带 [1m]，对话纪录里的不会带）只在跟现在的模型对得上时才用：
 * 去掉 [1m] 后等于现在的模型、是它的前缀，或是不带版本的别名（sonnet[1m]）且现在的模型属于同一系列。
 * 对不上（中途用 /model 换了模型）就不用。
 */
function applyHint(model, hint) {
  const m = String(model || "");
  const h = String(hint || "");
  if (!m) return h.replace(/\[1m\]$/i, "") ? h : "";
  if (!/\[1m\]/i.test(h) || /\[1m\]/i.test(m)) return m;
  const base = h.replace(/\[1m\]$/i, "").toLowerCase();
  const ml = m.toLowerCase();
  const match = ml === base || ml.startsWith(base) || (!base.includes("-") && ml.includes(base));
  return match ? m + "[1m]" : m;
}

/** 压缩点（tokens）：{ at, window, estimate, source, fixed } */
function compactPoint(model, root, cfg, hint) {
  return compactPointFor(applyHint(model, hint), root, cfg);
}

function observedKey(model, window) {
  return String(model || "").replace(/\[1m\]$/i, "") + "@" + window;
}

function compactPointFor(model, root, cfg, opts) {
  const o = opts || {};
  const ah = (cfg && cfg.autoHandoff) || lib.DEFAULT_CONFIG.autoHandoff;
  if (ah.compactAt > 0) return { at: ah.compactAt, window: ah.compactAt + RESERVE, estimate: ah.compactAt, source: "設定 compactAt", fixed: true };
  const { max, def, native1m, disable1m } = modelDefaults(model);
  const pctRaw = parseFloat(process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE || "");
  const pct = pctRaw >= 1 && pctRaw <= 100 ? pctRaw : 0;
  let window = 0;
  let source = "";
  if (o.forceWindow) {
    window = o.forceWindow;
    source = "用量已超過推算值，改用 1M";
  } else {
    window = validWindow(process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW);
    if (window) source = "環境變數";
    if (!window) {
      window = windowFromSettings(model, root);
      if (window > 0) source = "settings";
      else window = 0;
    }
    if (!window) {
      // 官方：原生 1M 模型在云端以外的对话，设了百分比覆盖就把预设视窗变成 1M
      const remote = /^(1|true)$/i.test(String(process.env.CLAUDE_CODE_REMOTE || ""));
      window = pct && native1m && !disable1m && !remote ? MAX_WINDOW : def;
      source = "模型預設";
    }
  }
  window = Math.min(window, o.forceWindow ? MAX_WINDOW : max);
  let at = window - RESERVE;
  // 百分比是「自动压缩视窗」的百分比；比预设点晚就照预设点
  const pctAt = pct ? Math.round((window * pct) / 100) : 0;
  if (pctAt > 0 && pctAt < at) {
    at = pctAt;
    source += "＋百分比覆蓋";
  }
  const estimate = at;
  if (!o.forceWindow) {
    // 同一个模型、同一个视窗真的压缩过、而且比推算早（但不离谱）就用它
    const obs = readSettings(observedFile());
    const seen = obs && Number.isInteger(obs[observedKey(model, window)]) ? obs[observedKey(model, window)] : 0;
    if (seen >= 50000 && seen < at && seen >= 0.6 * at) {
      at = seen;
      source = "上次實際壓縮";
    }
  }
  return { at, window, estimate, source, model };
}

const SANITY_MARGIN = 20000;

/**
 * 对话纪录里的真实用量（不含工具输出的估计）已经超过推算的压缩点 20K 以上、却还没压缩 → 推算错了：
 * 先退回不含「上次实际压缩」的推算，还不够就用 1M 视窗（照样套百分比）。设定直接指定 compactAt 时不动。
 */
function sanityCheck(cp, apiTokens, root, cfg) {
  if (!cp || cp.fixed || apiTokens <= cp.at + SANITY_MARGIN) return cp;
  if (cp.estimate > cp.at && apiTokens <= cp.estimate + SANITY_MARGIN) {
    return Object.assign({}, cp, { at: cp.estimate, source: "推算值（上次實際壓縮的紀錄不符）", raised: true, badObserved: true });
  }
  const big = compactPointFor(cp.model, root, cfg, { forceWindow: MAX_WINDOW });
  if (apiTokens <= big.at + SANITY_MARGIN) return Object.assign(big, { raised: true });
  return Object.assign(big, { at: MAX_WINDOW - RESERVE, estimate: MAX_WINDOW - RESERVE, raised: true });
}

/** 实际压缩纪录被证明不对（用量已经超过它还没压缩）：删掉，下次真的自动压缩会重记 */
function forgetObserved(model, window) {
  const f = observedFile();
  const obs = readSettings(f);
  const k = observedKey(model, window);
  if (!obs || !(k in obs)) return;
  delete obs[k];
  writeJson(f, obs);
}

/** 记下这次真的自动压缩时的用量（闲置压缩不记）；以「模型＋当时推算的视窗」为键，不会套到别的视窗 */
function recordObserved(root, usage, now, window) {
  if (!usage || !usage.model || !usage.tokens || !window) return;
  if (usage.at && now - usage.at > IDLE_MS) return;
  const f = observedFile();
  const obs = readSettings(f) || {};
  obs[observedKey(usage.model, window)] = usage.tokens;
  writeJson(f, obs);
}

// ---------- 状态 ----------

function stateDir() {
  return path.join(baseDir(), "sessions");
}

function safeId(sid) {
  const s = String(sid || "").replace(/[^A-Za-z0-9_-]/g, "");
  return s.slice(0, 80);
}

function sameRoot(a, b) {
  const n = (p) => path.resolve(String(p || "")).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? n(a).toLowerCase() === n(b).toLowerCase() : n(a) === n(b);
}

function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + "." + process.pid + ".tmp";
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 1));
    fs.renameSync(tmp, file);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch (_) {}
    throw e;
  }
}

const EMPTY_STATE = { root: "", model: "", path: "", closed: false, closedPath: "", closedTokens: 0, writeAt: 0, writeTokens: 0, phase: 0, remindAt: 0, remindTokens: 0, calls: 0, raised: false, raisedAt: 0, raisedModel: "", compactAt: 0, updatedAt: 0 };

function loadState(root, sid) {
  const id = safeId(sid);
  if (!id) return Object.assign({}, EMPTY_STATE, { root });
  const s = readSettings(path.join(stateDir(), id + ".json"));
  return Object.assign({}, EMPTY_STATE, s || {}, { root });
}

function saveState(root, sid, st, now) {
  const id = safeId(sid);
  if (!id) return;
  delete st.dirty;
  st.root = root;
  st.updatedAt = now;
  writeJson(path.join(stateDir(), id + ".json"), st);
  // 顺手清掉 7 天没动的旧对话状态与残留暂存档
  try {
    for (const f of fs.readdirSync(stateDir())) {
      if (f === id + ".json") continue;
      const p = path.join(stateDir(), f);
      const age = now - fs.statSync(p).mtimeMs;
      if ((/\.json$/.test(f) && age > STATE_KEEP_MS) || (/\.tmp$/.test(f) && age > 3600 * 1000)) fs.unlinkSync(p);
    }
  } catch (_) {}
}

/** 同一个专案里，其他对话最近留下的交接档（/clear 后用）：[{ sid, path, at }]，新到旧，同一个档只列一次 */
function recentHandoffs(root, exceptSid, now, withinMs) {
  const out = [];
  let files = [];
  try {
    files = fs.readdirSync(stateDir());
  } catch (_) {
    return out;
  }
  const except = safeId(exceptSid);
  for (const f of files) {
    if (!/\.json$/.test(f)) continue;
    const sid = f.slice(0, -5);
    if (sid === except) continue;
    const st = readSettings(path.join(stateDir(), f));
    if (!st || !st.path || !st.writeAt || now - st.writeAt > withinMs) continue;
    if (!st.root || !sameRoot(st.root, root)) continue;
    if (!fs.existsSync(st.path)) continue;
    out.push({ sid, path: st.path, at: st.writeAt });
  }
  out.sort((a, b) => b.at - a.at);
  const seen = new Set();
  return out.filter((x) => {
    const k = process.platform === "win32" ? x.path.toLowerCase() : x.path;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** 这个路径是不是进度档／交接档：某个 .claude/state/ 底下第一层的 .md（todo、away、ledger-stats 除外） */
function isHandoffPath(p) {
  if (!p) return false;
  const norm = String(p).replace(/\\/g, "/");
  const m = /(^|\/)\.claude\/state\/([^/]+\.md)$/i.exec(norm);
  return !!m && !NOT_HANDOFF.has(m[2].toLowerCase());
}

function isOverviewPath(p) {
  return /(^|[\\/])\.claude[\\/]overview\.md$/i.test(String(p || ""));
}

// ---------- 压缩前的自动记录 ----------

const AUTO_HEAD = "## 交接後變動（自動記錄";

/** 跑唯读 git；失败、逾时、不是 repo 回 null（跟「没有结果」分开） */
function git(args, cwd) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 3000, windowsHide: true, maxBuffer: 1 << 20 });
  if (r.error || r.signal || r.status !== 0) return null;
  return String(r.stdout || "").split("\n").map((l) => l.replace(/\s+$/, "")).filter(Boolean);
}

const GIT_FAIL = "- （讀不到：git 失敗、逾時或不是 git 資料夾；請自己用 git 確認）";

function fmtTime(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function clip(s, n) {
  const t = String(s || "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
}

/** 基准时间之后，对话纪录里主对话做过的事 */
function actionsSince(transcriptPath, since) {
  const files = [];
  const cmds = [];
  const agents = [];
  let lastUser = "";
  const recs = [];
  const whole = scanBack(transcriptPath, (rec) => {
    if (!rec || rec.isSidechain === true) return false;
    const at = Date.parse(rec.timestamp) || 0;
    if (at && at < since) return true;
    recs.push(rec);
    return false;
  });
  recs.reverse();
  for (const rec of recs) {
    if (rec.type === "assistant") {
      const content = rec.message && rec.message.content;
      if (!Array.isArray(content)) continue;
      for (const b of content) {
        if (!b || b.type !== "tool_use") continue;
        const i = b.input && typeof b.input === "object" ? b.input : {};
        if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(b.name)) {
          const f = i.file_path || i.notebook_path;
          if (f && !files.includes(f)) files.push(f);
        } else if (b.name === "Bash" && i.command) {
          cmds.push(clip(i.command, 140));
        } else if ((b.name === "Agent" || b.name === "Task") && (i.description || i.prompt)) {
          agents.push(clip(i.description || i.prompt, 100));
        }
      }
    } else if (lib.isRealUserInput(rec)) {
      lastUser = lib.textOfContent(rec.message && rec.message.content);
    }
  }
  return { files, cmds, agents, lastUser, partial: !whole };
}

/** 组出自动记录那一段（markdown）；since＝基准时间（毫秒） */
function buildAutoRecord(transcriptPath, since, cwd, now) {
  const out = [`${AUTO_HEAD}，${fmtTime(now)} 壓縮前產生）`];
  out.push(
    `基準：${fmtTime(since)} 之後。這段由腳本照 git 與對話紀錄產生，不是 Claude 寫的；接續時對照 git 確認，下次更新「現況」時把它併進去，連同結尾標記一起刪掉。`
  );
  const iso = new Date(since - 1000).toISOString(); // git 以秒计，往前留 1 秒
  const commits = git(["log", "--all", `--since=${iso}`, "--date=format:%m-%d %H:%M", "--format=%h %ad %s", "-n", "20"], cwd);
  out.push("### commit（所有分支）");
  if (!commits) out.push(GIT_FAIL);
  else out.push(...(commits.length ? commits.map((l) => "- " + clip(l, 140)) : ["- 無"]));
  const status = git(["--no-optional-locks", "status", "--short"], cwd);
  out.push(`### 還沒 commit 的變動（${cwd}）`);
  if (!status) out.push(GIT_FAIL);
  else if (status.length) {
    out.push(...status.slice(0, 30).map((l) => "- " + l));
    if (status.length > 30) out.push(`- …另 ${status.length - 30} 個`);
  } else out.push("- 無");
  const a = transcriptPath ? actionsSince(transcriptPath, since) : { files: [], cmds: [], agents: [], lastUser: "" };
  if (a.files.length) {
    out.push("### 改過的檔案（Edit／Write）");
    out.push(...a.files.slice(-30).map((f) => "- " + f));
  }
  if (a.cmds.length) {
    out.push(`### 跑過的指令（最後 ${Math.min(15, a.cmds.length)} 個，共 ${a.cmds.length} 個）`);
    out.push(...a.cmds.slice(-15).map((c) => "- `" + c.replace(/`/g, "'") + "`"));
  }
  if (a.agents.length) {
    out.push("### 派出的 agent");
    out.push(...a.agents.slice(-10).map((d) => "- " + d));
  }
  if (a.partial) out.push("（對話紀錄只看了最後 9MB，比那更早的工具呼叫沒列進來）");
  if (a.lastUser.trim()) {
    out.push("### 用戶最後一則訊息");
    out.push("> " + clip(a.lastUser, 300));
  }
  return out.join("\n");
}

const AUTO_END = "<!-- /交接後變動（自動記錄） -->";
const LEDGER_RE = /^#{1,6}\s*(總帳|总帐|总账|總賬)/;
// 自动记录自己的小标题（旧版没有结尾标记时，靠这个判断哪些 ### 还在这一段里）
const OWN_SUB_RE = /^### (commit（|還沒 commit 的變動|改過的檔案|跑過的指令|派出的 agent|用戶最後一則訊息)/;

/** 从 start（这一段的标题）往下找这一段的结尾（不含）；有结尾标记就到标记为止 */
function sectionEnd(lines, start) {
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l === AUTO_END) return { end: i + 1 };
    // 记录本身没有空行：没有结尾标记时（旧版、或结尾标记被删了），遇到空行就当这一段结束，后面的内容不动
    if (l.trim() === "") return { end: i };
    if (l.startsWith(AUTO_HEAD) || LEDGER_RE.test(l)) return { end: i };
    if (/^#{1,6} /.test(l) && !OWN_SUB_RE.test(l)) return { end: i };
  }
  return { end: lines.length };
}

/**
 * 把自动记录放进交接档，只动那一段，其余每一行原样保留（换行符号依档案原本的）：
 *   已有那一段（一段或多段、有没有结尾标记都行）→ 全部拿掉，新的一段放在第一段原本的位置；
 *   落单的结尾标记一并清掉；
 *   没有 → 插在总帐标题（# ～ ######，總帳／总帐／总账／總賬）前面，再没有就接在最后。
 * 没有结尾标记的一段，结尾＝第一个空行、下一个不是自己小标题的标题、总帐标题、或档尾（取最早的）。
 */
function upsertAutoRecord(text, record) {
  const src = String(text);
  const crlf = (src.match(/\r\n/g) || []).length;
  const lf = (src.match(/\n/g) || []).length - crlf;
  const eol = crlf > lf ? "\r\n" : "\n";
  const lines = src.split(/\r?\n/);
  const block = record.split("\n").concat([AUTO_END]);
  let first = -1;
  for (let i = 0; i < lines.length; ) {
    if (lines[i].startsWith(AUTO_HEAD)) {
      const { end } = sectionEnd(lines, i);
      lines.splice(i, end - i);
      if (first < 0) first = i;
      continue;
    }
    if (lines[i] === AUTO_END) {
      lines.splice(i, 1);
      continue;
    }
    i++;
  }
  if (first >= 0) {
    lines.splice(first, 0, ...block);
    return lines.join(eol);
  }
  const ledger = lines.findIndex((l) => LEDGER_RE.test(l));
  if (ledger >= 0) {
    lines.splice(ledger, 0, ...block, "");
    return lines.join(eol);
  }
  let end = lines.length;
  while (end > 0 && lines[end - 1].trim() === "") end--;
  return lines.slice(0, end).concat(["", ...block, ""]).join(eol);
}

function sleepMs(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch (_) {}
}

/**
 * 写交接档：先写同资料夹的暂存档再改名（写到一半被中断不会弄坏原档）；连结档写到它指向的真实档；保留权限。
 * 改名失败（Windows 上档案被防毒、同步软体开着）重试 3 次，还不行就直接覆写原档。
 */
function writeFileAtomic(file, text) {
  let target = file;
  try {
    target = fs.realpathSync(file);
  } catch (_) {}
  let mode = null;
  try {
    mode = fs.statSync(target).mode & 0o777;
  } catch (_) {}
  const tmp = target + "." + process.pid + ".tmp";
  try {
    fs.writeFileSync(tmp, text, mode != null ? { mode } : undefined);
  } catch (_) {
    fs.writeFileSync(target, text);
    return;
  }
  for (let i = 0; i < 4; i++) {
    try {
      fs.renameSync(tmp, target);
      return;
    } catch (e) {
      if (i < 3) sleepMs(150);
    }
  }
  try {
    fs.writeFileSync(target, text);
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch (_) {}
  }
}

/** 清掉交接档旁边超过 1 小时的暂存档（上次写到一半被中断留下的） */
function cleanTmpBeside(file, now) {
  try {
    const dir = path.dirname(fs.realpathSync(file));
    const base = path.basename(fs.realpathSync(file));
    for (const f of fs.readdirSync(dir)) {
      if (!f.startsWith(base + ".") || !/\.\d+\.tmp$/.test(f)) continue;
      const p = path.join(dir, f);
      if (now - fs.statSync(p).mtimeMs > 3600 * 1000) fs.unlinkSync(p);
    }
  } catch (_) {}
}

module.exports = {
  RESERVE,
  readUsage,
  compactPoint,
  applyHint,
  sanityCheck,
  validWindow,
  modelDefaults,
  recordObserved,
  forgetObserved,
  loadState,
  saveState,
  recentHandoffs,
  isHandoffPath,
  isOverviewPath,
  buildAutoRecord,
  upsertAutoRecord,
  writeFileAtomic,
  cleanTmpBeside,
  fmtTime,
  AUTO_HEAD,
  AUTO_END,
};
