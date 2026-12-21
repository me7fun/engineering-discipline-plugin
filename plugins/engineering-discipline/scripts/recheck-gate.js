/**
 * recheck-gate.js — Stop hook：总帐出现「舊問題重開」却没写检查去向，就挡一次
 *
 * 规则三「纠正变检查」原本只有开场注入的文字。同一个问题又出现＝文字规则没挡住它，这时最该想的是
 * 能不能做成自动检查（lint、测试、hook）。这支 hook 把这一步变成看得到的纪录：
 *
 *   范围：本轮（最后一则用户输入之后）主对话写过的进度档（.claude/state/ 第一层的 .md，todo／away／ledger-stats 除外）。
 *   总帐段：标题是 總帳／总帐／总账／總賬（# ～ ######）的那一段，到下一个同级或更高级的标题为止。
 *   要查的列：总帐段里含「舊問題重開」或「旧问题重开」的每一行。
 *   算写了去向：同一行含「檢查：」「检查：」（例「→ 檢查：C1 禁止 setTimeout 補時序」）或「不做檢查」「不做检查」（附理由）。
 *   没写去向的列 → decision:block 一次，请 Claude 在那一行尾补上去向：能做成检查就编 C 号向用户提案（加检查要用户当次同意），
 *   做不成就写「不做檢查：<理由>」。
 *
 * 同一个对话、同一个进度档的同一行（以内容比对）只提醒一次；stop_hook_active 时放行。
 * 设定 recheckGate: false 关掉。任何例外一律放行（不输出、exit 0）。
 */

"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const lib = require("./lib");
const H = require("./handoff-lib");

const LEDGER_HEAD_RE = /^(#{1,6})\s*(總帳|总帐|总账|總賬)/;
const HEAD_RE = /^(#{1,6})\s/;
const REOPEN_RE = /舊問題重開|旧问题重开/;
const HANDLED_RE = /檢查[:：]|检查[:：]|不做檢查|不做检查/;

/** 本轮主对话写过的进度档（去重、照出现顺序） */
function turnProgressFiles(turn) {
  const files = [];
  for (const content of turn.assistant) {
    for (const b of content) {
      if (!b || b.type !== "tool_use" || !/^(Edit|Write|MultiEdit)$/.test(b.name)) continue;
      const p = b.input && b.input.file_path;
      if (H.isHandoffPath(p) && !files.includes(String(p))) files.push(String(p));
    }
  }
  return files;
}

/** 总帐段里「舊問題重開」却没写去向的行（去掉行尾空白）；程式码区块里的行不算 */
function unhandledRows(text) {
  const lines = String(text || "").split(/\r?\n/);
  const out = [];
  let level = 0; // 0＝不在总帐段
  let fence = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) {
      fence = !fence;
      continue;
    }
    if (fence) continue;
    const lh = LEDGER_HEAD_RE.exec(line);
    if (lh) {
      level = lh[1].length;
      continue;
    }
    const h = HEAD_RE.exec(line);
    if (h && level && h[1].length <= level) level = 0;
    if (!level) continue;
    if (REOPEN_RE.test(line) && !HANDLED_RE.test(line)) out.push(line.replace(/\s+$/, ""));
  }
  return out;
}

function stateFile(sid) {
  const id = String(sid || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 80);
  return id ? path.join(os.homedir(), ".claude", "engineering-discipline", "recheck-gate", id + ".json") : "";
}

function loadSeen(sid) {
  try {
    const v = JSON.parse(fs.readFileSync(stateFile(sid), "utf8"));
    return Array.isArray(v.seen) ? v.seen : [];
  } catch (_) {
    return [];
  }
}

function saveSeen(sid, seen, now) {
  const f = stateFile(sid);
  if (!f) return;
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ seen: seen.slice(-200) }));
  try {
    for (const name of fs.readdirSync(path.dirname(f))) {
      const p = path.join(path.dirname(f), name);
      if (now - fs.statSync(p).mtimeMs > 7 * 24 * 3600 * 1000) fs.unlinkSync(p);
    }
  } catch (_) {}
}

function key(file, row) {
  const base = path.basename(String(file).replace(/\\/g, "/")).toLowerCase();
  return crypto.createHash("sha1").update(base + "\n" + row.trim()).digest("hex").slice(0, 16);
}

function clip(s, n) {
  return s.length > n ? s.slice(0, n) + "…" : s;
}

function reasonText(found) {
  const list = found.map((f) => `- ${path.basename(f.file)}：${clip(f.row.trim(), 160)}`).join("\n");
  return (
    `${lib.TAG} 總帳有標「舊問題重開」的列還沒寫檢查去向：\n${list}\n` +
    "同一個問題又出現，表示文字規則沒擋住它。照「糾正變檢查」先想能不能做成自動檢查（lint 規則、測試、hook）：" +
    "能 → 在那一列尾補「→ 檢查：C<號> <要加什麼、擋什麼>」，並向用戶提案（C 編號只增不重用；加任何檢查都要用戶當次同意，同意前不動手；" +
    "錯誤訊息要寫清楚原因與正確做法）；做不成 → 補「→ 不做檢查：<理由>」，這種才照原本流程提案進知識庫。" +
    "補完不用另外回報這次提醒，照原本要說的話結束這一輪（有 C 提案就一起列出來）。"
  );
}

function onStop(data, now) {
  if (data.stop_hook_active) return null;
  const turn = lib.readTurn(data.transcript_path);
  if (!turn.found) return null;
  const files = turnProgressFiles(turn);
  if (!files.length) return null;
  const seen = loadSeen(data.session_id);
  const found = [];
  for (const file of files) {
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (_) {
      continue; // 删掉了（结案）或读不到：不管
    }
    for (const row of unhandledRows(text)) {
      const k = key(file, row);
      if (seen.includes(k)) continue;
      seen.push(k);
      found.push({ file, row });
    }
  }
  if (!found.length) return null;
  try {
    saveSeen(data.session_id, seen, now);
  } catch (_) {}
  return { decision: "block", reason: reasonText(found) };
}

async function main() {
  const data = await lib.readStdinJson();
  if (!data || data.agent_id || data.hook_event_name !== "Stop") return;
  if (!data.transcript_path || !fs.existsSync(data.transcript_path)) return;
  const cfg = lib.loadConfig(lib.projectRoot());
  if (cfg.recheckGate === false) return;
  const out = onStop(data, Date.now());
  if (out) await lib.emit(JSON.stringify(out));
}

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch(() => process.exit(0));
}

module.exports = { turnProgressFiles, unhandledRows, onStop };
