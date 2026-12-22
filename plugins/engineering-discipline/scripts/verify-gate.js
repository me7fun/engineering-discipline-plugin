/**
 * verify-gate.js — Stop hook：程式码有变，收工前自动跑型别检查与专案的测试指令；没过就挡下，把失败讯息交给 Claude
 *
 * CLAUDE.md 写「改完要跑测试」只是一条指示，会被跳过；这支 hook 让它一定会跑。
 *
 *   有没有变：用 git 看，不看对话纪录——子代理改的、用 sed 之类 shell 指令改的也看得到。
 *     指纹＝HEAD＋目前所有「有变动的程式档」（git status，含未追踪）的路径与内容。开场（SessionStart）记一次基准；
 *     收工时指纹跟上次判过的不同，而且差在程式档（内容变了，或新 commit 动到程式档），才跑。
 *     程式档：ts／tsx／mts／cts／js／jsx／mjs／cjs／vue／cs。不是 git 专案就什么都不做。
 *   专案类型（自动判断）：
 *     Unity（有 ProjectSettings/ProjectVersion.txt）：编辑器开着同一个专案时命令列开不起来（batchmode 会失败），
 *       产生的 .csproj 也写死 Unity 自己的编译器路径，dotnet build 不可靠——所以没设 verify.command 就不跑，
 *       第一次碰到时用 systemMessage 跟用户说一次（每个专案只说一次），不挡。设了 command 就照跑。
 *     Cocos Creator（package.json 有 creator 栏位）：跑 tsc；专案没装 typescript 时第一次跟用户说一次怎么装，不挡。
 *   跑什么（照顺序）：
 *     1. 型别检查：专案根有 tsconfig.json、而且专案自己装了 typescript → node <tsc> --noEmit -p tsconfig.json。
 *        错误分两类：落在有变动的档案里的每次都报；其他档案的（多半原本就有，也可能是这次牵动的）同一个对话同一条只报一次。
 *        没装 typescript、tsconfig 本身坏掉（输出读不出错误行）都跳过。
 *     2. 测试指令：设定 verify.command（例 "npm test --silent"）才跑；exit 0 算过，否则附输出最后一段。
 *        不自动猜 package.json 的 test：npm init 预设的 test 永远失败，有的是 watch 模式不会结束。
 *   挡下：decision:block＋原因（错误行、测试输出尾段）。同一个指纹只判一次：没改东西再收工就放行（可能是在问用户）；
 *         改了再收工会重跑。同一轮连续挡 3 次就放行，避免卡死。
 *
 * 设定 verify: false 关掉；或 { enabled, typecheck, command, timeoutMs }。任何例外一律放行（不输出、exit 0）。
 */

"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawnSync } = require("child_process");
const lib = require("./lib");

const CODE_RE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|vue|cs)$/i;
const MAX_ITEMS = 10;
const MAX_BLOCKS = 3;
const TAIL_CHARS = 3000;

function settings(cfg) {
  const v = cfg.verify;
  const out = { enabled: true, typecheck: true, command: "", timeoutMs: 180000 };
  if (v === false) out.enabled = false;
  else if (v && typeof v === "object") {
    if (typeof v.enabled === "boolean") out.enabled = v.enabled;
    if (typeof v.typecheck === "boolean") out.typecheck = v.typecheck;
    if (typeof v.command === "string") out.command = v.command.trim();
    if (Number.isInteger(v.timeoutMs) && v.timeoutMs >= 5000) out.timeoutMs = v.timeoutMs;
  }
  return out;
}

function git(root, args) {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8", timeout: 10000, maxBuffer: 32 << 20, windowsHide: true });
  return r.status === 0 ? r.stdout : null;
}

/** 目前有变动的程式档（相对路径，正斜线）；不是 git 回 null */
function changedCodeFiles(root) {
  const out = git(root, ["status", "--porcelain=v1", "-uall", "-z"]);
  if (out === null) return null;
  const files = [];
  const parts = out.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!p) continue;
    const st = p.slice(0, 2);
    const file = p.slice(3);
    if (st[0] === "R" || st[0] === "C") i++; // 改名的下一段是旧路径
    if (CODE_RE.test(file)) files.push(file.replace(/\\/g, "/"));
  }
  return files.sort();
}

function head(root) {
  const h = git(root, ["rev-parse", "HEAD"]);
  return h ? h.trim() : "none";
}

function contentHash(root, files) {
  const h = crypto.createHash("sha1");
  for (const f of files) {
    h.update(f + "\0");
    try {
      h.update(fs.readFileSync(path.join(root, f)));
    } catch (_) {
      h.update("(deleted)");
    }
    h.update("\0");
  }
  return h.digest("hex").slice(0, 16);
}

function snapshot(root) {
  const files = changedCodeFiles(root);
  if (files === null) return null;
  return { head: head(root), hash: contentHash(root, files), files };
}

/** 两个 HEAD 之间的 commit 有没有动到程式档；查不到当作有 */
function commitsTouchCode(root, from, to) {
  if (from === to) return false;
  if (from === "none" || to === "none") return true;
  const out = git(root, ["diff", "--name-only", from, to]);
  if (out === null) return true;
  return out.split(/\r?\n/).some((f) => CODE_RE.test(f));
}

function stateFile(sid) {
  const id = String(sid || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 80);
  return id ? path.join(os.homedir(), ".claude", "engineering-discipline", "verify-gate", id + ".json") : "";
}

function loadState(sid) {
  try {
    const v = JSON.parse(fs.readFileSync(stateFile(sid), "utf8"));
    return v && typeof v === "object" ? v : {};
  } catch (_) {
    return {};
  }
}

function saveState(sid, st) {
  const f = stateFile(sid);
  if (!f) return;
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(st));
  const now = Date.now();
  try {
    for (const name of fs.readdirSync(path.dirname(f))) {
      const p = path.join(path.dirname(f), name);
      if (now - fs.statSync(p).mtimeMs > 7 * 24 * 3600 * 1000) fs.unlinkSync(p);
    }
  } catch (_) {}
}

/** 从 dir 往上找 node_modules/<name>/package.json（只找专案自己装的，不用全域安装的版本） */
function findLocalPkg(dir, name) {
  let d = path.resolve(dir);
  for (;;) {
    const p = path.join(d, "node_modules", name, "package.json");
    if (fs.existsSync(p)) return p;
    const up = path.dirname(d);
    if (up === d) return "";
    d = up;
  }
}

function findTsc(root) {
  if (!fs.existsSync(path.join(root, "tsconfig.json"))) return "";
  try {
    const pkgPath = findLocalPkg(root, "typescript");
    if (!pkgPath) return "";
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    const rel = typeof pkg.bin === "string" ? pkg.bin : pkg.bin && pkg.bin.tsc;
    const bin = rel ? path.join(path.dirname(pkgPath), rel) : "";
    return bin && fs.existsSync(bin) ? bin : "";
  } catch (_) {
    return "";
  }
}

const TSC_LINE_RE = /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$/;

/** tsc 输出 → [{file, line, col, code, msg}]；file 是相对专案根的正斜线路径 */
function parseTsc(out, root) {
  const errs = [];
  for (const line of String(out || "").split(/\r?\n/)) {
    const m = TSC_LINE_RE.exec(line.trim());
    if (!m) continue;
    const abs = path.resolve(root, m[1]);
    errs.push({ file: path.relative(root, abs).replace(/\\/g, "/"), line: +m[2], col: +m[3], code: m[4], msg: m[5] });
  }
  return errs;
}

function sig(e) {
  return crypto.createHash("sha1").update([e.file, e.code, e.msg].join("\n")).digest("hex").slice(0, 12);
}

function runTypecheck(root, s) {
  const tsc = findTsc(root);
  if (!tsc) return null;
  const r = spawnSync(process.execPath, [tsc, "--noEmit", "--pretty", "false", "-p", "tsconfig.json"], {
    cwd: root,
    encoding: "utf8",
    timeout: s.timeoutMs,
    maxBuffer: 32 << 20,
    windowsHide: true,
  });
  if (r.error) return null;
  if (r.status === 0) return [];
  const errs = parseTsc((r.stdout || "") + "\n" + (r.stderr || ""), root);
  return errs.length ? errs : null;
}

function runCommand(root, s) {
  if (!s.command) return null;
  const r = spawnSync(s.command, { cwd: root, shell: true, encoding: "utf8", timeout: s.timeoutMs, maxBuffer: 32 << 20, windowsHide: true });
  if (r.error && r.error.code === "ETIMEDOUT") return { ok: false, tail: `（超過 ${Math.round(s.timeoutMs / 1000)} 秒沒跑完，被停掉）` };
  if (r.error) return null;
  if (r.status === 0) return { ok: true };
  const all = ((r.stdout || "") + "\n" + (r.stderr || "")).trim();
  return { ok: false, code: r.status, tail: all.length > TAIL_CHARS ? "…" + all.slice(-TAIL_CHARS) : all };
}

function list(errs) {
  const items = errs
    .slice(0, MAX_ITEMS)
    .map((e) => `- ${e.file}:${e.line}:${e.col} ${e.code} ${e.msg}`)
    .join("\n");
  return items + (errs.length > MAX_ITEMS ? `\n- ……還有 ${errs.length - MAX_ITEMS} 條` : "");
}

/** "unity"／"cocos"／"" */
function projectType(root) {
  if (fs.existsSync(path.join(root, "ProjectSettings", "ProjectVersion.txt"))) return "unity";
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    if (pkg && typeof pkg === "object" && pkg.creator) return "cocos";
  } catch (_) {}
  return "";
}

/** 每个专案只说一次的提示：说过回 false */
function notifyOnce(root, key) {
  const id = crypto.createHash("sha1").update(path.resolve(root).toLowerCase() + "\n" + key).digest("hex").slice(0, 16);
  const f = path.join(os.homedir(), ".claude", "engineering-discipline", "verify-gate", "notified-" + id);
  if (fs.existsSync(f)) return false;
  try {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, new Date().toISOString());
  } catch (_) {}
  return true;
}

const UNITY_MSG =
  `${lib.TAG} 這是 Unity 專案：收工前自動驗證（verify-gate）不會跑。編輯器開著同一個專案時命令列的 Unity 開不起來，` +
  "Unity 產生的 .csproj 也不適合用 dotnet build 編譯，目前沒有可靠的自動檢查。之後有能在命令列跑完的檢查，" +
  "寫進 .claude/engineering-discipline.config.json 的 verify.command 就會照跑。（這則每個專案只出現一次）";

const COCOS_NO_TS_MSG =
  `${lib.TAG} 這是 Cocos Creator 專案，但專案的 node_modules 裡沒有 typescript，收工前的型別檢查（tsc --noEmit）會跳過。` +
  "要用的話在專案根目錄執行 npm i -D typescript，再請 Claude 跑一次 tsc --noEmit 確認跑得起來。（這則每個專案只出現一次）";

function onStop(data, root, cfg) {
  const s = settings(cfg);
  if (!s.enabled) return null;
  const snap = snapshot(root);
  if (!snap) return null;
  const st = loadState(data.session_id);
  if (data.stop_hook_active && (st.blocks || 0) >= MAX_BLOCKS) {
    st.blocks = 0;
    saveState(data.session_id, st);
    return null;
  }
  const prev = st.fp; // { head, hash }
  const changed = prev
    ? snap.hash !== prev.hash || commitsTouchCode(root, prev.head, snap.head)
    : snap.files.length > 0; // 没有基准（对话中途才更新 plugin）：有未 commit 的程式变动就跑
  if (!changed) {
    if (prev && prev.head !== snap.head) {
      st.fp = { head: snap.head, hash: snap.hash };
      saveState(data.session_id, st);
    }
    return null;
  }

  const type = projectType(root);
  if (type === "unity" && !s.command) {
    st.fp = { head: snap.head, hash: snap.hash };
    saveState(data.session_id, st);
    return notifyOnce(root, "unity") ? { systemMessage: UNITY_MSG } : null;
  }
  let notice = "";
  if (type === "cocos" && s.typecheck && fs.existsSync(path.join(root, "tsconfig.json")) && !findLocalPkg(root, "typescript") && notifyOnce(root, "cocos-no-ts")) notice = COCOS_NO_TS_MSG;

  const parts = [];
  const changedSet = new Set(snap.files.map((f) => f.toLowerCase()));
  const seen = Array.isArray(st.seen) ? st.seen : [];
  if (s.typecheck) {
    const errs = runTypecheck(root, s);
    if (errs && errs.length) {
      const mine = errs.filter((e) => changedSet.has(e.file.toLowerCase()));
      const other = errs.filter((e) => !changedSet.has(e.file.toLowerCase()) && !seen.includes(sig(e)));
      for (const e of other) seen.push(sig(e));
      if (mine.length) parts.push(`型別檢查（tsc --noEmit）在有變動的檔案裡有錯：\n${list(mine)}`);
      if (other.length) {
        parts.push(
          `型別檢查在其他檔案有錯（多半是原本就有的；同一條這個對話只提一次）：\n${list(other)}\n` +
            "是這次改動牽動的（例如改了型別或函式簽名）就一起修；原本就有的照範圍三問處理，不要順手修。"
        );
      }
    }
  }
  const t = runCommand(root, s);
  if (t && !t.ok) {
    parts.push(`測試指令（${s.command}）沒過${t.code !== undefined ? `（exit ${t.code}）` : ""}，輸出最後一段：\n${t.tail}`);
  }

  st.fp = { head: snap.head, hash: snap.hash };
  st.seen = seen.slice(-300);
  if (!parts.length) {
    st.blocks = 0;
    saveState(data.session_id, st);
    return notice ? { systemMessage: notice } : null;
  }
  st.blocks = (st.blocks || 0) + 1;
  saveState(data.session_id, st);
  return {
    decision: "block",
    reason:
      `${lib.TAG} 收工前自動驗證沒過：\n${parts.join("\n\n")}\n` +
      "先照錯誤訊息修根本原因，不要改測試或用 @ts-ignore／eslint-disable 讓它變綠（真的是測試寫錯，先問用戶）。改完再收工會自動重跑；修不了就照原本要說的話結束並說明卡在哪。",
  };
}

/** 开场记基准：之后收工只看这个对话开始后的变动（用户原本就有的未 commit 变动不算新的） */
function onSessionStart(data, root, cfg) {
  if (!settings(cfg).enabled) return;
  const snap = snapshot(root);
  if (!snap) return;
  const st = loadState(data.session_id);
  if (data.source === "compact" && st.fp) return; // 压缩后照原本的基准接着比
  st.fp = { head: snap.head, hash: snap.hash };
  st.blocks = 0;
  saveState(data.session_id, st);
}

async function main() {
  const data = await lib.readStdinJson();
  if (!data || data.agent_id) return;
  const root = lib.projectRoot();
  const cfg = lib.loadConfig(root);
  if (data.hook_event_name === "SessionStart") {
    onSessionStart(data, root, cfg);
    return;
  }
  if (data.hook_event_name !== "Stop") return;
  const out = onStop(data, root, cfg);
  if (out) await lib.emit(JSON.stringify(out));
}

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch(() => process.exit(0));
}

module.exports = { settings, changedCodeFiles, parseTsc, projectType, onStop, onSessionStart };
