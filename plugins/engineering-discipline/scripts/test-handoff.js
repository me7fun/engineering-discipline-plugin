/**
 * test-handoff.js — 自动交接（context-watch.js、precompact.js、session-start.js 的 compact／clear、handoff-lib.js）测试
 * 跑法：node --test scripts/test-handoff.js
 * 每个测试用暂存的专案资料夹（git repo）与暂存 HOME，不碰真的设定档。
 */

"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const SCRIPTS = __dirname;
// 跑测试的环境可能自己设了这些（例如 CLAUDE_AUTOCOMPACT_PCT_OVERRIDE），一律清掉，需要的测试自己设
for (const k of ["CLAUDE_CODE_AUTO_COMPACT_WINDOW", "CLAUDE_CODE_DISABLE_1M_CONTEXT", "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE", "CLAUDE_CODE_REMOTE"]) delete process.env[k];
const MODEL = "claude-opus-5-5"; // 原生 1M → 视窗 400K → 压缩点 367K；软门槛 287K、硬门槛 327K

function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ed-handoff-"));
  const root = path.join(dir, "proj");
  const home = path.join(dir, "home");
  fs.mkdirSync(path.join(root, ".claude", "state"), { recursive: true });
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  const g = (...a) => spawnSync("git", a, { cwd: root, encoding: "utf8" });
  g("init", "-q");
  g("config", "user.email", "t@t");
  g("config", "user.name", "t");
  fs.writeFileSync(path.join(root, "a.txt"), "a\n");
  g("add", ".");
  g("commit", "-qm", "init");
  const transcript = path.join(dir, "t.jsonl");
  fs.writeFileSync(transcript, "");
  return { dir, root, home, transcript, git: g };
}

function env_(sb, extra) {
  return env(sb, extra);
}

function env(sb, extra) {
  const e = Object.assign({}, process.env, { HOME: sb.home, USERPROFILE: sb.home, CLAUDE_PROJECT_DIR: sb.root }, extra || {});
  delete e.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
  delete e.CLAUDE_CODE_DISABLE_1M_CONTEXT;
  delete e.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE;
  delete e.CLAUDE_CODE_REMOTE;
  return Object.assign(e, extra || {});
}

function iso(msAgo) {
  return new Date(Date.now() - (msAgo || 0)).toISOString();
}

function addUser(sb, text, msAgo) {
  fs.appendFileSync(sb.transcript, JSON.stringify({ type: "user", timestamp: iso(msAgo), message: { role: "user", content: text } }) + "\n");
}

function addAssistant(sb, tokens, content, msAgo, model) {
  const rec = {
    type: "assistant",
    timestamp: iso(msAgo),
    message: {
      model: model || MODEL,
      usage: { input_tokens: 10, cache_creation_input_tokens: 1000, cache_read_input_tokens: tokens - 1010, output_tokens: 50 },
      content: content || [{ type: "text", text: "ok" }],
    },
  };
  fs.appendFileSync(sb.transcript, JSON.stringify(rec) + "\n");
}

function run(script, sb, input, extraEnv) {
  const r = spawnSync("node", [path.join(SCRIPTS, script)], {
    input: JSON.stringify(Object.assign({ session_id: "s1", transcript_path: sb.transcript, cwd: sb.root }, input)),
    env: env(sb, extraEnv),
    encoding: "utf8",
    timeout: 20000,
  });
  assert.strictEqual(r.status, 0, r.stderr);
  const out = r.stdout.trim();
  if (!out) return null;
  try {
    return JSON.parse(out);
  } catch (_) {
    return out;
  }
}

function post(sb, tool_name, tool_input, extra) {
  return run("context-watch.js", sb, Object.assign({ hook_event_name: "PostToolUse", tool_name, tool_input, tool_response: { ok: true } }, extra || {}));
}

function ctx(out) {
  return out && out.hookSpecificOutput ? out.hookSpecificOutput.additionalContext : "";
}

function hdir(sb) {
  return path.join(sb.home, ".claude", "engineering-discipline", "handoff");
}

function state(sb, sid) {
  const f = path.join(hdir(sb), "sessions", (sid || "s1") + ".json");
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : null;
}

function writeProgress(sb, name, body) {
  const f = path.join(sb.root, ".claude", "state", name || "task.md");
  fs.writeFileSync(f, body || "# task\n## 現況\n- x\n## 下一步\n1. y\n## 總帳\n- 帳1\n");
  return f;
}

// ---------- 压缩点 ----------

test("compactPoint：模型预设、环境变数、settings、上限、设定、上次实际压缩", () => {
  const sb = sandbox();
  const prev = { HOME: process.env.HOME, W: process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, D: process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT };
  process.env.HOME = sb.home;
  delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
  delete process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT;
  delete require.cache[require.resolve("./handoff-lib")];
  const H = require("./handoff-lib");
  const lib = require("./lib");
  const cfg = lib.DEFAULT_CONFIG;
  try {
    assert.strictEqual(H.compactPoint("claude-opus-5-5", sb.root, cfg).at, 367000);
    assert.strictEqual(H.compactPoint("claude-fable-5-2", sb.root, cfg).at, 367000);
    assert.strictEqual(H.compactPoint("claude-sonnet-5", sb.root, cfg).at, 367000);
    assert.strictEqual(H.compactPoint("claude-sonnet-4-6", sb.root, cfg).at, 167000);
    assert.strictEqual(H.compactPoint("claude-opus-4-6", sb.root, cfg).at, 167000);
    assert.strictEqual(H.compactPoint("claude-sonnet-4-6[1m]", sb.root, cfg).at, 967000);
    assert.strictEqual(H.compactPoint("some-gateway-alias", sb.root, cfg).at, 167000);
    process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT = "1";
    assert.strictEqual(H.compactPoint("claude-opus-5-5", sb.root, cfg).at, 167000);
    delete process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT;
    // settings：使用者层级 modelSettings；专案 local 覆盖
    fs.writeFileSync(path.join(sb.home, ".claude", "settings.json"), JSON.stringify({ modelSettings: { "claude-opus-5-5": { autoCompactWindow: 500000 } } }));
    assert.strictEqual(H.compactPoint("claude-opus-5-5", sb.root, cfg).at, 467000);
    fs.writeFileSync(path.join(sb.root, ".claude", "settings.local.json"), JSON.stringify({ autoCompactWindow: 300000 }));
    assert.strictEqual(H.compactPoint("claude-opus-5-5", sb.root, cfg).at, 267000);
    // 超过模型上限 → 截到上限
    fs.writeFileSync(path.join(sb.root, ".claude", "settings.local.json"), JSON.stringify({ autoCompactWindow: 900000 }));
    assert.strictEqual(H.compactPoint("claude-sonnet-4-6", sb.root, cfg).at, 167000);
    // 太小的值不算
    // 低于 100K 拉到 100K（官方下限）
    fs.writeFileSync(path.join(sb.root, ".claude", "settings.local.json"), JSON.stringify({ autoCompactWindow: 50000 }));
    assert.strictEqual(H.compactPoint("claude-opus-5-5", sb.root, cfg).at, 67000);
    // 环境变数优先于 settings
    process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = "200000";
    assert.strictEqual(H.compactPoint("claude-opus-5-5", sb.root, cfg).at, 167000);
    delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
    // 设定 compactAt 最优先
    const c2 = Object.assign({}, cfg, { autoHandoff: Object.assign({}, cfg.autoHandoff, { compactAt: 250000 }) });
    assert.strictEqual(H.compactPoint("claude-opus-5-5", sb.root, c2).at, 250000);
    // 上次实际压缩比推算早 → 用实际的
    fs.unlinkSync(path.join(sb.root, ".claude", "settings.local.json"));
    fs.unlinkSync(path.join(sb.home, ".claude", "settings.json"));
    H.recordObserved(sb.root, { model: "claude-opus-5-5", tokens: 300000, at: Date.now() }, Date.now(), 400000);
    const cp = H.compactPoint("claude-opus-5-5", sb.root, cfg);
    assert.strictEqual(cp.at, 300000);
    assert.strictEqual(cp.source, "上次實際壓縮");
    assert.strictEqual(cp.estimate, 367000);
    // 别的视窗记下的不套用
    process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = "500000";
    assert.strictEqual(H.compactPoint("claude-opus-5-5", sb.root, cfg).at, 467000);
    delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
    // 离谱地早（< 0.6×推算）不用
    H.recordObserved(sb.root, { model: "claude-sonnet-5", tokens: 150000, at: Date.now() }, Date.now(), 400000);
    assert.strictEqual(H.compactPoint("claude-sonnet-5", sb.root, cfg).at, 367000);
    // 闲置压缩不记
    H.recordObserved(sb.root, { model: "claude-haiku-5-5", tokens: 300000, at: Date.now() - 3600000 }, Date.now(), 400000);
    assert.strictEqual(H.compactPoint("claude-haiku-5-5", sb.root, cfg).at, 367000);
  } finally {
    process.env.HOME = prev.HOME;
    if (prev.W !== undefined) process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = prev.W;
    if (prev.D !== undefined) process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT = prev.D;
  }
});

test("loadConfig：autoHandoff 逐栏覆盖，坏值忽略", () => {
  const sb = sandbox();
  const lib = require("./lib");
  fs.writeFileSync(
    path.join(sb.root, ".claude", "engineering-discipline.config.json"),
    JSON.stringify({ autoHandoff: { softRemaining: 100000, hardRemaining: "x", enabled: false } })
  );
  const cfg = lib.loadConfig(sb.root);
  assert.strictEqual(cfg.autoHandoff.softRemaining, 100000);
  assert.strictEqual(cfg.autoHandoff.hardRemaining, 40000);
  assert.strictEqual(cfg.autoHandoff.enabled, false);
  assert.strictEqual(lib.DEFAULT_CONFIG.autoHandoff.softRemaining, 80000, "预设值不能被改到");
});

test("isHandoffPath：.claude/state 第一层的 md，排除 todo／away／ledger-stats 与子资料夹", () => {
  const H = require("./handoff-lib");
  assert.ok(H.isHandoffPath("/p/.claude/state/yakuru-current.md"));
  assert.ok(H.isHandoffPath("C:\\Work\\p\\.claude\\state\\gpu.md"));
  assert.ok(!H.isHandoffPath("/p/.claude/state/todo.md"));
  assert.ok(!H.isHandoffPath("/p/.claude/state/away.md"));
  assert.ok(!H.isHandoffPath("/p/.claude/state/sub/x.md"));
  assert.ok(!H.isHandoffPath("/p/.claude/state/x.json"));
  assert.ok(!H.isHandoffPath("/p/docs/x.md"));
});

// ---------- PostToolUse ----------

test("没到软门槛：不输出，也不建状态档", () => {
  const sb = sandbox();
  addUser(sb, "做事");
  addAssistant(sb, 100000);
  assert.strictEqual(post(sb, "Agent", { description: "x", prompt: "y" }), null);
  assert.strictEqual(state(sb), null);
});

test("过软门槛：非段落不提醒，到段落提醒一次完整交接", () => {
  const sb = sandbox();
  addUser(sb, "做事");
  addAssistant(sb, 290000);
  assert.strictEqual(post(sb, "Bash", { command: "ls" }), null);
  const out = post(sb, "Agent", { description: "x", prompt: "y" });
  assert.match(ctx(out), /進入自動交接/);
  assert.match(ctx(out), /約剩 77K/);
  assert.strictEqual(state(sb).phase, 1);
  // 再一个非段落：不提醒
  assert.strictEqual(post(sb, "Read", { file_path: "/x" }), null);
});

test("背景派工、失败的 commit 不算段落；成功的 commit、任务打勾算", () => {
  const cw = require("./context-watch");
  assert.ok(!cw.isBoundary("Agent", { run_in_background: true }, {}));
  assert.ok(cw.isBoundary("Agent", {}, {}));
  assert.ok(!cw.isBoundary("Bash", { command: "git commit -m x" }, "Error: exit 1"));
  assert.ok(cw.isBoundary("Bash", { command: "git add -A && git commit -m x" }, { stdout: "" }));
  assert.ok(cw.isBoundary("Bash", { command: "git -C ../wt commit -m x" }, { stdout: "" }));
  assert.ok(!cw.isBoundary("Bash", { command: "git log --grep commit" }, { stdout: "" }));
  assert.ok(cw.isBoundary("TaskUpdate", { status: "completed" }, {}));
  assert.ok(!cw.isBoundary("TaskUpdate", { status: "in_progress" }, {}));
  assert.ok(cw.isBoundary("Write", { file_path: "/p/.claude/overview.md" }, {}));
});

test("之后：写交接档后马上 commit 不提醒；又做了几步才到段落就提醒只更新两段", () => {
  const sb = sandbox();
  addUser(sb, "做事");
  addAssistant(sb, 290000);
  post(sb, "Agent", { description: "x", prompt: "y" }); // 完整交接提醒
  const f = writeProgress(sb);
  assert.strictEqual(post(sb, "Write", { file_path: f, content: "..." }), null);
  assert.strictEqual(state(sb).path, f);
  assert.strictEqual(post(sb, "Bash", { command: "git commit -am x" }), null, "刚更新过就不提醒");
  post(sb, "Read", { file_path: "/a" });
  post(sb, "Bash", { command: "npm test" });
  const out = post(sb, "Agent", { description: "x", prompt: "y" });
  assert.match(ctx(out), /用 Edit 更新交接檔/);
  assert.ok(ctx(out).includes(f));
});

test("第一次到门槛时正好是平常的进度档更新：照样提醒写一次完整交接", () => {
  const sb = sandbox();
  addUser(sb, "做事");
  addAssistant(sb, 290000);
  const f = writeProgress(sb);
  assert.match(ctx(post(sb, "Edit", { file_path: f, old_string: "a", new_string: "b" })), /進入自動交接/);
  assert.strictEqual(state(sb).phase, 1);
  assert.strictEqual(state(sb).path, f);
  assert.strictEqual(post(sb, "Write", { file_path: f, content: "..." }), null, "写完整交接档本身不再提醒");
});

test("硬门槛：不等段落也提醒，但至少隔 10K", () => {
  const sb = sandbox();
  addUser(sb, "做事");
  addAssistant(sb, 330000);
  const first = post(sb, "Read", { file_path: "/a" });
  assert.match(ctx(first), /進入自動交接/, "硬门槛第一次：完整交接");
  const f = writeProgress(sb);
  post(sb, "Write", { file_path: f, content: "..." });
  addAssistant(sb, 335000);
  assert.strictEqual(post(sb, "Read", { file_path: "/b" }), null, "离上次更新不到 10K");
  addAssistant(sb, 341000);
  assert.match(ctx(post(sb, "Read", { file_path: "/c" })), /更新交接檔/);
  addAssistant(sb, 345000);
  assert.strictEqual(post(sb, "Read", { file_path: "/d" }), null, "离上次提醒不到 10K");
});

test("大的工具输出也算进用量", () => {
  const sb = sandbox();
  addUser(sb, "做事");
  addAssistant(sb, 250000);
  const big = { stdout: "const a = b;\n".repeat(11000) }; // 约 50K tokens
  const out = post(sb, "Agent", { description: "x", prompt: "y" }, { tool_response: big });
  assert.match(ctx(out), /進入自動交接/);
});

test("子代理内的工具呼叫、关掉的设定：不管", () => {
  const sb = sandbox();
  addUser(sb, "做事");
  addAssistant(sb, 300000);
  assert.strictEqual(post(sb, "Agent", { description: "x", prompt: "y" }, { agent_id: "a1" }), null);
  fs.writeFileSync(path.join(sb.root, ".claude", "engineering-discipline.config.json"), JSON.stringify({ autoHandoff: { enabled: false } }));
  assert.strictEqual(post(sb, "Agent", { description: "x", prompt: "y" }), null);
});

// ---------- Stop ----------

function stop(sb, extra) {
  return run("context-watch.js", sb, Object.assign({ hook_event_name: "Stop", stop_hook_active: false }, extra || {}));
}

test("Stop：本轮动过手、交接档没更新 → 挡一次；stop_hook_active 放行", () => {
  const sb = sandbox();
  addUser(sb, "做事", 60000);
  addAssistant(sb, 300000, [{ type: "tool_use", name: "Bash", input: { command: "npm test" } }], 30000);
  const out = stop(sb);
  assert.strictEqual(out.decision, "block");
  assert.match(out.reason, /照「自動交接」/);
  assert.match(out.reason, /結束這一輪之前/);
  assert.strictEqual(stop(sb, { stop_hook_active: true }), null);
});

test("Stop：纯问答、没到门槛、本轮刚更新过 → 不挡", () => {
  const sb = sandbox();
  addUser(sb, "問題", 60000);
  addAssistant(sb, 300000, [{ type: "text", text: "答案" }], 30000);
  assert.strictEqual(stop(sb), null, "纯问答");

  const sb2 = sandbox();
  addUser(sb2, "做事", 60000);
  addAssistant(sb2, 200000, [{ type: "tool_use", name: "Bash", input: { command: "x" } }], 30000);
  assert.strictEqual(stop(sb2), null, "没到门槛");

  const sb3 = sandbox();
  addUser(sb3, "做事", 60000);
  addAssistant(sb3, 300000, [{ type: "tool_use", name: "Bash", input: { command: "x" } }], 30000);
  const f = writeProgress(sb3);
  post(sb3, "Write", { file_path: f, content: "..." }); // 本轮写了交接档（进入自动交接）
  assert.strictEqual(stop(sb3), null, "本轮刚更新过");
});

// ---------- PreCompact ----------

test("precompact：交接档插入自动记录（总帐前）、再跑一次整段换掉；状态归零；输出带路径", () => {
  const sb = sandbox();
  addUser(sb, "幫我修 A", 120000);
  addAssistant(sb, 300000, [{ type: "text", text: "ok" }], 110000);
  const f = writeProgress(sb);
  post(sb, "Write", { file_path: f, content: "..." });
  // 交接档写完之后做的事
  const later = 1000;
  fs.writeFileSync(path.join(sb.root, "b.txt"), "b\n");
  sb.git("add", "b.txt");
  sb.git("commit", "-qm", "加 b 功能");
  fs.writeFileSync(path.join(sb.root, "a.txt"), "changed\n");
  addAssistant(sb, 330000, [
    { type: "tool_use", name: "Edit", input: { file_path: path.join(sb.root, "a.txt") } },
    { type: "tool_use", name: "Bash", input: { command: "npm test -- --grep A" } },
    { type: "tool_use", name: "Agent", input: { description: "審查 A 的修改", prompt: "..." } },
  ], -later);

  const out = run("precompact.js", sb, { hook_event_name: "PreCompact", trigger: "auto" });
  assert.ok(typeof out === "string");
  assert.ok(out.includes(f), "摘要指示带交接档路径");
  const text = fs.readFileSync(f, "utf8");
  assert.match(text, /## 交接後變動（自動記錄/);
  assert.match(text, /加 b 功能/);
  assert.match(text, /M a\.txt/);
  assert.match(text, /npm test -- --grep A/);
  assert.match(text, /審查 A 的修改/);
  assert.ok(text.indexOf("交接後變動") < text.indexOf("## 總帳"), "插在总帐前面");
  assert.match(text, /- 帳1/, "总帐照留");
  assert.strictEqual(state(sb).phase, 0);
  assert.strictEqual(state(sb).path, f, "路径保留给压缩后用");

  run("precompact.js", sb, { hook_event_name: "PreCompact", trigger: "auto" });
  const text2 = fs.readFileSync(f, "utf8");
  assert.strictEqual(text2.split("## 交接後變動").length - 1, 1, "只有一段");
  assert.match(text2, /- 帳1/);
  // 实际压缩点记下来了
  assert.match(text2, /<!-- \/交接後變動（自動記錄） -->/);
  assert.ok(!fs.existsSync(path.join(sb.root, ".claude", "state", ".handoff")), "不在专案里建资料夹");
  const obs = JSON.parse(fs.readFileSync(path.join(hdir(sb), "observed.json"), "utf8"));
  assert.strictEqual(obs[MODEL + "@400000"], 330000);
});

test("precompact：没有交接档时，自动记录附在摘要指示里；手动压缩不记实际压缩点", () => {
  const sb = sandbox();
  addUser(sb, "做事", 60000);
  addAssistant(sb, 100000, [{ type: "tool_use", name: "Bash", input: { command: "make build" } }], 30000);
  const out = run("precompact.js", sb, { hook_event_name: "PreCompact", trigger: "manual" });
  assert.match(out, /自動記錄/);
  assert.match(out, /make build/);
  assert.ok(!fs.existsSync(path.join(hdir(sb), "observed.json")));
});

test("upsertAutoRecord：没有总帐就接在最后", () => {
  const H = require("./handoff-lib");
  const out = H.upsertAutoRecord("# t\n## 現況\n- a\n", "## 交接後變動（自動記錄，x）\n- r");
  assert.match(out, /## 現況\n- a\n\n## 交接後變動/);
});

// ---------- SessionStart ----------

function sessionCtx(sb, input) {
  const out = run("session-start.js", sb, Object.assign({ hook_event_name: "SessionStart" }, input));
  return out.hookSpecificOutput.additionalContext;
}

test("session-start：压缩后指名交接档；/clear 后列出别的对话的交接档", () => {
  const sb = sandbox();
  addUser(sb, "做事");
  addAssistant(sb, 290000);
  const f = writeProgress(sb);
  post(sb, "Write", { file_path: f, content: "..." });

  const c = sessionCtx(sb, { source: "compact", session_id: "s1" });
  assert.ok(c.includes("交接檔：" + f));
  assert.match(c, /用 git status／git log／測試確認/);

  const other = sessionCtx(sb, { source: "compact", session_id: "s9" });
  assert.match(other, /先重讀本任務的進度檔/, "没有纪录的对话用原本的提示");

  const cl = sessionCtx(sb, { source: "clear", session_id: "s2" });
  assert.ok(cl.includes("/clear 之前的對話留有交接檔：" + f));
  const own = sessionCtx(sb, { source: "clear", session_id: "s1" });
  assert.ok(!own.includes("/clear 之前"), "自己的不算");
  const start = sessionCtx(sb, { source: "startup", session_id: "s3" });
  assert.ok(!start.includes("/clear 之前"));
});

// ---------- 审查后补的情况 ----------

test("图片、base64 每张只算约 1.6K，文字照字数", () => {
  const cw = require("./context-watch");
  const png = "iVBORw0KGgo" + "A".repeat(800000);
  assert.ok(cw.responseTokens({ type: "image", source: { type: "base64", data: png } }) <= 2000);
  assert.ok(cw.responseTokens([{ type: "text", text: "hi" }, { type: "image", source: { type: "base64", data: png } }]) <= 2000);
  assert.ok(cw.responseTokens({ base64: png }) <= 2000, "不认得的栏位里的长串 base64 也当图");
  assert.ok(cw.responseTokens({ stdout: "word ".repeat(30000) }) > 40000, "一般文字照算");
  assert.ok(cw.responseTokens({ stdout: "function(a){return a.b(c)};".repeat(5000) }) > 40000, "压缩过的 JS（没有空白）照算");
});

test("截图不会让用量暴增、提早进入自动交接", () => {
  const sb = sandbox();
  addUser(sb, "做事");
  addAssistant(sb, 150000);
  const shot = { type: "image", source: { type: "base64", data: "A".repeat(600000) } };
  assert.strictEqual(post(sb, "Agent", { description: "x", prompt: "y" }, { tool_response: [shot] }), null);
});

test("视窗值：k／M 后缀、100～1000 当千、低于 100K 拉到 100K", () => {
  const H = require("./handoff-lib");
  assert.strictEqual(H.validWindow("400k"), 400000);
  assert.strictEqual(H.validWindow("1M"), 1000000);
  assert.strictEqual(H.validWindow("200"), 100000, "不带单位＝tokens，拉到 100K");
  assert.strictEqual(H.validWindow("50000"), 100000);
  assert.strictEqual(H.validWindow(250000), 250000);
  assert.strictEqual(H.validWindow("abc"), 0);
  const sb = sandbox();
  addUser(sb, "做事");
  addAssistant(sb, 290000);
  const out = run("context-watch.js", sb, { hook_event_name: "PostToolUse", tool_name: "Agent", tool_input: {}, tool_response: {} }, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "500k" });
  assert.strictEqual(out, null, "500k 视窗 → 压缩点 467K，290K 还很远");
});

test("新模型的正规式：Haiku 5.5 起、Opus 4.7 起含 4-10", () => {
  const H = require("./handoff-lib");
  const max = (m) => H.modelDefaults(m).max;
  assert.strictEqual(max("claude-haiku-5-5"), 1000000);
  assert.strictEqual(max("claude-haiku-5"), 200000);
  assert.strictEqual(max("claude-haiku-4-5-20251001"), 200000);
  assert.strictEqual(max("claude-opus-4-10"), 1000000);
  assert.strictEqual(max("claude-opus-4-6"), 200000);
  assert.strictEqual(max("claude-sonnet-4-5-20250929"), 200000);
});

test("开场拿到的模型名带 [1m]：用 1M 视窗；百分比覆盖取较早的点", () => {
  const sb = sandbox();
  run("session-start.js", sb, { hook_event_name: "SessionStart", source: "startup", model: "claude-sonnet-4-5[1m]" });
  assert.strictEqual(state(sb).model, "claude-sonnet-4-5[1m]");
  addUser(sb, "做事");
  addAssistant(sb, 300000, null, 0, "claude-sonnet-4-5-20250929");
  assert.strictEqual(post(sb, "Agent", { description: "x", prompt: "y" }), null, "1M 视窗，300K 不提醒");
  const out = run("context-watch.js", sb, { hook_event_name: "PostToolUse", tool_name: "Agent", tool_input: {}, tool_response: {} }, { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "35" });
  assert.match(ctx(out), /進入自動交接/, "1M×35%＝350K，300K 剩 50K");
});

test("推算错了（用量已超过推算压缩点）：改用 1M、阶段归零，不再一路提醒", () => {
  const sb = sandbox();
  addUser(sb, "做事");
  addAssistant(sb, 100000, null, 0, "claude-sonnet-4-5-20250929"); // 推算 167K → 软门槛 87K
  assert.match(ctx(post(sb, "Agent", { description: "x", prompt: "y" })), /進入自動交接/);
  addAssistant(sb, 200000, null, 0, "claude-sonnet-4-5-20250929"); // 超过 167K＋20K 还没压缩
  assert.strictEqual(post(sb, "Agent", { description: "x", prompt: "y" }), null);
  assert.strictEqual(state(sb).raised, true);
  assert.strictEqual(state(sb).phase, 0);
  addAssistant(sb, 300000, null, 0, "claude-sonnet-4-5-20250929");
  for (let i = 0; i < 3; i++) assert.strictEqual(post(sb, "Agent", { description: "x", prompt: "y" }), null);
  addUser(sb, "再做");
  addAssistant(sb, 300000, [{ type: "tool_use", name: "Bash", input: { command: "x" } }], 0, "claude-sonnet-4-5-20250929");
  assert.strictEqual(stop(sb), null, "Stop 也不挡");
});

test("context 变小（压缩前 hook 没跑到）：阶段归零，之后从软门槛重新算", () => {
  const sb = sandbox();
  addUser(sb, "做事");
  addAssistant(sb, 330000);
  post(sb, "Agent", { description: "x", prompt: "y" });
  assert.strictEqual(state(sb).phase, 1);
  addAssistant(sb, 320000);
  post(sb, "Read", { file_path: "/z" });
  assert.strictEqual(state(sb).phase, 1, "小幅波动不算变小");
  addAssistant(sb, 60000);
  post(sb, "Read", { file_path: "/a" });
  assert.strictEqual(state(sb).phase, 0);
  addAssistant(sb, 330000);
  assert.match(ctx(post(sb, "Read", { file_path: "/b" })), /進入自動交接/, "硬门槛重新提醒，不被旧基准压住");
});

test("upsertAutoRecord：保留 CRLF、空行与程式码区块；认得总账各种写法；总帐后新加的列不会被删", () => {
  const H = require("./handoff-lib");
  const rec = "## 交接後變動（自動記錄，x）\n- r1";
  const crlf = "# t\r\n## 現況\r\n\r\n\r\n- a\r\n```\r\nx\r\n\r\n\r\ny\r\n```\r\n### 总账\r\n| a |\r\n";
  const o1 = H.upsertAutoRecord(crlf, rec);
  assert.ok(!/[^\r]\n/.test(o1), "全部还是 CRLF");
  assert.ok(o1.includes("x\r\n\r\n\r\ny"), "程式码区块里的空行原样");
  assert.ok(o1.includes("\r\n\r\n\r\n- a"), "现况里的空行原样");
  assert.ok(o1.indexOf("交接後變動") < o1.indexOf("### 总账"));
  // 记录在档尾、之后又在档尾加了总帐列：再换一次也不会删到
  const noLedger = "# t\n## 現況\n- a\n";
  const o2 = H.upsertAutoRecord(noLedger, rec) + "| 新加的總帳列 |\n";
  const o3 = H.upsertAutoRecord(o2, "## 交接後變動（自動記錄，y）\n- r2");
  assert.ok(o3.includes("| 新加的總帳列 |"));
  assert.ok(o3.includes("- r2") && !o3.includes("- r1"));
  assert.strictEqual(o3.split("## 交接後變動").length - 1, 1);
});

test("git 读不到时写「讀不到」，不写「無」", () => {
  const H = require("./handoff-lib");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ed-nogit-"));
  const rec = H.buildAutoRecord("", Date.now() - 1000, dir, Date.now());
  assert.match(rec, /讀不到：git 失敗/);
  assert.ok(!/### commit（所有分支）\n- 無/.test(rec));
});

test("关掉自动交接：precompact 不动交接档、不附自动记录", () => {
  const sb = sandbox();
  addUser(sb, "做事");
  addAssistant(sb, 290000);
  const f = writeProgress(sb);
  post(sb, "Write", { file_path: f, content: "..." });
  const before = fs.readFileSync(f, "utf8");
  fs.writeFileSync(path.join(sb.root, ".claude", "engineering-discipline.config.json"), JSON.stringify({ autoHandoff: { enabled: false } }));
  const out = run("precompact.js", sb, { hook_event_name: "PreCompact", trigger: "auto" });
  assert.strictEqual(fs.readFileSync(f, "utf8"), before);
  assert.ok(!/自動記錄/.test(out));
});

test("/clear：同一个档只列一次；别的专案的不列", () => {
  const sb = sandbox();
  addUser(sb, "做事");
  addAssistant(sb, 290000);
  const f = writeProgress(sb);
  post(sb, "Write", { file_path: f, content: "..." });
  run("context-watch.js", sb, { session_id: "s7", hook_event_name: "PostToolUse", tool_name: "Write", tool_input: { file_path: f }, tool_response: {} });
  const cl = sessionCtx(sb, { source: "clear", session_id: "s2" });
  assert.ok(cl.includes("/clear 之前的對話留有交接檔：" + f), "两个对话同一个档 → 只列一份");
  const other = sandbox();
  other.home = sb.home;
  const c2 = sessionCtx(other, { source: "clear", session_id: "s3" });
  assert.ok(!c2.includes("/clear 之前"), "别的专案");
});

test("git commit 的判断：带引号的 -C 路径算，commit-tree 不算", () => {
  const cw = require("./context-watch");
  assert.ok(cw.isBoundary("Bash", { command: 'git -C "C:\\My Repo" commit -m x' }, {}));
  assert.ok(!cw.isBoundary("Bash", { command: "git commit-tree abc" }, {}));
});

// ---------- 第二轮审查后补的情况 ----------

test("正常压缩前的最后一步（真实用量没超过压缩点）不会触发「推算错了」；真的压缩后照常提醒", () => {
  const sb = sandbox();
  addUser(sb, "做事");
  addAssistant(sb, 360000);
  const big = { stdout: "const a = b;\n".repeat(3000) }; // 约 13K，估计超过 367K
  post(sb, "Bash", { command: "cat x" }, { tool_response: big });
  assert.ok(!state(sb).raised, "真实用量 360K 没超过 367K＋20K");
  run("precompact.js", sb, { hook_event_name: "PreCompact", trigger: "auto" });
  addAssistant(sb, 60000);
  post(sb, "Read", { file_path: "/a" });
  addAssistant(sb, 300000);
  assert.match(ctx(post(sb, "Agent", { description: "x", prompt: "y" })), /進入自動交接/);
});

test("推算错过的标记在真的自动压缩后清掉；设定 compactAt 时不自我修正", () => {
  const sb = sandbox();
  addUser(sb, "做事");
  addAssistant(sb, 200000, null, 0, "claude-sonnet-4-5-20250929");
  post(sb, "Read", { file_path: "/a" });
  assert.strictEqual(state(sb).raised, true);
  run("precompact.js", sb, { hook_event_name: "PreCompact", trigger: "auto" });
  assert.strictEqual(state(sb).raised, false);

  const H = require("./handoff-lib");
  const cp = { at: 250000, estimate: 250000, fixed: true };
  assert.strictEqual(H.sanityCheck(cp, 900000), cp);
  const cp2 = { at: 300000, estimate: 367000, window: 400000 };
  assert.strictEqual(H.sanityCheck(cp2, 330000).at, 367000, "先退回不含实际压缩纪录的推算");
  assert.strictEqual(H.sanityCheck(cp2, 400000).at, 967000);
});

test("硬门槛里读大档：工具输出的估计不会让阶段误归零", () => {
  const sb = sandbox();
  addUser(sb, "做事");
  addAssistant(sb, 300000);
  post(sb, "Agent", { description: "x", prompt: "y" }); // 完整交接提醒
  const f = writeProgress(sb);
  post(sb, "Write", { file_path: f, content: "x".repeat(15000) }, { tool_response: { originalFile: "y".repeat(60000), structuredPatch: [] } });
  addAssistant(sb, 302000);
  post(sb, "Read", { file_path: "/big" }, { tool_response: { file: { content: "word ".repeat(15000) } } });
  addAssistant(sb, 321000);
  post(sb, "Read", { file_path: "/c" });
  assert.strictEqual(state(sb).phase, 1);
  const out = post(sb, "Bash", { command: "git commit -am x" });
  assert.ok(!/進入自動交接/.test(ctx(out)), "不会再要求整份重写");
});

test("Edit／Write 的回应只算一点点", () => {
  const cw = require("./context-watch");
  assert.ok(cw.responseTokens({ originalFile: "x ".repeat(100000) }, "Write") < 1000);
  assert.ok(cw.responseTokens({ originalFile: "x ".repeat(100000) }, "Read") > 50000);
  assert.ok(cw.responseTokens({ stdout: "x".repeat(30000) }) > 9000, "只有一种字元的长串不当图");
});

test("中途换了模型：开场的 [1m] 不套到别的模型；别名照系列套", () => {
  const H = require("./handoff-lib");
  assert.strictEqual(H.applyHint("claude-haiku-4-5-20251001", "claude-sonnet-4-5[1m]"), "claude-haiku-4-5-20251001");
  assert.strictEqual(H.applyHint("claude-sonnet-4-5-20250929", "claude-sonnet-4-5[1m]"), "claude-sonnet-4-5-20250929[1m]");
  assert.strictEqual(H.applyHint("claude-sonnet-4-5-20250929", "sonnet[1m]"), "claude-sonnet-4-5-20250929[1m]");
  assert.strictEqual(H.applyHint("claude-haiku-4-5-20251001", "sonnet[1m]"), "claude-haiku-4-5-20251001");
  assert.strictEqual(H.applyHint("claude-opus-5-5", "claude-opus-5-5"), "claude-opus-5-5");
});

test("还没写过交接档时，到段落照样提醒（不会被「刚更新过」挡掉）", () => {
  const sb = sandbox();
  addUser(sb, "做事");
  addAssistant(sb, 290000);
  post(sb, "Agent", { description: "x", prompt: "y" }); // 完整交接提醒，Claude 没照做
  assert.match(ctx(post(sb, "TodoWrite", { todos: [] })), /進入自動交接/);
});

test("旧版没有结尾标记的一段：不会吞掉 ### 總帳；多段、落单的结尾标记都整理成一段", () => {
  const H = require("./handoff-lib");
  const legacy = "# t\n## 現況\n- a\n## 交接後變動（自動記錄，舊）\nold\n### commit（所有分支）\n- c\n### 總帳\n- row\n";
  const o = H.upsertAutoRecord(legacy, "## 交接後變動（自動記錄，新）\n- n");
  assert.ok(o.includes("### 總帳\n- row"));
  assert.ok(!o.includes("old") && !o.includes("- c\n"));
  const multi = "# t\n## 交接後變動（自動記錄，1）\n- 1\n" + H.AUTO_END + "\n## 現況\n- a\n## 交接後變動（自動記錄，2）\n- 2\n" + H.AUTO_END + "\n" + H.AUTO_END + "\n## 總帳\n- r\n";
  const o2 = H.upsertAutoRecord(multi, "## 交接後變動（自動記錄，3）\n- 3");
  assert.strictEqual(o2.split("## 交接後變動").length - 1, 1);
  assert.strictEqual(o2.split(H.AUTO_END).length - 1, 1);
  assert.ok(o2.includes("## 現況\n- a") && o2.includes("## 總帳\n- r") && o2.includes("- 3"));
  assert.ok(o2.indexOf("- 3") < o2.indexOf("## 現況"), "放在第一段原本的位置");
});

test("writeFileAtomic：连结档写到真实档、保留权限", { skip: process.platform === "win32" }, () => {
  const H = require("./handoff-lib");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ed-atomic-"));
  const real = path.join(dir, "real.md");
  fs.writeFileSync(real, "a");
  fs.chmodSync(real, 0o640);
  const link = path.join(dir, "link.md");
  fs.symlinkSync(real, link);
  H.writeFileAtomic(link, "b");
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.strictEqual(fs.readFileSync(real, "utf8"), "b");
  assert.strictEqual(fs.statSync(real).mode & 0o777, 0o640);
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), ["link.md", "real.md"]);
});

test("git commit：--git-dir 空格写法也算", () => {
  const cw = require("./context-watch");
  assert.ok(cw.isBoundary("Bash", { command: "git --git-dir .git commit -m x" }, {}));
});

// ---------- 第三轮审查后补的情况 ----------

function withEnv(vars, fn) {
  const old = {};
  for (const k of Object.keys(vars)) {
    old[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  try {
    return fn();
  } finally {
    for (const k of Object.keys(old)) {
      if (old[k] === undefined) delete process.env[k];
      else process.env[k] = old[k];
    }
  }
}

test("modelSettings：claude-opus-5 不会套到 claude-opus-5-5；只差日期后缀才算", () => {
  const sb = sandbox();
  const H = require("./handoff-lib");
  const cfg = require("./lib").DEFAULT_CONFIG;
  withEnv({ HOME: sb.home }, () => {
    fs.writeFileSync(path.join(sb.home, ".claude", "settings.json"), JSON.stringify({ modelSettings: { "claude-opus-5": { autoCompactWindow: 1000000 }, "claude-opus-4-5": { autoCompactWindow: 300000 } } }));
    assert.strictEqual(H.compactPoint("claude-opus-5-5", sb.root, cfg).at, 367000);
    assert.strictEqual(H.compactPoint("claude-opus-5", sb.root, cfg).at, 967000);
    assert.strictEqual(H.compactPoint("claude-opus-4-5-20251101", sb.root, cfg).at, 200000 - 33000, "日期后缀照套，但截到模型上限 200K");
  });
});

test("百分比覆盖：原生 1M 模型在本机视窗变 1M；云端维持 400K；退到 1M 时照样套百分比", () => {
  const sb = sandbox();
  const H = require("./handoff-lib");
  const cfg = require("./lib").DEFAULT_CONFIG;
  withEnv({ HOME: sb.home, CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "80" }, () => {
    assert.strictEqual(H.compactPoint("claude-opus-5-5", sb.root, cfg).at, 800000);
    withEnv({ CLAUDE_CODE_REMOTE: "true" }, () => {
      assert.strictEqual(H.compactPoint("claude-opus-5-5", sb.root, cfg).at, 320000);
      const cp = H.compactPoint("claude-opus-5-5", sb.root, cfg);
      assert.strictEqual(H.sanityCheck(cp, 400000, sb.root, cfg).at, 800000, "1M×80%");
    });
    assert.strictEqual(H.compactPoint("claude-sonnet-4-5-20250929", sb.root, cfg).at, 160000, "不是原生 1M：200K×80%");
  });
  withEnv({ HOME: sb.home, CLAUDE_CODE_AUTO_COMPACT_WINDOW: "200" }, () => {
    assert.strictEqual(H.compactPoint("claude-opus-5-5", sb.root, cfg).at, 67000, "环境变数 200＝200 tokens → 100K 下限");
  });
});

test("修正过的点记在状态里沿用；手动压缩后也清掉，照推算重新提醒", () => {
  const sb = sandbox();
  const prevHome = process.env.HOME;
  process.env.HOME = sb.home;
  try {
    require("./handoff-lib").recordObserved(sb.root, { model: MODEL, tokens: 300000, at: Date.now() }, Date.now(), 400000);
  } finally {
    process.env.HOME = prevHome;
  }
  addUser(sb, "做事");
  addAssistant(sb, 330000); // 超过 300K＋20K → 退回推算 367K
  post(sb, "Read", { file_path: "/a" });
  assert.strictEqual(state(sb).raised, true);
  assert.strictEqual(state(sb).raisedAt, 367000, "退回推算，不是一路跳到 1M");
  run("precompact.js", sb, { hook_event_name: "PreCompact", trigger: "manual" });
  assert.strictEqual(state(sb).raised, false);
  addAssistant(sb, 60000);
  post(sb, "Read", { file_path: "/b" });
  addAssistant(sb, 250000);
  assert.strictEqual(post(sb, "Agent", { description: "x", prompt: "y" }), null, "记错的 300K 已经删掉，照推算 367K，250K 还没到");
  addAssistant(sb, 290000);
  assert.match(ctx(post(sb, "Agent", { description: "x", prompt: "y" })), /進入自動交接/, "照推算 367K，剩 77K");
});

test("修正过推算的对话压缩时，不记实际压缩点", () => {
  const sb = sandbox();
  addUser(sb, "做事");
  addAssistant(sb, 200000, null, 0, "claude-sonnet-4-5-20250929");
  post(sb, "Read", { file_path: "/a" });
  assert.strictEqual(state(sb).raised, true);
  addAssistant(sb, 900000, null, 0, "claude-sonnet-4-5-20250929");
  run("precompact.js", sb, { hook_event_name: "PreCompact", trigger: "auto" });
  const f = path.join(hdir(sb), "observed.json");
  assert.ok(!fs.existsSync(f) || !Object.keys(JSON.parse(fs.readFileSync(f, "utf8"))).length);
});

test("没有结尾标记的一段遇到空行就结束，后面的笔记与表格不动", () => {
  const H = require("./handoff-lib");
  const legacy = "# t\n## 交接後變動（自動記錄，舊）\n### 用戶最後一則訊息\n> q\n\n補充：重要的使用者筆記\n| 層 | 根因 |\n";
  const o = H.upsertAutoRecord(legacy, "## 交接後變動（自動記錄，新）\n- n");
  assert.ok(o.includes("補充：重要的使用者筆記\n| 層 | 根因 |\n"));
  assert.ok(!o.includes("> q"));
  assert.ok(o.endsWith("\n"));
});

test("交接档不是 UTF-8：不改写，记录附在摘要指示里", () => {
  const sb = sandbox();
  addUser(sb, "做事");
  addAssistant(sb, 290000);
  const f = path.join(sb.root, ".claude", "state", "u16.md");
  const buf = Buffer.from("\ufeff# t\n## 現況\n", "utf16le");
  fs.writeFileSync(f, buf);
  post(sb, "Write", { file_path: f, content: "..." });
  const out = run("precompact.js", sb, { hook_event_name: "PreCompact", trigger: "auto" });
  assert.ok(fs.readFileSync(f).equals(buf), "原档一个 byte 都没变");
  assert.match(out, /不是 UTF-8/);
});

// ---------- 第四轮审查后补的情况 ----------

test("modelSettings 写 \"auto\"：用模型预设，不往下读顶层 autoCompactWindow", () => {
  const sb = sandbox();
  const H = require("./handoff-lib");
  const cfg = require("./lib").DEFAULT_CONFIG;
  withEnv({ HOME: sb.home }, () => {
    fs.writeFileSync(
      path.join(sb.home, ".claude", "settings.json"),
      JSON.stringify({ autoCompactWindow: 1000000, modelSettings: { "claude-opus-5-5": { autoCompactWindow: "auto" } } })
    );
    assert.strictEqual(H.compactPoint("claude-opus-5-5", sb.root, cfg).at, 367000);
    assert.strictEqual(H.compactPoint("claude-fable-5-2", sb.root, cfg).at, 967000, "别的模型照顶层");
  });
});

test("进度档被删（任务结案）：不再要求更新、Stop 不挡；写新的进度档后恢复", () => {
  const sb = sandbox();
  addUser(sb, "做事", 60000);
  addAssistant(sb, 290000, [{ type: "tool_use", name: "Bash", input: { command: "x" } }], 30000);
  post(sb, "Agent", { description: "x", prompt: "y" });
  const f = writeProgress(sb);
  post(sb, "Write", { file_path: f, content: "..." });
  fs.unlinkSync(f); // 结案删掉
  for (let i = 0; i < 3; i++) post(sb, "Read", { file_path: "/a" });
  assert.strictEqual(post(sb, "Agent", { description: "x", prompt: "y" }), null);
  assert.strictEqual(state(sb).closed, true);
  assert.strictEqual(stop(sb), null);
  const g = writeProgress(sb, "next.md");
  assert.match(ctx(post(sb, "Write", { file_path: g, content: "..." })), /進入自動交接/, "新任务的进度档：重新从完整交接开始");
  assert.strictEqual(state(sb).closed, false);
});

test("结案暂停会过期：下一个任务还没写进度档，多用 10K 后照样提醒；压缩后也恢复；旧档回来就恢复", () => {
  const sb = sandbox();
  addUser(sb, "做事");
  addAssistant(sb, 300000);
  const f = writeProgress(sb);
  post(sb, "Write", { file_path: f, content: "..." });
  fs.unlinkSync(f);
  post(sb, "Read", { file_path: "/a" });
  assert.strictEqual(state(sb).closed, true);
  addAssistant(sb, 305000);
  assert.strictEqual(post(sb, "Agent", { description: "x", prompt: "y" }), null, "还在暂停");
  addAssistant(sb, 311000);
  assert.match(ctx(post(sb, "Agent", { description: "x", prompt: "y" })), /進入自動交接/, "多用 10K 后恢复，下一个任务要写交接档");
  assert.strictEqual(state(sb).closed, false);

  const sb2 = sandbox();
  addUser(sb2, "做事");
  addAssistant(sb2, 300000);
  const f2 = writeProgress(sb2);
  post(sb2, "Write", { file_path: f2, content: "..." });
  fs.unlinkSync(f2);
  post(sb2, "Read", { file_path: "/a" });
  run("precompact.js", sb2, { hook_event_name: "PreCompact", trigger: "auto" });
  assert.strictEqual(state(sb2).closed, false, "压缩后恢复");

  const sb3 = sandbox();
  addUser(sb3, "做事");
  addAssistant(sb3, 300000);
  const f3 = writeProgress(sb3);
  post(sb3, "Write", { file_path: f3, content: "..." });
  fs.unlinkSync(f3);
  post(sb3, "Read", { file_path: "/a" });
  writeProgress(sb3); // 旧档回来（stash pop、改名回来）
  post(sb3, "Read", { file_path: "/b" });
  assert.strictEqual(state(sb3).closed, false);
  assert.strictEqual(state(sb3).path, f3);
});

test("记错的实际压缩点：被证明太早就删掉，之后不再提早提醒", () => {
  const sb = sandbox();
  withEnv({ HOME: sb.home }, () => require("./handoff-lib").recordObserved(sb.root, { model: MODEL, tokens: 300000, at: Date.now() }, Date.now(), 400000));
  addUser(sb, "做事");
  addAssistant(sb, 330000);
  post(sb, "Read", { file_path: "/a" });
  const obs = JSON.parse(fs.readFileSync(path.join(hdir(sb), "observed.json"), "utf8"));
  assert.ok(!((MODEL + "@400000") in obs));
});

test("修正过的点只套在同一个模型：中途换模型照新模型算", () => {
  const sb = sandbox();
  addUser(sb, "做事");
  addAssistant(sb, 200000, null, 0, "claude-sonnet-4-5-20250929"); // 推算 167K → 修正到 1M
  post(sb, "Read", { file_path: "/a" });
  assert.strictEqual(state(sb).raisedModel, "claude-sonnet-4-5-20250929");
  addAssistant(sb, 300000, null, 0, "claude-opus-5-5"); // 换成 367K 的模型
  assert.match(ctx(post(sb, "Agent", { description: "x", prompt: "y" })), /進入自動交接/);
});

test("结案暂停：context 变小（压缩前 hook 没存到）也结束；压缩时已删的进度档不再记着", () => {
  const sb = sandbox();
  addUser(sb, "做事");
  addAssistant(sb, 300000);
  const f = writeProgress(sb);
  post(sb, "Write", { file_path: f, content: "..." });
  fs.unlinkSync(f);
  post(sb, "Read", { file_path: "/a" });
  assert.strictEqual(state(sb).closed, true);
  addAssistant(sb, 60000);
  post(sb, "Read", { file_path: "/b" });
  addAssistant(sb, 290000);
  assert.match(ctx(post(sb, "Agent", { description: "x", prompt: "y" })), /進入自動交接/);

  const sb2 = sandbox();
  addUser(sb2, "做事");
  addAssistant(sb2, 200000);
  const f2 = writeProgress(sb2);
  post(sb2, "Write", { file_path: f2, content: "..." });
  fs.unlinkSync(f2);
  run("precompact.js", sb2, { hook_event_name: "PreCompact", trigger: "auto" });
  assert.strictEqual(state(sb2).path, "");
});

// ---------- 总表同步（overview-sync.js） ----------

function sync(sb, extra) {
  return run("overview-sync.js", sb, Object.assign({ hook_event_name: "Stop", stop_hook_active: false }, extra || {}));
}

function writeOverview(sb, progressName, oldMs) {
  const f = path.join(sb.root, ".claude", "overview.md");
  fs.writeFileSync(
    f,
    "# 總表：測試\n- 狀態：進行中\n\n## 工項\n| 編號 | 工項 | 狀態 | 等你 | 細節 |\n|---|---|---|---|---|\n" +
      `| P1 | 甲 | 排隊 | — | — |\n| P2 | 乙 | 進行中 | — | 進度檔 .claude/state/${progressName} |\n`
  );
  const t = (Date.now() - (oldMs || 3600000)) / 1000;
  fs.utimesSync(f, t, t);
  return f;
}

test("总表同步：这一轮改了进度档、总表没动 → 挡一次，指出是哪一行；30 分钟内不再挡", () => {
  const sb = sandbox();
  writeOverview(sb, "task.md");
  const f = path.join(sb.root, ".claude", "state", "task.md");
  addUser(sb, "做事", 60000);
  addAssistant(sb, 100000, [{ type: "tool_use", name: "Edit", input: { file_path: f } }], 30000);
  const out = sync(sb);
  assert.strictEqual(out.decision, "block");
  assert.match(out.reason, /總表 P2 那一行/);
  assert.match(out.reason, /照原本要說的話結束這一輪/);
  assert.strictEqual(sync(sb), null, "30 分钟内不再挡");
  assert.strictEqual(sync(sb, { stop_hook_active: true }), null);
});

test("总表同步：本轮已经动过总表、没做事、没有总表、关掉设定 → 不挡", () => {
  const sb = sandbox();
  const ov = writeOverview(sb, "task.md");
  const f = path.join(sb.root, ".claude", "state", "task.md");
  addUser(sb, "做事", 60000);
  addAssistant(sb, 100000, [{ type: "tool_use", name: "Edit", input: { file_path: f } }, { type: "tool_use", name: "Edit", input: { file_path: ov } }], 30000);
  assert.strictEqual(sync(sb), null, "本轮已经改过总表");

  const sb1 = sandbox();
  const ov1 = writeOverview(sb1, "task.md");
  addUser(sb1, "做事", 60000);
  addAssistant(sb1, 100000, [{ type: "tool_use", name: "Edit", input: { file_path: path.join(sb1.root, ".claude", "state", "task.md") } }], 30000);
  fs.utimesSync(ov1, Date.now() / 1000, Date.now() / 1000); // 别的对话刚改过总表
  assert.strictEqual(sync(sb1).decision, "block", "别的对话改过总表，不代表这一行更新了");

  const sb2 = sandbox();
  writeOverview(sb2, "task.md");
  addUser(sb2, "問題", 60000);
  addAssistant(sb2, 100000, [{ type: "tool_use", name: "Read", input: { file_path: "/x" } }], 30000);
  assert.strictEqual(sync(sb2), null, "没改进度档也没 commit");

  const sb3 = sandbox();
  addUser(sb3, "做事", 60000);
  addAssistant(sb3, 100000, [{ type: "tool_use", name: "Bash", input: { command: "git commit -m x" } }], 30000);
  assert.strictEqual(sync(sb3), null, "没有总表");

  const sb4 = sandbox();
  writeOverview(sb4, "task.md");
  fs.writeFileSync(path.join(sb4.root, ".claude", "engineering-discipline.config.json"), JSON.stringify({ overviewSync: false }));
  addUser(sb4, "做事", 60000);
  addAssistant(sb4, 100000, [{ type: "tool_use", name: "Bash", input: { command: "git commit -m x" } }], 30000);
  assert.strictEqual(sync(sb4), null, "设定关掉");
});

test("总表同步：只有 commit 时用这个对话记下的进度档找那一行；进度档不在总表里就请它补进细节栏", () => {
  const sb = sandbox();
  writeOverview(sb, "task.md");
  const f = writeProgress(sb, "task.md");
  addUser(sb, "做事", 120000);
  addAssistant(sb, 100000, [{ type: "text", text: "x" }], 110000);
  post(sb, "Write", { file_path: f, content: "..." }); // 记下这个对话的进度档
  addUser(sb, "再做", 60000);
  addAssistant(sb, 100000, [{ type: "tool_use", name: "Bash", input: { command: "git -C wt commit -am x" } }], 30000);
  const out = sync(sb);
  assert.match(out.reason, /這一輪 commit 了/);
  assert.match(out.reason, /總表 P2 那一行/);

  const sb2 = sandbox();
  writeOverview(sb2, "task.md");
  const g = path.join(sb2.root, ".claude", "state", "other.md");
  addUser(sb2, "做事", 60000);
  addAssistant(sb2, 100000, [{ type: "tool_use", name: "Write", input: { file_path: g } }], 30000);
  const r2 = sync(sb2).reason;
  assert.match(r2, /還沒有任何一行提到 other.md/);
  assert.match(r2, /不屬於總表任何一項/);
  assert.ok(r2.includes(path.join(sb2.root, ".claude", "overview.md")), "总表写绝对路径");
  // 30 分钟后同一个找不到的档不再提醒（调度、跟总表无关的对话）
  const tf = path.join(sb2.home, ".claude", "engineering-discipline", "overview-sync", "s1.json");
  const th = JSON.parse(fs.readFileSync(tf, "utf8"));
  th.at = Date.now() - 31 * 60000;
  fs.writeFileSync(tf, JSON.stringify(th));
  assert.strictEqual(sync(sb2), null);
});

test("总表同步：只有 commit、这个对话没写过进度档 → 不挡；不碰自动交接的状态档", () => {
  const sb = sandbox();
  writeOverview(sb, "task.md");
  addUser(sb, "做事", 60000);
  addAssistant(sb, 100000, [{ type: "tool_use", name: "Bash", input: { command: "git commit -m x" } }], 30000);
  assert.strictEqual(sync(sb), null);

  const sb2 = sandbox();
  writeOverview(sb2, "task.md");
  addUser(sb2, "做事", 60000);
  addAssistant(sb2, 300000, [{ type: "tool_use", name: "Edit", input: { file_path: path.join(sb2.root, ".claude", "state", "task.md") } }], 30000);
  const before = state(sb2);
  sync(sb2);
  assert.deepStrictEqual(state(sb2), before, "overview-sync 不写 context-watch 的状态档");
});

test("总表同步：档名要完整比对，ui.md 不会配到 guild-ui.md", () => {
  const o = require("./overview-sync");
  const t = "| P1 | a | 排隊 | — | 進度檔 .claude/state/guild-ui.md |\n| P2 | b | 排隊 | — | 進度檔 .claude/state/ui.md |";
  assert.strictEqual(o.rowFor(t, "/p/.claude/state/ui.md"), "P2");
  assert.strictEqual(o.rowFor(t, "C:\\p\\.claude\\state\\guild-ui.md"), "P1");
  assert.strictEqual(o.rowFor(t, "/p/.claude/state/i.md"), "");
  assert.strictEqual(o.rowFor("| X3 | c | 排隊 | — | 進度檔：ui.md |", "/p/.claude/state/ui.md"), "X3");
});

// ---------- 调度：背景对话挡选择题视窗、dispatch-watch ----------

test("bg-ask-gate：背景对话（有 CLAUDE_JOB_DIR、没有 ATTENDED=1）挡选择题视窗；前景放行", () => {
  const g = require("./bg-ask-gate");
  const ask = { tool_name: "AskUserQuestion", tool_input: {} };
  assert.strictEqual(g.decide(ask, {}), null);
  assert.strictEqual(g.decide(ask, { CLAUDE_CODE_SESSION_ATTENDED: "1" }), null);
  const d = g.decide(ask, { CLAUDE_JOB_DIR: "/x/.claude/jobs/1" });
  assert.strictEqual(d.hookSpecificOutput.permissionDecision, "deny");
  assert.match(d.hookSpecificOutput.permissionDecisionReason, /一般文字/);
  assert.ok(g.decide(ask, { CLAUDE_CODE_SESSION_ATTENDED: "0", CLAUDE_JOB_DIR: "/x" }));
  assert.strictEqual(g.decide(ask, { CLAUDE_CODE_SESSION_ATTENDED: "0" }), null, "只有 ATTENDED=0、没有 JOB_DIR 不算");
  assert.strictEqual(g.decide(ask, { CLAUDE_CODE_SESSION_ATTENDED: "1", CLAUDE_JOB_DIR: "/x" }), null, "有人看着就不算（JOB_DIR 漏出去的情况）");
  assert.strictEqual(g.decide({ tool_name: "Bash" }, { CLAUDE_JOB_DIR: "/x" }), null);
  const r = spawnSync("node", [path.join(SCRIPTS, "bg-ask-gate.js")], { input: JSON.stringify(ask), env: Object.assign({}, process.env, { CLAUDE_JOB_DIR: "/x", CLAUDE_CODE_SESSION_ATTENDED: "0" }), encoding: "utf8" });
  assert.strictEqual(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, "deny");
});

function fakeClaude() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ed-fake-claude-"));
  const state = path.join(dir, "agents.json");
  const bin = path.join(dir, "claude");
  fs.writeFileSync(
    bin,
    "#!/usr/bin/env node\n" +
      "const fs=require('fs');const a=process.argv.slice(2);\n" +
      `const st=${JSON.stringify(state)};\n` +
      "if(fs.existsSync(st+'.fail')){process.exit(1)}\n" +
      "if(a[0]==='agents'){fs.appendFileSync(st+'.calls','x');process.stdout.write(fs.readFileSync(st,'utf8'))}\n" +
      "else if(a[0]==='logs'){if(fs.existsSync(st+'.slowlogs')){const e=Date.now()+Number(fs.readFileSync(st+'.slowlogs','utf8'));while(Date.now()<e){}}process.stdout.write('\\x1b[>1u\\x1b[1m工作中\\x1b[0m\\r\\n寫好了 one.txt\\n\\x1b]0;title\\x07P5 完成\\n\\x1b7\\x1b(B')}\n"
  );
  fs.chmodSync(bin, 0o755);
  return { dir, state, bin };
}

function polls(fc) {
  try {
    return fs.readFileSync(fc.state + ".calls", "utf8").length;
  } catch (_) {
    return 0;
  }
}

/** 等假的 claude 被查过至少 n 次（watcher 的第一次查询已经做完）才继续，不靠固定时间差 */
async function afterPolls(fc, n) {
  const f = fc.state + ".calls";
  for (let i = 0; i < 600; i++) {
    try {
      if (fs.readFileSync(f, "utf8").length >= n) return;
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 50));
  }
}

function watch(fc, args, onStart, extraEnv) {
  return new Promise((resolve) => {
    const { spawn } = require("child_process");
    const p = spawn("node", [path.join(SCRIPTS, "dispatch-watch.js"), ...args], {
      env: Object.assign({}, process.env, { CLAUDE_BIN: fc.bin, DISPATCH_WATCH_SLEEP_MS: "200", CLAUDE_PROJECT_DIR: fc.dir }, extraEnv || {}),
    });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.on("close", (code) => resolve({ code, out }));
    if (onStart) setTimeout(onStart, 500);
  });
}

test("dispatch-watch：在做事的停下来就结束，印出判读、总表那一行、去掉控制码的 log；只收编号字元", async () => {
  const fc = fakeClaude();
  const sb = sandbox();
  fs.writeFileSync(path.join(sb.root, ".claude", "overview.md"), "# 總表：t\n\n## 工項\n| 編號 | 工項 | 狀態 | 等你 | 細節 |\n|---|---|---|---|---|\n| P5 | 甲 | 完成 | — | — |\n");
  const agents = [
    { id: "aaaa1111", name: "P5", status: "busy", state: "working" },
    { id: "bbbb2222", name: "P6", status: "busy", state: "working" },
  ];
  fs.writeFileSync(fc.state, JSON.stringify(agents));
  const r = await watch(fc, ["P5=aaaa1111", "P6=bbbb2222", "--max-minutes", "1", "x;rm"], () => {
    agents[0] = { id: "aaaa1111", name: "P5", status: "idle", state: "blocked" };
    fs.writeFileSync(fc.state, JSON.stringify(agents));
  }, { CLAUDE_PROJECT_DIR: sb.root });
  assert.strictEqual(r.code, 0);
  assert.match(r.out, /P5（aaaa1111，P5）：idle \/ blocked/);
  assert.match(r.out, /總表那一行：\| P5 \| 甲 \| 完成/);
  assert.match(r.out, /P5 完成/);
  assert.ok(!/[\x00-\x08\x0b-\x1f]/.test(r.out.replace(/\n/g, "")), "去掉终端控制码");
  assert.ok(!/P6（/.test(r.out), "还在做事的不列");
});

test("dispatch-watch：一开始就停着的、编号找不到的，过了缓冲时间就报；都在做事就超时 exit 2；claude 跑不出来 exit 3", async () => {
  const fc = fakeClaude();
  fs.writeFileSync(fc.state, JSON.stringify([{ id: "aaaa1111", status: "idle", state: "blocked" }]));
  const r = await watch(fc, ["P5=aaaa1111", "--grace", "0", "--max-minutes", "1"]);
  assert.strictEqual(r.code, 0, "一开始就停着的");
  assert.match(r.out, /停下來了/);
  const r2 = await watch(fc, ["P7=cccc3333", "--grace", "0", "--max-minutes", "1"]);
  assert.strictEqual(r2.code, 0);
  assert.match(r2.out, /不在清單上/);

  fs.writeFileSync(fc.state, JSON.stringify([{ id: "aaaa1111", status: "busy", state: "working" }]));
  const r3 = await watch(fc, ["aaaa1111", "--max-minutes", "0.01"]);
  assert.strictEqual(r3.code, 2);
  assert.match(r3.out, /沒有變化。還在做事：/);

  fs.writeFileSync(fc.state + ".fail", "");
  const r4 = await watch(fc, ["aaaa1111", "--max-minutes", "1"]);
  assert.strictEqual(r4.code, 3);
});

test("dispatch-watch：判读、编号比对、真实一点的控制码、参数", () => {
  const w = require("./dispatch-watch");
  assert.match(w.meaning({ status: "waiting", state: "blocked", waitingFor: "input needed" }), /claude attach/);
  assert.match(w.meaning(w.snap(undefined)), /不在清單上/);
  assert.match(w.meaning({ status: "", state: "failed", waitingFor: "" }), /失敗/);
  const list = [{ id: "aaaa1111" }, { id: "aaaa2222" }];
  assert.strictEqual(w.find(list, "aaaa"), undefined, "不足 8 码不做前缀比对");
  assert.strictEqual(w.find(list, "aaaa2222").id, "aaaa2222");
  assert.strictEqual(w.find(list, "aaaa2222-full-uuid").id, "aaaa2222");
  const raw = "\x1b[>1u\x1b[?2004h\x1b7\x1b(B\x1b=\x1bP1;2|data\x1b\\\x1b]0;title\x07\x1b[38;5;12m寫好了\x1b[0m\r\nP5 完成\x1b8\x1b[<u";
  assert.strictEqual(w.cleanLog(raw), "寫好了\nP5 完成");
  const a = w.parseArgs(["--every", "abc", "P5=aaaa1111", "bad id", "Q1=aaaa1111"], { dispatch: { pollSeconds: 40 } });
  assert.strictEqual(a.every, 40, "看不懂的值用设定的预设");
  assert.deepStrictEqual(a.watch, [{ item: "P5", id: "aaaa1111", parked: false }]);
});

test("loadConfig：dispatch 设定逐栏覆盖；worktree 里没有设定档时读主资料夹那一份", () => {
  const sb = sandbox();
  const lib = require("./lib");
  fs.writeFileSync(path.join(sb.root, ".claude", "engineering-discipline.config.json"), JSON.stringify({ dispatch: { maxParallel: 5, pollSeconds: 2 } }));
  const prevHome = process.env.HOME;
  process.env.HOME = sb.home;
  let cfg, wtCfg;
  try {
    cfg = lib.loadConfig(sb.root);
    const wt = path.join(sb.root, ".claude", "worktrees", "p5");
    sb.git("worktree", "add", "-q", wt, "-b", "dispatch/p5");
    wtCfg = lib.loadConfig(wt);
  } finally {
    process.env.HOME = prevHome;
  }
  assert.strictEqual(wtCfg.dispatch.maxParallel, 5, "worktree 读主资料夹的设定");
  assert.strictEqual(cfg.dispatch.maxParallel, 5);
  assert.strictEqual(cfg.dispatch.pollSeconds, 30, "低于 5 秒不收");
  assert.strictEqual(lib.DEFAULT_CONFIG.dispatch.maxParallel, 3);
});

test("dispatch-watch：:parked 的停着不报，等它又做事再停下来才报", async () => {
  const fc = fakeClaude();
  const agents = [{ id: "aaaa1111", status: "idle", state: "blocked" }];
  fs.writeFileSync(fc.state, JSON.stringify(agents));
  const r0 = await watch(fc, ["P5=aaaa1111:parked", "--grace", "0", "--max-minutes", "0.02"]);
  assert.strictEqual(r0.code, 2, "停着不报");
  let step = 0;
  const r = await watch(fc, ["P5=aaaa1111:parked", "--grace", "0", "--max-minutes", "1"], async () => {
    const n = polls(fc);
    await afterPolls(fc, n + 1);
    fs.writeFileSync(fc.state, JSON.stringify([{ id: "aaaa1111", status: "busy", state: "working" }]));
    await afterPolls(fc, polls(fc) + 2); // 确定被看到在做事
    fs.writeFileSync(fc.state, JSON.stringify([{ id: "aaaa1111", status: "idle", state: "blocked" }]));
    step = 1;
  });
  assert.strictEqual(step, 1);
  assert.strictEqual(r.code, 0, "又做事再停下来就报");
  const w = require("./dispatch-watch");
  assert.match(w.meaning({ status: "idle", state: "blocked", waitingFor: "x" }), /停下來了/, "只有 status waiting 才算卡在视窗");
});

test("mainRoot：只有 linked worktree 才推回主资料夹；子资料夹、一般 checkout 不推；local 设定在 worktree 里也读得到", () => {
  const sb = sandbox();
  const lib = require("./lib");
  const sub = path.join(sb.root, "sub");
  fs.mkdirSync(sub);
  assert.strictEqual(lib.mainRoot(sb.root), null);
  assert.strictEqual(lib.mainRoot(sub), null, "子资料夹不往上找");
  const wt = path.join(sb.root, ".claude", "worktrees", "p9");
  sb.git("worktree", "add", "-q", wt, "-b", "dispatch/p9");
  assert.strictEqual(fs.realpathSync(lib.mainRoot(wt)), fs.realpathSync(sb.root));
  fs.mkdirSync(path.join(wt, ".claude"), { recursive: true });
  fs.writeFileSync(path.join(wt, ".claude", "engineering-discipline.config.json"), JSON.stringify({ dispatch: { maxParallel: 2 } }));
  fs.writeFileSync(path.join(sb.root, ".claude", "engineering-discipline.config.local.json"), JSON.stringify({ overviewSync: false }));
  const prevHome = process.env.HOME;
  process.env.HOME = sb.home;
  try {
    const cfg = lib.loadConfig(wt);
    assert.strictEqual(cfg.dispatch.maxParallel, 2, "worktree 有的用 worktree 的");
    assert.strictEqual(cfg.overviewSync, false, "worktree 没有的 local 读主资料夹的");
  } finally {
    process.env.HOME = prevHome;
  }
});

test("session-start：背景对话不算不在场模式，附背景对话说明；前景在 worktree 里看得到主资料夹的 away.md", () => {
  const sb = sandbox();
  fs.writeFileSync(path.join(sb.root, ".claude", "state", "away.md"), "# away\n");
  const wt = path.join(sb.root, ".claude", "worktrees", "p8");
  sb.git("worktree", "add", "-q", wt, "-b", "dispatch/p8");
  const runSS = (env) => {
    const r = spawnSync("node", [path.join(SCRIPTS, "session-start.js")], {
      input: JSON.stringify({ hook_event_name: "SessionStart", source: "startup", session_id: "s1" }),
      env: Object.assign(env_(sb), { CLAUDE_PROJECT_DIR: wt }, env),
      encoding: "utf8",
      timeout: 20000,
    });
    return JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  };
  const bg = runSS({ CLAUDE_JOB_DIR: "/x/.claude/jobs/1", CLAUDE_CODE_SESSION_ATTENDED: "0" });
  assert.ok(!/不在場模式進行中/.test(bg), "背景对话不收不在场说明");
  assert.match(bg, /這是背景對話/);
  const fg = runSS({ CLAUDE_CODE_SESSION_ATTENDED: "1" });
  assert.match(fg, /不在場模式進行中/);
  assert.ok(!/這是背景對話/.test(fg));
});

test("dispatch-watch：:parked 没被看到在做事、但样子变了（很快做完、失败、不见）也会报", async () => {
  for (const after of [[{ id: "aaaa1111", status: "idle", state: "done" }], [{ id: "aaaa1111", status: "idle", state: "failed" }], []]) {
    const fc = fakeClaude();
    fs.writeFileSync(fc.state, JSON.stringify([{ id: "aaaa1111", status: "waiting", state: "blocked", waitingFor: "input needed" }]));
    const r = await watch(fc, ["P5=aaaa1111:parked", "--grace", "0", "--max-minutes", "1"], async () => {
      await afterPolls(fc, 1);
      fs.writeFileSync(fc.state, JSON.stringify(after));
    });
    assert.strictEqual(r.code, 0, JSON.stringify(after));
  }
  const fc = fakeClaude();
  fs.writeFileSync(fc.state, JSON.stringify([{ id: "aaaa1111", status: "idle", state: "blocked" }, { id: "bbbb2222", status: "busy", state: "working" }]));
  const r = await watch(fc, ["P5=aaaa1111:parked", "P6=bbbb2222", "--grace", "0", "--max-minutes", "0.02"]);
  assert.strictEqual(r.code, 2);
  assert.match(r.out, /仍停著等用戶/);
  assert.match(r.out, /還在做事：P6/);
});

test("mainRoot／findOverview：路径经过符号连结的子资料夹不误判成 worktree；总表从子资料夹找得到", () => {
  const sb = sandbox();
  const link = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "edlink-")), "l");
  fs.symlinkSync(sb.root, link);
  const sub = path.join(link, "a", "b");
  fs.mkdirSync(sub, { recursive: true });
  delete require.cache[require.resolve("./lib")];
  const lib = require("./lib");
  assert.strictEqual(lib.mainRoot(sub), null, "符号连结底下的子资料夹不是 worktree");
  fs.writeFileSync(path.join(sb.root, ".claude", "overview.md"), "# 總表\n");
  const prev = process.env.CLAUDE_PROJECT_DIR;
  process.env.CLAUDE_PROJECT_DIR = sub;
  try {
    const f = lib.findOverview();
    assert.ok(f && fs.realpathSync(f) === fs.realpathSync(path.join(sb.root, ".claude", "overview.md")), "子资料夹找得到总表");
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_PROJECT_DIR;
    else process.env.CLAUDE_PROJECT_DIR = prev;
  }
});

test("dispatch-watch：:parked 的基准存档——两个 watcher 之间做完了，下一个一开就报；总表那一行读到空的不算变", async () => {
  const fc = fakeClaude();
  fs.mkdirSync(path.join(fc.dir, ".claude"), { recursive: true });
  const ov = path.join(fc.dir, ".claude", "overview.md");
  fs.writeFileSync(ov, "| 編號 | 狀態 |\n|---|---|\n| P5 | 等你 |\n");
  fs.writeFileSync(fc.state, JSON.stringify([{ id: "aaaa1111", status: "idle", state: "blocked" }]));
  const r0 = await watch(fc, ["P5=aaaa1111:parked", "--max-minutes", "0.01"]);
  assert.strictEqual(r0.code, 2);
  assert.match(r0.out, /總表：\| P5 \| 等你 \|/, "exit 2 也印总表那一行");
  const saved = JSON.parse(fs.readFileSync(path.join(fc.dir, ".claude", "state", "dispatch-watch.json"), "utf8"));
  assert.ok(saved.aaaa1111 && /等你/.test(saved.aaaa1111.row));
  // 总表那一行暂时读不到（别的对话正在写）：不报
  fs.writeFileSync(ov, "| 編號 | 狀態 |\n|---|---|\n");
  const r1 = await watch(fc, ["P5=aaaa1111:parked", "--max-minutes", "0.01"]);
  assert.strictEqual(r1.code, 2, "读到空的那一行不算变");
  // 空档里用户 attach 回答、它做完：下一个 watcher 一开就报
  fs.writeFileSync(ov, "| 編號 | 狀態 |\n|---|---|\n| P5 | 完成 |\n");
  const r2 = await watch(fc, ["P5=aaaa1111:parked", "--max-minutes", "1"]);
  assert.strictEqual(r2.code, 0, "跟存档的基准不同就报");
  // 没有基准、一看就不见了：直接报
  const fc2 = fakeClaude();
  fs.writeFileSync(fc2.state, "[]");
  const r3 = await watch(fc2, ["P5=aaaa1111:parked", "--max-minutes", "1"]);
  assert.strictEqual(r3.code, 0);
});

test("mainRoot：符号连结直接指到子资料夹，也不误判、不读到别的 repo", () => {
  const sb = sandbox();
  const sub = path.join(sb.root, "a", "b");
  fs.mkdirSync(sub, { recursive: true });
  const other = sandbox();
  const link = path.join(other.root, "x", "sub");
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(sub, link);
  fs.writeFileSync(path.join(other.root, ".claude", "overview.md"), "# other\n");
  fs.writeFileSync(path.join(sb.root, ".claude", "overview.md"), "# mine\n");
  delete require.cache[require.resolve("./lib")];
  const lib = require("./lib");
  assert.strictEqual(lib.mainRoot(link), null);
  const prev = process.env.CLAUDE_PROJECT_DIR;
  process.env.CLAUDE_PROJECT_DIR = link;
  try {
    assert.strictEqual(fs.readFileSync(lib.findOverview(), "utf8"), "# mine\n");
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_PROJECT_DIR;
    else process.env.CLAUDE_PROJECT_DIR = prev;
  }
});

test("dispatch-watch：:parked 基准那时总表那一行读到空的，之后读到了补上，再变就报", async () => {
  const fc = fakeClaude();
  fs.mkdirSync(path.join(fc.dir, ".claude"), { recursive: true });
  const ov = path.join(fc.dir, ".claude", "overview.md");
  fs.writeFileSync(ov, "| 編號 | 狀態 |\n|---|---|\n");
  fs.writeFileSync(fc.state, JSON.stringify([{ id: "aaaa1111", status: "idle", state: "blocked" }]));
  const r = await watch(fc, ["P5=aaaa1111:parked", "--max-minutes", "1"], async () => {
    await afterPolls(fc, 1);
    fs.writeFileSync(ov, "| 編號 | 狀態 |\n|---|---|\n| P5 | 等你 |\n");
    await afterPolls(fc, polls(fc) + 2);
    fs.writeFileSync(ov, "| 編號 | 狀態 |\n|---|---|\n| P5 | 完成 |\n");
  });
  assert.strictEqual(r.code, 0);
  assert.match(r.out, /完成/);
});

test("report-check-gate：发布决策报告前跑 build.py --check，没过挡下、过了放行；不是报告、不是 artifact 工具、关掉、没有 python 都放行", () => {
  const sb = sandbox();
  const good = fs.readFileSync(path.join(SCRIPTS, "..", "skills", "decision-report", "examples", "progress-decisions.html"), "utf8");
  const bad = good.replace(/<span>進度<\/span><b>\d+<\/b>/, "<span>進度</span><b>99</b>");
  assert.notStrictEqual(bad, good);
  fs.writeFileSync(path.join(sb.root, "good.html"), good);
  fs.writeFileSync(path.join(sb.root, "bad.html"), bad);
  fs.writeFileSync(path.join(sb.root, "page.html"), "<!DOCTYPE html><html><body>總表頁面</body></html>");
  const gate = (tool_name, tool_input, extra) => {
    const r = spawnSync(process.execPath, [path.join(SCRIPTS, "report-check-gate.js")], {
      input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name, tool_input, cwd: sb.root }),
      env: Object.assign(env_(sb), { CLAUDE_PROJECT_DIR: sb.root }, extra || {}),
      encoding: "utf8",
      timeout: 30000,
    });
    if (!r.stdout.trim()) return "allow";
    const o = JSON.parse(r.stdout).hookSpecificOutput;
    assert.strictEqual(o.permissionDecision, "deny");
    return o.permissionDecisionReason;
  };
  // 内容直接放参数
  assert.strictEqual(gate("mcp__claude-artifacts__publish_version", { content: good, title: "P5" }), "allow");
  assert.match(gate("mcp__claude-artifacts__publish_version", { content: good.replace("【補寫】", "") }), /標題開頭要標【新頁】/, "提案卡没标新页／补写挡下");
  const why = gate("mcp__claude-artifacts__publish_version", { content: bad, slug: "x", base_version: "1" });
  assert.match(why, /沒照模板/);
  assert.match(why, /鈕上寫 99/, "附检查结果");
  // 档案路径（绝对、相对、放在 files 阵列里）
  assert.match(gate("mcp__claude-artifacts__publish_files", { files: [{ as: "index.html", path: path.join(sb.root, "bad.html") }] }), /鈕上寫 99/);
  assert.match(gate("Artifact", { action: "publish", path: "bad.html" }), /鈕上寫 99/);
  assert.strictEqual(gate("Artifact", { action: "publish", path: "good.html" }), "allow");
  // 不是报告、不是 artifact 工具、只改几个字
  assert.strictEqual(gate("Artifact", { path: "page.html" }), "allow");
  assert.strictEqual(gate("Write", { file_path: path.join(sb.root, "bad.html"), content: bad }), "allow");
  assert.strictEqual(gate("mcp__claude-artifacts__edit_version", { edits: [{ old_text: "<b>2</b>", new_text: "<b>99</b>" }] }), "allow");
  // 读、列、artifact 里的路径（as）都不是本机发布：放行
  fs.writeFileSync(path.join(sb.root, "index.html"), bad);
  assert.strictEqual(gate("mcp__claude-artifacts__read_file", { slug: "x", path: "index.html" }), "allow");
  assert.strictEqual(gate("mcp__claude-artifacts__list_files", { slug: "x", path: "index.html" }), "allow");
  assert.strictEqual(gate("Artifact", { action: "read", path: "index.html" }), "allow");
  assert.strictEqual(gate("mcp__claude-artifacts__publish_files", { files: [{ as: "index.html", path: path.join(sb.root, "page.html") }] }), "allow");
  // Artifact 的 root 与 edits
  const scratch = path.join(sb.dir, "scratch");
  fs.mkdirSync(scratch);
  fs.writeFileSync(path.join(scratch, "r.html"), bad);
  fs.writeFileSync(path.join(sb.root, "r.html"), good);
  assert.match(gate("Artifact", { file_path: "r.html", root: scratch }), /鈕上寫 99/, "相对 root 找档");
  const fix = [{ old_str: "<span>進度</span><b>99</b>", new_str: "<span>進度</span><b>2</b>" }];
  assert.strictEqual(gate("Artifact", { file_path: "r.html", root: scratch, edits: fix }), "allow", "edits 修好的放行");
  const breakIt = [{ old_str: "<span>進度</span><b>2</b>", new_str: "<span>進度</span><b>99</b>" }];
  const viaEdits = gate("Artifact", { file_path: "good.html", edits: breakIt });
  assert.match(viaEdits, /鈕上寫 99/, "edits 改坏的挡下");
  assert.match(viaEdits, /都是這次 edits 造成的/);
  // 本机档本身就没过（旧报告碰到新规则）：不怪 edits
  const harmless = [{ old_str: "<span>進度</span><b>99</b>", new_str: "<span>進度</span><b>99</b> " }];
  const own = gate("Artifact", { file_path: "bad.html", edits: harmless });
  assert.match(own, /本機檔案本身就沒照模板/);
  assert.match(own, /連同上面的問題/);
  assert.ok(!/再發佈一次。/.test(own), "带 edits 的不接通用那句");
  const both = gate("Artifact", { file_path: "bad.html", edits: [{ old_str: "【補寫】", new_str: "" }] });
  assert.match(both, /標題開頭要標/);
  assert.match(both, /本機檔案本身就沒照模板/);
  assert.ok(!/ed-report-/.test(viaEdits), "不露出已删的暂存档路径");
  assert.strictEqual(gate("Artifact", { file_path: "bad.html", edits: [{ old_str: "找不到的字", new_str: "x" }] }), "allow", "套不上就放行");
  // 没有 python：放行
  assert.strictEqual(gate("Artifact", { path: "bad.html" }, { PATH: path.join(sb.dir, "nobin") }), "allow");
  // 只有跑不动 build.py 的 python（例如 Python 2 的 SyntaxError）：放行，不当成报告没过
  const fakeBin = path.join(sb.dir, "fakepy");
  fs.mkdirSync(fakeBin);
  for (const n of ["python3", "python"]) {
    fs.writeFileSync(path.join(fakeBin, n), '#!/bin/sh\necho \'  File "build.py", line 99\' >&2\necho "SyntaxError: invalid syntax" >&2\nexit 1\n');
    fs.chmodSync(path.join(fakeBin, n), 0o755);
  }
  if (process.platform !== "win32") assert.strictEqual(gate("Artifact", { path: "bad.html" }, { PATH: fakeBin }), "allow");
  // 设定关掉
  fs.writeFileSync(path.join(sb.root, ".claude", "engineering-discipline.config.json"), JSON.stringify({ reportCheck: false }));
  assert.strictEqual(gate("Artifact", { path: "bad.html" }), "allow");
});

test("dispatch-watch／overview-sync：子项编号 P3-1 认得", () => {
  const w = require("./dispatch-watch");
  const a = w.parseArgs(["P3-1=aaaa1111", "P3-2=bbbb2222:parked", "p3-3=cccc3333"], { dispatch: { pollSeconds: 30 } });
  assert.deepStrictEqual(
    a.watch.map((x) => [x.item, x.id, x.parked]),
    [["P3-1", "aaaa1111", false], ["P3-2", "bbbb2222", true], ["P3-3", "cccc3333", false]]
  );
  const sync = require("./overview-sync");
  if (sync.rowFor) {
    const ov = "| P3 | 大 | 進行中 | — | 進度檔 .claude/state/p3.md |\n| P3-1 | 小 | 進行中 | — | 進度檔 .claude/state/p3-1.md |\n";
    assert.strictEqual(sync.rowFor(ov, ".claude/state/p3-1.md"), "P3-1");
    assert.strictEqual(sync.rowFor(ov, ".claude/state/p3.md"), "P3");
  }
});

test("dispatch-watch：新开一个，旧的就安静结束（exit 4），不重复报", async () => {
  const fc = fakeClaude();
  fs.writeFileSync(fc.state, JSON.stringify([{ id: "aaaa1111", status: "busy", state: "working" }]));
  const first = watch(fc, ["P5=aaaa1111", "--max-minutes", "1"]);
  await afterPolls(fc, 1);
  const second = watch(fc, ["P5=aaaa1111", "--max-minutes", "0.02"]);
  const r1 = await first;
  assert.strictEqual(r1.code, 4, "旧的被换掉");
  assert.match(r1.out, /另一個 dispatch-watch 已經接手/);
  const r2 = await second;
  assert.strictEqual(r2.code, 2, "新的照常盯到时间到");
});

test("dispatch-watch：--record 不同的两个 watcher 各盯各的，不互相踢掉", async () => {
  const fc = fakeClaude();
  fs.writeFileSync(fc.state, JSON.stringify([{ id: "aaaa1111", status: "busy", state: "working" }]));
  const a = watch(fc, ["--record", "p3-big", "P3-1=aaaa1111", "--max-minutes", "0.03"]);
  await afterPolls(fc, 1);
  const b = watch(fc, ["--record", "dispatch", "P5=aaaa1111", "--max-minutes", "0.02"]);
  const [ra, rb] = await Promise.all([a, b]);
  assert.strictEqual(ra.code, 2, "不同纪录名不会被踢掉");
  assert.strictEqual(rb.code, 2);
  assert.ok(fs.existsSync(path.join(fc.dir, ".claude", "state", "dispatch-watch.p3-big.owner")));
  assert.ok(fs.existsSync(path.join(fc.dir, ".claude", "state", "dispatch-watch.dispatch.json")));
});

test("dispatch-watch：组报告途中被换掉，旧的不报（exit 4），只由新的报一次；--record 名称取档名、中文也分得开", async () => {
  const w = require("./dispatch-watch");
  assert.strictEqual(w.recordName(".claude/state/dispatch.md"), "dispatch");
  assert.strictEqual(w.recordName("dispatch"), "dispatch");
  assert.strictEqual(w.recordName("C:\\x\\.claude\\state\\p3-manga.md"), "p3-manga");
  assert.strictEqual(w.recordName("漫畫在地化.md"), "漫畫在地化");
  assert.match(w.recordName("$$$"), /^h[0-9a-f]{10}$/);
  assert.strictEqual(w.recordName("🙂.md"), w.recordName(".claude/state/🙂.md"), "符号档名取档名后 hash 一致");
  assert.notStrictEqual(w.recordName("กิน"), w.recordName("กน"), "结合符号保留");
  assert.strictEqual(w.recordName("が".normalize("NFD")), w.recordName("が"), "NFD／NFC 一致");
  const fc = fakeClaude();
  fs.writeFileSync(fc.state, JSON.stringify([{ id: "aaaa1111", status: "idle", state: "blocked" }]));
  fs.writeFileSync(fc.state + ".slowlogs", "2500");
  const first = watch(fc, ["--record", "r", "P5=aaaa1111", "--grace", "0", "--max-minutes", "1"]);
  await afterPolls(fc, 1);
  await new Promise((r) => setTimeout(r, 600)); // 旧的正在跑 claude logs
  fs.unlinkSync(fc.state + ".slowlogs");
  const second = watch(fc, ["--record", "r", "P5=aaaa1111", "--grace", "0", "--max-minutes", "1"]);
  const [r1, r2] = await Promise.all([first, second]);
  assert.strictEqual(r1.code, 4, "旧的组完报告发现被换掉，不报");
  assert.ok(!/■ P5/.test(r1.out));
  assert.strictEqual(r2.code, 0);
  assert.match(r2.out, /■ P5/);
});

// ---------- 对话里列选项却没写进报告／总表（ask-gate.js） ----------

test("ask-gate：最后在对话列 a／b 选项、这一轮没写报告或总表 → 挡一次；有写、没选项、没总表、关掉 → 不挡", () => {
  const gate = (sb, extra) => run("ask-gate.js", sb, Object.assign({ hook_event_name: "Stop", stop_hook_active: false }, extra || {}));
  const opts = { type: "text", text: "要你選：\na：同時做（建議）\nb：先做 X9" };
  const sb = sandbox();
  writeOverview(sb, "task.md");
  addUser(sb, "幫我處理 X9、X10", 60000);
  addAssistant(sb, 100000, [{ type: "tool_use", name: "Read", input: { file_path: "/x" } }, opts], 30000);
  const out = gate(sb);
  assert.strictEqual(out.decision, "block");
  assert.match(out.reason, /總表的「## 等你決定」/);
  assert.match(out.reason, /傳給那一項的背景對話/);
  assert.strictEqual(gate(sb, { stop_hook_active: true }), null);

  for (const tool of [
    { name: "mcp__claude-artifacts__publish_version", input: { content: "x" } },
    { name: "Artifact", input: { file_path: "r.html" } },
    { name: "Edit", input: { file_path: path.join(sb.root, ".claude", "overview.md") } },
    { name: "Bash", input: { command: "python overview.py --page .claude/overview.md" } },
    { name: "SendMessage", input: { to: "X9", message: "請把這題寫進報告" } },
  ]) {
    const s2 = sandbox();
    writeOverview(s2, "task.md");
    addUser(s2, "做事", 60000);
    addAssistant(s2, 100000, [Object.assign({ type: "tool_use" }, tool), opts], 30000);
    assert.strictEqual(gate(s2), null, tool.name + " 算写进去了");
  }

  const s3 = sandbox();
  writeOverview(s3, "task.md");
  addUser(s3, "問題", 60000);
  addAssistant(s3, 100000, [opts, { type: "tool_use", name: "Read", input: { file_path: "/x" } }, { type: "text", text: "看完了，沒問題。" }], 30000);
  assert.strictEqual(gate(s3), null, "选项在工具呼叫之前，最后一段没有选项");

  const s4 = sandbox();
  addUser(s4, "問題", 60000);
  addAssistant(s4, 100000, [opts], 30000);
  assert.strictEqual(gate(s4), null, "没有总表");

  const s5 = sandbox();
  writeOverview(s5, "task.md");
  fs.writeFileSync(path.join(s5.root, ".claude", "engineering-discipline.config.json"), JSON.stringify({ askGate: false }));
  addUser(s5, "問題", 60000);
  addAssistant(s5, 100000, [opts], 30000);
  assert.strictEqual(gate(s5), null, "关掉");

  // 一段的起点：背景工作通知、别的对话转来的讯息都算新的一段，前面写过总表不算这一段写过
  const s6 = sandbox();
  writeOverview(s6, "task.md");
  addUser(s6, "總表-A1 a", 60000);
  addAssistant(s6, 100000, [{ type: "tool_use", name: "Edit", input: { file_path: path.join(s6.root, ".claude", "overview.md") } }], 50000);
  fs.appendFileSync(s6.transcript, JSON.stringify({ type: "user", origin: { kind: "task-notification" }, message: { role: "user", content: "<task-notification>done</task-notification>" } }) + "\n");
  addAssistant(s6, 100000, [{ type: "tool_use", name: "mcp__claude-artifacts__read_artifact", input: { slug: "x" } }, { type: "tool_use", name: "Bash", input: { command: "python overview.py --check .claude/overview.md" } }, opts], 30000);
  assert.strictEqual(gate(s6).decision, "block", "通知之后是新的一段；只读报告、只 --check 不算写进去");

  const g = require("./ask-gate");
  assert.strictEqual(g.hasOptions("A1 a、A2 a"), false, "编号不是选项");
  assert.strictEqual(g.hasOptions("A. 甲\nB. 乙"), true, "大写");
  assert.strictEqual(g.hasOptions("- **A**：甲\n- **B**：乙"), true);
  assert.strictEqual(g.hasOptions("1. **a：** 甲\n2. **b：** 乙"), true);
  assert.strictEqual(g.hasOptions("選項 a：甲\n選項 b：乙"), true);
  assert.strictEqual(g.hasOptions("要合併嗎？a：全部；b：先不要"), true, "同一行");
  assert.strictEqual(g.hasOptions("```yaml\na: 1\nb: 2\n```"), false, "程式码区块不算");
  assert.strictEqual(g.hasOptions("1. 甲\n2. 乙"), false);
  assert.strictEqual(g.hasOptions("- **a.** 甲\n- **b.** 乙"), true);
  assert.strictEqual(g.hasOptions("(a) 甲\n(b) 乙"), true);
});

test("ask-gate：压缩摘要不是新的一段；build.py --check 不算写进去；讲的是总表上已有的编号就放行；程式码不算选项", () => {
  const gate = (sb) => run("ask-gate.js", sb, { hook_event_name: "Stop", stop_hook_active: false });
  const opts = { type: "text", text: "a：同時做\nb：先做 X9" };
  const s1 = sandbox();
  writeOverview(s1, "task.md");
  addUser(s1, "做事", 60000);
  addAssistant(s1, 100000, [{ type: "tool_use", name: "mcp__claude-artifacts__publish_version", input: { content: "x" } }], 50000);
  fs.appendFileSync(s1.transcript, JSON.stringify({ type: "user", isCompactSummary: true, message: { role: "user", content: "This session is being continued…" } }) + "\n");
  addAssistant(s1, 100000, [opts], 30000);
  assert.strictEqual(gate(s1), null, "压缩前写过报告，压缩后列选项不挡");

  const s2 = sandbox();
  writeOverview(s2, "task.md");
  addUser(s2, "做事", 60000);
  addAssistant(s2, 100000, [{ type: "tool_use", name: "Bash", input: { command: "python build.py --check r.html" } }, opts], 30000);
  assert.strictEqual(gate(s2).decision, "block", "build.py --check 不算发布");

  const s3 = sandbox();
  const ov = writeOverview(s3, "task.md");
  fs.writeFileSync(ov, fs.readFileSync(ov, "utf8").replace("## 工項", "## 等你決定\n| 編號 | 問題 | 選項 |\n|---|---|---|\n| A1 | 分組？ | a：同時；b：先後 |\n\n## 工項").replace("| P2 | 乙 | 進行中 | — |", "| P2 | 乙 | 等你 | A3 |"));
  addUser(s3, "總表-A1 的 a 跟 b 差在哪？", 60000);
  addAssistant(s3, 100000, [{ type: "text", text: "總表-A1：\na：同時做，比較快\nb：先後做，比較穩" }], 30000);
  assert.strictEqual(gate(s3), null, "解释总表上已有的那一件");
  addUser(s3, "P2 呢？", 20000);
  addAssistant(s3, 100000, [{ type: "text", text: "P2 報告上有 A3：\na：甲\nb：乙" }], 10000);
  assert.strictEqual(gate(s3), null, "转述那一行「等你」里有的编号");
  addUser(s3, "還有嗎？", 8000);
  addAssistant(s3, 100000, [{ type: "text", text: "P2 報告上有 A9：\na：甲\nb：乙" }], 5000);
  assert.strictEqual(gate(s3).decision, "block", "编号不在总表上，不能光写编号混过");

  const g = require("./ask-gate");
  for (const c of ["設定寫成 `a: 1, b: 2` 就好", "~~~\na: 1\nb: 2\n~~~", "    a: 1\n    b: 2", "時間 a:10 b:20", "- a.ts 改了\n- b.ts 改了"]) {
    assert.strictEqual(g.hasOptions(c), false, c);
  }
});

test("ask-gate：全形冒号接英数也算选项；「P5 在等你：A1」放行；提到真编号又问新问题照挡；缩排清单项目不当程式码", () => {
  const g = require("./ask-gate");
  for (const c of ["a：Redis 快取\nb：Postgres", "a：P3 先做（建議）；b：X9 先做", "**a：Redis**\n**b：PG**", "1. 分組\n    - a：同時\n    - b：先後"]) {
    assert.strictEqual(g.hasOptions(c), true, c);
  }
  const ov =
    "## 等你決定\n| 編號 | 問題 | 選項 |\n|---|---|---|\n| A1 | x | a：y；b：z |\n\n## 工項\n| 編號 | 工項 | 狀態 | 等你 | 細節 |\n|---|---|---|---|---|\n| P2 | x | 等你 | A2 | — |\n";
  const blocks = (t) => g.hasOptions(g.withoutRecorded(t, ov));
  assert.strictEqual(blocks("P2 在等你：A2\na：甲\nb：乙"), false);
  assert.strictEqual(blocks("總表-A1：\na：同時做\nb：先後"), false);
  assert.strictEqual(blocks("總表-A1 還在等你。另外 P4 要不要拆？a：拆 b：不拆"), true, "同一段又问新问题");
  assert.strictEqual(blocks("P2 報告上有 A2 還沒回。新問題：X5 要不要加？a：加 b：不加"), true);
  assert.strictEqual(blocks("總表-A1 還在等你。\n\n新問題：\na：x\nb：y"), true);
});

test("ask-gate：转述已写好的编号时中间隔一两行说明或空行照放行；方案 A／Option A／表格／（建議）认得", () => {
  const g = require("./ask-gate");
  const ov =
    "## 等你決定\n| 編號 | 問題 | 選項 |\n|---|---|---|\n| A1 | x | a：y；b：z |\n\n## 工項\n| 編號 | 工項 | 狀態 | 等你 | 細節 |\n|---|---|---|---|---|\n| P2 | x | 等你 | A2 | — |\n| P5 | x | 等你 | A1 | — |\n";
  const blocks = (t) => g.hasOptions(g.withoutRecorded(t, ov));
  for (const t of [
    "P5 在等你：A1\n要不要改成 Redis？\na：改\nb：不改",
    "總表上有總表-A1。\n問題：X9、X10 要同時做嗎？\na：x\nb：y",
    "**P5 在等你：A1**（說明）\n\n- a：改\n- b：不改",
    "報告上的 A2 是在問要不要拆：\na：拆\nb：不拆",
  ]) {
    assert.strictEqual(blocks(t), false, t);
  }
  for (const t of ["總表-A1 還在等你；另外 X5 要不要加？\na：加\nb：不加", "P5 在等你：A1，X9 也要你決定：\na：x\nb：y", "P5 在等你：A1。X9 拆不拆：a：拆；b：不拆"]) {
    assert.strictEqual(blocks(t), true, t);
  }
  for (const c of ["- **選項 A**：甲\n- **選項 B**：乙", "**方案 A**：甲\n**方案 B**：乙", "- **A（建議）**：甲\n- **B**：乙", "Option A: x\nOption B: y", "| **A** | 同時 |\n| **B** | 先後 |", "    a：同時\n    b：先後"]) {
    assert.strictEqual(g.hasOptions(c), true, c);
  }
  assert.strictEqual(g.hasOptions("    a: 1\n    b: 2"), false);
});
