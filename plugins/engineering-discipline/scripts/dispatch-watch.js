#!/usr/bin/env node
/**
 * dispatch-watch.js — 调度对话在背景跑：盯着几个「应该在做事」的背景对话，任何一个停下来就结束，印出状况
 *
 * 用法（调度对话用 Bash 的背景执行跑，结束时会收到通知）：
 *   node dispatch-watch.js P5=<对话编号> P6=<对话编号>:parked ... [--every 秒] [--max-minutes 60] [--grace 20]
 *   node dispatch-watch.js --config        印出最终的 dispatch 设定（maxParallel、pollSeconds）
 *
 *   每 --every 秒（预设读设定 dispatch.pollSeconds，30；最少 5）跑一次 `claude agents --json --all`。
 *   「在做事」＝status busy 或 state working。盯着的对话只要不在做事（停下来、等人、失败、从清单消失），
 *   而且之前看过它在做事、或开始盯已经超过 --grace 秒（预设 20，给刚派出／刚转过讯息的对话时间动起来），就结束，exit 0。
 *   所以一开始就已经停下来的、在两次查询之间做完又停下来的，都不会漏。
 *   停下来等用户的（等你、卡住、卡在视窗）加 :parked：不套缓冲时间。拿它「上次被看到的样子」（状态、总表那一行）当基准，
 *   之后看到它在做事、或样子变了（例如用户 attach 回答后它很快做完、总表改成完成、失败、被删）就报
 *   （用户 attach 进去回答或用手机按掉视窗之后，它会接着做，做完调度对话才收得到）。
 *   基准存在 <专案>/.claude/state/dispatch-watch[.<纪录名>].json，每个 watcher 结束时写入，下一个 watcher 接着比——
 *   两个 watcher 之间（调度对话在处理、问用户的空档）发生的变化也不会漏。档里没有它的基准时用第一次查询的样子，
 *   这时已经失败、被停掉、不在清单上的直接报。总表那一行读到空的（别的对话正在写总表）当成「不知道」，不拿来比。
 *   超过 --max-minutes（预设 60）没有变化（盯着的还在做事、:parked 的还停着）：exit 2，印目前状态（调度对话再开一个继续盯）。
 *   `claude` 跑不出来：连续 3 次就 exit 3（找不到执行档会直接说）。
 *   同一个调度对话同时只留一个 watcher：开始时把自己的标记写进 .claude/state/dispatch-watch[.<纪录名>].owner，
 *   每轮查询前、报告前看一眼，被新开的 watcher 换掉了就安静结束，exit 4（调度对话压缩后照交接重开一个，旧的就不会重复报）。
 *   --record <调度纪录档名>：一个调度对话一组档（owner 与基准档），同一个专案有好几个调度对话时各盯各的。
 *
 * 输出（stdout，一段一个停下来的对话）：编号、名称、状态、白话判读；总表里那一项的那一行（判断完成／等你／卡住以它为准）；
 * 以及 `claude logs` 去掉终端控制码后的最后约 1200 字（只给人看，终端画面的最后几行常是输入框，不拿来判断）。
 *
 * 编号比对：完全相同，或至少 8 码的开头相符（`claude agents` 给的是 8 码）；不用名称，名称可能重复。
 * 不动对话：只跑 `claude agents --json --all` 与 `claude logs`，不停、不删任何对话；只写自己的基准档与 owner 档（.claude/state/dispatch-watch[.<纪录名>].json／.owner）。
 * 测试用：环境变数 CLAUDE_BIN 可以换掉 claude 执行档；DISPATCH_WATCH_SLEEP_MS 可以缩短每轮间隔。
 */

"use strict";

const fs = require("fs");
const { spawnSync } = require("child_process");
const lib = require("./lib");

const BIN = process.env.CLAUDE_BIN || "claude";
const ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
const ITEM_RE = /^[PX]\d+(?:-\d+)?$/;

/** --record 的值 → 档名用的名称：取档名（去掉路径与 .md），保留各国文字、数字、_ 与 -；洗完是空的就用原字串的短 hash */
function recordName(v) {
  const raw = String(v || "").trim();
  if (!raw) return "";
  const base = raw.replace(/\\/g, "/").split("/").pop().replace(/\.md$/i, "").normalize("NFC");
  const clean = base.replace(/[^\p{L}\p{M}\p{N}_-]/gu, "").slice(0, 60);
  return clean || "h" + require("crypto").createHash("sha1").update(base).digest("hex").slice(0, 10);
}

function parseArgs(argv, cfg) {
  const watch = []; // { item, id }
  let every = (cfg && cfg.dispatch && cfg.dispatch.pollSeconds) || 30;
  let maxMinutes = 60;
  let grace = 20;
  let config = false;
  let record = "";
  const num = (v, d) => (v != null && v !== "" && Number.isFinite(Number(v)) ? Number(v) : d);
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i] || "");
    if (a === "--every") every = num(argv[++i], every);
    else if (a === "--max-minutes") maxMinutes = num(argv[++i], maxMinutes);
    else if (a === "--grace") grace = num(argv[++i], grace);
    else if (a === "--config") config = true;
    else if (a === "--record") record = recordName(argv[++i]);
    else if (!a.startsWith("--")) {
      const m = /^([PXpx]\d+(?:-\d+)?)=(.+)$/.exec(a);
      const item = m ? m[1].toUpperCase() : "";
      let id = m ? m[2] : a;
      const parked = /:parked$/i.test(id);
      if (parked) id = id.replace(/:parked$/i, "");
      if (ID_RE.test(id) && (!item || ITEM_RE.test(item))) watch.push({ item, id, parked }); // 只收编号字元，不会被当成指令
    }
  }
  if (every < 5) every = 5;
  if (maxMinutes <= 0) maxMinutes = 60;
  if (grace < 0) grace = 0;
  return { watch, every, maxMinutes, grace, config, record };
}

let lastError = "";
function run(args) {
  const r = spawnSync(BIN, args, { encoding: "utf8", timeout: 20000, windowsHide: true, maxBuffer: 8 << 20, shell: process.platform === "win32" });
  if (r.error) {
    lastError = r.error.code === "ENOENT" ? "找不到 claude 指令（PATH 裡沒有）" : String(r.error.message || r.error);
    return null;
  }
  if (r.status !== 0) {
    lastError = (r.stderr || "").trim().slice(0, 200) || `結束碼 ${r.status}`;
    return null;
  }
  return r.stdout || "";
}

/** `claude agents --json --all` → 阵列；读不到回 null */
function listSessions() {
  const out = run(["agents", "--json", "--all"]);
  if (out == null) return null;
  try {
    const v = JSON.parse(out);
    if (Array.isArray(v)) return v;
    if (v && Array.isArray(v.sessions)) return v.sessions;
    lastError = "claude agents --json 的格式看不懂";
    return null;
  } catch (_) {
    lastError = "claude agents --json 的輸出不是 JSON";
    return null;
  }
}

function find(list, id) {
  const want = String(id).toLowerCase();
  return list.find((s) => {
    const sid = String((s && (s.id || s.sessionId)) || "").toLowerCase();
    if (!sid) return false;
    if (sid === want) return true;
    return (want.length >= 8 && sid.startsWith(want)) || (sid.length >= 8 && want.startsWith(sid));
  });
}

function snap(s) {
  if (!s) return { status: "（不在清單上）", state: "", waitingFor: "", name: "" };
  return { status: String(s.status || ""), state: String(s.state || ""), waitingFor: String(s.waitingFor || ""), name: String(s.name || "") };
}

function working(sn) {
  return sn.status === "busy" || sn.state === "working";
}

function fmt(s) {
  return [s.status, s.state, s.waitingFor].filter(Boolean).join(" / ") || "（無）";
}

/** 白话判读 */
function meaning(s) {
  if (s.status === "（不在清單上）") return "不在清單上（編號錯了，或被停掉、刪掉）";
  if (s.state === "failed") return "失敗了：看 log 找原因";
  if (s.state === "stopped") return "被停掉了";
  if (s.status === "waiting")
    return "卡在等人親手操作（視窗、權限）：轉訊息沒用，請用戶 claude attach 進去，或用手機的 Claude app 回覆";
  if (s.state === "done" || s.state === "completed") return "做完了：看總表那一行";
  if (s.status === "idle") return "停下來了：看總表那一行是完成、等你還是卡住";
  return "不在做事了：看總表那一行";
}

// 终端控制码：OSC、DCS/PM/APC/SOS、CSI（含 ? > < 参数）、两字元的 ESC 序列；之后再去掉其他 C0 控制字元
const ANSI = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|[P^_X][^\x1b]*\x1b\\|\[[0-?]*[ -/]*[@-~]|[ -/]*[0-~])/g;
const C0 = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

function cleanLog(text) {
  return String(text)
    .replace(ANSI, "")
    .replace(/\r\n?/g, "\n")
    .replace(C0, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function logTail(id) {
  const out = run(["logs", id]);
  if (out == null) return "（讀不到 log）";
  const clean = cleanLog(out);
  return clean.length > 1200 ? "…" + clean.slice(-1200) : clean;
}

/** 总表里那一项的那一行（原文）；没有总表或找不到回 "" */
function overviewRow(item) {
  if (!item) return "";
  try {
    const file = lib.findOverview();
    if (!file) return "";
    const re = new RegExp("^\\s*\\|\\s*" + item + "\\s*\\|", "i");
    return fs.readFileSync(file, "utf8").split(/\r?\n/).find((l) => re.test(l)) || "";
  } catch (_) {
    return "";
  }
}

function report(stopped) {
  return stopped
    .map(({ item, id, sn }) => {
      const head = `■ ${item ? item + "（" + id + (sn.name ? "，" + sn.name : "") + "）" : id}：${fmt(sn)}`;
      const row = overviewRow(item);
      const lines = [head, `  ${meaning(sn)}`];
      lines.push(row ? `  總表那一行：${row.trim()}` : item ? "  總表裡找不到這一項的那一行" : "  （沒有給工項編號，看不到總表那一行）");
      lines.push("  log 最後一段（只給人看）：", logTail(id).replace(/^/gm, "    "));
      return lines.join("\n");
    })
    .join("\n\n");
}

/** :parked 的对话拿来比对「有没有变」的样子：状态＋总表那一行 */
function parkedKey(w, sn) {
  return { st: [sn.status, sn.state, sn.waitingFor].join(" / "), row: overviewRow(w.item).trim() };
}

/** 样子有没有变：状态不同就算；总表那一行两边都读得到而且不同才算（读到空的当「不知道」） */
function changed(a, b) {
  if (!a || !b) return false;
  if (a.st !== b.st) return true;
  return !!a.row && !!b.row && a.row !== b.row;
}

// 一个调度对话一组档（--record 调度纪录档名）：同一个专案有两个调度对话时，各盯各的，不互相踢掉、不互删基准
let RECORD = "";
function stateName(ext) {
  return "dispatch-watch" + (RECORD ? "." + RECORD : "") + ext;
}

function baselineFile() {
  return require("path").join(lib.projectRoot(), ".claude", "state", stateName(".json"));
}

function ownerFile() {
  return require("path").join(lib.projectRoot(), ".claude", "state", stateName(".owner"));
}

/** 写下自己是现在的 watcher；写不进去回 ""（不做单一检查，照常盯） */
function claimOwner() {
  const token = process.pid + "-" + Date.now();
  try {
    const f = ownerFile();
    fs.mkdirSync(require("path").dirname(f), { recursive: true });
    fs.writeFileSync(f, token);
    return token;
  } catch (_) {
    return "";
  }
}

/** 被新开的 watcher 换掉了吗（读不到档不算） */
function replaced(token) {
  if (!token) return false;
  try {
    const cur = fs.readFileSync(ownerFile(), "utf8").trim();
    return !!cur && cur !== token;
  } catch (_) {
    return false;
  }
}

function loadBaselines() {
  // 带 --record 的档还没有时，读旧版共用的 dispatch-watch.json（升级当下不漏一次）
  const files = [baselineFile()];
  if (RECORD) files.push(require("path").join(lib.projectRoot(), ".claude", "state", "dispatch-watch.json"));
  for (const f of files) {
    try {
      const v = JSON.parse(fs.readFileSync(f, "utf8"));
      if (v && typeof v === "object") return v;
    } catch (_) {}
  }
  return {};
}

/** 存这次盯的每一个对话最后的样子；只留这次有列的（没列的已经完成或不盯了） */
function saveBaselines(watch, keys) {
  try {
    const out = {};
    for (const w of watch) if (keys[w.id]) out[w.id] = keys[w.id];
    const file = baselineFile();
    fs.mkdirSync(require("path").dirname(file), { recursive: true });
    const tmp = file + "." + process.pid + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(out, null, 1));
    fs.renameSync(tmp, file);
  } catch (_) {}
}

const GONE = (sn) => sn.status === "（不在清單上）" || sn.state === "failed" || sn.state === "stopped";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  let cfg = null;
  try {
    cfg = lib.loadConfig(lib.projectRoot());
  } catch (_) {}
  const { watch, every, maxMinutes, grace, config, record } = parseArgs(process.argv.slice(2), cfg);
  RECORD = record;
  if (config) {
    console.log(JSON.stringify((cfg && cfg.dispatch) || lib.DEFAULT_CONFIG.dispatch));
    return 0;
  }
  if (!watch.length) {
    console.log("用法：node dispatch-watch.js P5=<對話編號> [...] [--record <調度紀錄檔名>] [--every 秒] [--max-minutes 60] [--grace 20]　或　--config");
    return 1;
  }
  const start = Date.now();
  const deadline = start + maxMinutes * 60000;
  const token = claimOwner();
  const sawBusy = {};
  const saved = loadBaselines();
  const baseline = {}; // :parked 的基准：上一个 watcher 存的，没有就用第一次查询的
  for (const w of watch) if (w.parked && saved[w.id] && typeof saved[w.id] === "object") baseline[w.id] = saved[w.id];
  const keys = {}; // 每个对话最后的样子（结束时存档）
  let fails = 0;
  const last = {};
  for (;;) {
    if (replaced(token)) {
      console.log("另一個 dispatch-watch 已經接手，這個結束（不用處理）。");
      return 4;
    }
    const list = listSessions();
    if (!list) {
      if (++fails >= 3) {
        console.log("`claude agents --json --all` 連續 3 次跑不出來：" + lastError);
        return 3;
      }
    } else {
      fails = 0;
      const elapsed = (Date.now() - start) / 1000;
      const stopped = [];
      for (const w of watch) {
        const sn = snap(find(list, w.id));
        last[w.id] = sn;
        const key = parkedKey(w, sn);
        if (!key.row) key.row = (keys[w.id] && keys[w.id].row) || (baseline[w.id] && baseline[w.id].row) || ""; // 读到空的：沿用上次读到的（含存档的基准）
        keys[w.id] = key;
        if (working(sn)) sawBusy[w.id] = true;
        else if (sawBusy[w.id] || (!w.parked && elapsed >= grace)) stopped.push({ item: w.item, id: w.id, sn });
        else if (w.parked) {
          if (baseline[w.id] && !baseline[w.id].row && key.row) baseline[w.id].row = key.row; // 基准那时总表那一行读到空的：这次读到了就补上
          if (!baseline[w.id]) {
            baseline[w.id] = key;
            if (GONE(sn)) stopped.push({ item: w.item, id: w.id, sn }); // 没有基准、一看就已经失败／停掉／不见
          } else if (changed(baseline[w.id], key)) stopped.push({ item: w.item, id: w.id, sn });
        }
      }
      if (stopped.length) {
        const text = report(stopped); // 先组好（要跑 claude logs，可能要几秒），再确认没被换掉
        if (replaced(token)) {
          // 查询或组报告途中被新的 watcher 换掉：不存、不报，交给新的报（不然同一件事报两次）
          console.log("另一個 dispatch-watch 已經接手，這個結束（不用處理）。");
          return 4;
        }
        saveBaselines(watch, keys);
        console.log(text);
        return 0;
      }
    }
    if (Date.now() >= deadline) {
      if (replaced(token)) {
        console.log("另一個 dispatch-watch 已經接手，這個結束（不用處理）。");
        return 4;
      }
      const busy = watch.filter((w) => !w.parked);
      const parked = watch.filter((w) => w.parked);
      saveBaselines(watch, keys);
      const show = (ws, row) =>
        ws
          .map((w) => `${w.item || w.id} ${last[w.id] ? fmt(last[w.id]) : "?"}` + (row && keys[w.id] && keys[w.id].row ? `（總表：${keys[w.id].row}）` : ""))
          .join("；");
      const parts = [`盯了 ${maxMinutes} 分鐘，沒有變化。`];
      if (busy.length) parts.push(`還在做事：${show(busy)}。`);
      if (parked.length) parts.push(`仍停著等用戶（:parked）：${show(parked, true)}。`);
      console.log(parts.join(""));
      return 2;
    }
    await sleep(Number(process.env.DISPATCH_WATCH_SLEEP_MS) > 0 ? Number(process.env.DISPATCH_WATCH_SLEEP_MS) : every * 1000); // 環境變數只給測試用
  }
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code || 0),
    (e) => {
      console.log("dispatch-watch 出錯：" + (e && e.message));
      process.exit(3);
    }
  );
}

module.exports = { recordName, parseArgs, find, snap, working, meaning, cleanLog, ANSI };
