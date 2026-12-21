/**
 * lint-on-edit.js — PostToolUse hook（Edit／Write／MultiEdit）：改完一个档就用专案自己的 ESLint 检查那个档
 *
 * 规则写成 lint 之后，还要有东西去跑它；靠 agent 自己记得跑 npm run lint 又回到文字规则。这支 hook 在每次改档后自动跑，
 * 有 error 就把错误讯息回给改档的那一方（主对话或子代理都会，子代理的工具呼叫一样触发 PostToolUse）。
 *
 *   哪些档：副档名 js／jsx／mjs／cjs／ts／tsx／mts／cts／vue，在专案根底下、不在 node_modules。
 *   找设定：从档案所在资料夹往上找到专案根为止，第一个有 eslint.config.*（js／mjs／cjs／ts／mts／cts）或 .eslintrc* 的资料夹，
 *           在那里执行。都没有＝这个专案没用 ESLint，什么都不做。
 *   找 ESLint：从那个资料夹解析专案自己装的 eslint 套件（node_modules），找不到就什么都不做——不会用 npx 下载。
 *   执行：node <eslint 的 bin> --format json <档案>，逾时（预设 20 秒）就放行。
 *   回报：只报 error（severity 2），最多 10 条「行:栏 规则 讯息」；warning 不报（规则刚上线、先用 warn 的阶段不吵）。
 *         设定 lintOnEdit.warnings: true 才连 warning 一起报。被 ESLint 忽略的档、设定本身坏掉（exit 2）都放行。
 *   分两类：落在这次改到的行上的（Edit／MultiEdit 用 new_string 在档里的位置算行号；Write 整个档都算）每次都报；
 *           其他行的（多半是档案原本就有的，也可能是这次牵动的，例如删掉用法后 import 没用到）同一个对话、同一个档、
 *           同一条「规则＋讯息」只报一次，提示照范围规则处理、不要顺手修——旧档有一堆既有错误时才不会每改一次就被拉去修别的。
 *   输出：decision:block＋reason（工具已经执行，block 只是把 reason 交给 Claude，请它修）。
 *
 * 设定 lintOnEdit: false 关掉，或 { enabled, warnings, timeoutMs }。任何例外一律放行（不输出、exit 0）。
 */

"use strict";

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const lib = require("./lib");

const LINT_EXT_RE = /\.(js|jsx|mjs|cjs|ts|tsx|mts|cts|vue)$/i;
const CONFIG_NAMES = [
  "eslint.config.js",
  "eslint.config.mjs",
  "eslint.config.cjs",
  "eslint.config.ts",
  "eslint.config.mts",
  "eslint.config.cts",
  ".eslintrc",
  ".eslintrc.js",
  ".eslintrc.cjs",
  ".eslintrc.json",
  ".eslintrc.yml",
  ".eslintrc.yaml",
];
const MAX_ITEMS = 10;
const os = require("os");
const crypto = require("crypto");

function lineOf(text, idx) {
  let n = 1;
  for (let i = 0; i < idx; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

/** 这次改到的行（[起, 迄] 闭区间，1 起算）；Write 或算不出来回 null＝整个档都算 */
function changedRanges(toolName, input, content) {
  if (toolName === "Write") return null;
  const edits = toolName === "MultiEdit" ? (Array.isArray(input && input.edits) ? input.edits : []) : [input || {}];
  const text = String(content).replace(/\r\n?/g, "\n");
  const out = [];
  for (const e of edits) {
    const ns = String((e && e.new_string) || "").replace(/\r\n?/g, "\n");
    if (!ns.trim()) continue;
    const span = ns.split("\n").length - 1;
    let from = 0;
    for (;;) {
      const i = text.indexOf(ns, from);
      if (i < 0) break;
      const a = lineOf(text, i);
      out.push([a, a + span]);
      if (!(e && e.replace_all)) break;
      from = i + Math.max(ns.length, 1);
    }
  }
  return out;
}

function inRanges(line, ranges) {
  return ranges === null || ranges.some(([a, b]) => line >= a && line <= b);
}

function stateFile(sid) {
  const id = String(sid || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 80);
  return id ? path.join(os.homedir(), ".claude", "engineering-discipline", "lint-on-edit", id + ".json") : "";
}

function loadSeen(sid) {
  try {
    const v = JSON.parse(fs.readFileSync(stateFile(sid), "utf8"));
    return v && typeof v.seen === "object" && v.seen ? v.seen : {};
  } catch (_) {
    return {};
  }
}

function saveSeen(sid, seen) {
  const f = stateFile(sid);
  if (!f) return;
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ seen }));
  const now = Date.now();
  try {
    for (const name of fs.readdirSync(path.dirname(f))) {
      const p = path.join(path.dirname(f), name);
      if (now - fs.statSync(p).mtimeMs > 7 * 24 * 3600 * 1000) fs.unlinkSync(p);
    }
  } catch (_) {}
}

function sig(m) {
  return crypto.createHash("sha1").update(String(m.ruleId) + "\n" + String(m.message)).digest("hex").slice(0, 12);
}

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** 从档案所在资料夹往上找到专案根，第一个有 ESLint 设定档的资料夹；没有回 "" */
function findConfigDir(file, root) {
  let dir = path.dirname(file);
  for (;;) {
    if (CONFIG_NAMES.some((n) => fs.existsSync(path.join(dir, n)))) return dir;
    if (path.resolve(dir) === path.resolve(root)) return "";
    const up = path.dirname(dir);
    if (up === dir || !isInside(up, root)) return "";
    dir = up;
  }
}

/** 专案自己装的 eslint 的 bin 档；找不到回 "" */
function findEslintBin(dir) {
  let pkgPath = "";
  try {
    pkgPath = require.resolve("eslint/package.json", { paths: [dir] });
  } catch (_) {
    let d = dir;
    for (;;) {
      const p = path.join(d, "node_modules", "eslint", "package.json");
      if (fs.existsSync(p)) {
        pkgPath = p;
        break;
      }
      const up = path.dirname(d);
      if (up === d) return "";
      d = up;
    }
  }
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    const rel = typeof pkg.bin === "string" ? pkg.bin : pkg.bin && pkg.bin.eslint;
    const bin = rel ? path.join(path.dirname(pkgPath), rel) : "";
    return bin && fs.existsSync(bin) ? bin : "";
  } catch (_) {
    return "";
  }
}

function settings(cfg) {
  const v = cfg.lintOnEdit;
  const out = { enabled: true, warnings: false, timeoutMs: 20000 };
  if (v === false) out.enabled = false;
  else if (v && typeof v === "object") {
    if (typeof v.enabled === "boolean") out.enabled = v.enabled;
    if (typeof v.warnings === "boolean") out.warnings = v.warnings;
    if (Number.isInteger(v.timeoutMs) && v.timeoutMs >= 1000) out.timeoutMs = v.timeoutMs;
  }
  return out;
}

/** ESLint JSON 输出 → 要报的讯息（被忽略的档、没有规则名的提示不算） */
function pickMessages(json, warnings) {
  const out = [];
  for (const r of Array.isArray(json) ? json : []) {
    for (const m of r.messages || []) {
      if (!m || (!m.ruleId && /ignored/i.test(String(m.message || "")))) continue;
      if (m.severity === 2 || (warnings && m.severity === 1)) out.push(m);
    }
  }
  return out;
}

function listItems(msgs) {
  const items = msgs
    .slice(0, MAX_ITEMS)
    .map((m) => `- ${m.line || 0}:${m.column || 0} ${m.ruleId || "(parse)"}${m.severity === 1 ? "（warning）" : ""} ${String(m.message || "").replace(/\s+/g, " ").trim()}`)
    .join("\n");
  return items + (msgs.length > MAX_ITEMS ? `\n- ……還有 ${msgs.length - MAX_ITEMS} 條` : "");
}

function reasonText(file, root, mine, other) {
  const rel = path.relative(root, file).replace(/\\/g, "/") || path.basename(file);
  const parts = [`${lib.TAG} 剛改的 ${rel} 沒過專案的 ESLint。`];
  if (mine.length) {
    parts.push(`這次改到的行：\n${listItems(mine)}\n照錯誤訊息修根本原因，不要用 eslint-disable 或註解繞過（真的要停用，先問用戶）。`);
  }
  if (other.length) {
    parts.push(
      `其他行（多半是原本就有的；同一條這個對話只提一次）：\n${listItems(other)}\n` +
        "是這次改動牽動的（例如刪掉用法後 import 沒用到）就一起修；原本就有的照範圍三問處理，不要順手修。"
    );
  }
  parts.push("這是改檔後自動跑的檢查，不用另外回報。");
  return parts.join("\n");
}

function check(file, root, cfg, toolName, input, sid) {
  const s = settings(cfg);
  if (!s.enabled) return null;
  if (!file || !LINT_EXT_RE.test(file)) return null;
  const abs = path.resolve(root, file);
  if (!isInside(abs, root) || /[\\/]node_modules[\\/]/.test(abs) || !fs.existsSync(abs)) return null;
  const dir = findConfigDir(abs, root);
  if (!dir) return null;
  const bin = findEslintBin(dir);
  if (!bin) return null;
  const r = spawnSync(process.execPath, [bin, "--format", "json", abs], {
    cwd: dir,
    encoding: "utf8",
    timeout: s.timeoutMs,
    maxBuffer: 16 << 20,
    windowsHide: true,
  });
  if (r.error || (r.status !== 0 && r.status !== 1)) return null;
  let json;
  try {
    json = JSON.parse(r.stdout);
  } catch (_) {
    return null;
  }
  const msgs = pickMessages(json, s.warnings);
  if (!msgs.length) return null;
  let ranges = null;
  try {
    ranges = changedRanges(toolName, input, fs.readFileSync(abs, "utf8"));
  } catch (_) {}
  const mine = msgs.filter((m) => inRanges(m.line || 0, ranges));
  const seen = loadSeen(sid);
  const key = path.relative(root, abs).replace(/\\/g, "/").toLowerCase();
  const had = Array.isArray(seen[key]) ? seen[key] : [];
  const other = msgs.filter((m) => !inRanges(m.line || 0, ranges) && !had.includes(sig(m)));
  if (!mine.length && !other.length) return null;
  if (other.length) {
    seen[key] = Array.from(new Set(had.concat(other.map(sig)))).slice(-200);
    try {
      saveSeen(sid, seen);
    } catch (_) {}
  }
  return { decision: "block", reason: reasonText(abs, root, mine, other) };
}

async function main() {
  const data = await lib.readStdinJson();
  if (!data || data.hook_event_name !== "PostToolUse") return;
  if (!/^(Edit|Write|MultiEdit)$/.test(String(data.tool_name || ""))) return;
  const file = data.tool_input && data.tool_input.file_path;
  const root = lib.projectRoot();
  const cfg = lib.loadConfig(root);
  const out = check(String(file || ""), root, cfg, String(data.tool_name), data.tool_input || {}, data.session_id);
  if (out) await lib.emit(JSON.stringify(out));
}

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch(() => process.exit(0));
}

module.exports = { findConfigDir, findEslintBin, pickMessages, settings, changedRanges, check };
