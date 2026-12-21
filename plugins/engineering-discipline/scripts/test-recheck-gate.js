/**
 * recheck-gate.js 测试
 * 跑法：node --test scripts/test-recheck-gate.js
 */

"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const G = require("./recheck-gate");

const SCRIPT = path.join(__dirname, "recheck-gate.js");

function tmpProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "recheck-"));
  fs.mkdirSync(path.join(root, ".claude", "state"), { recursive: true });
  return root;
}

function transcript(root, toolUses) {
  const f = path.join(root, "t.jsonl");
  const lines = [
    { type: "user", message: { role: "user", content: "修一下" }, timestamp: new Date().toISOString() },
    { type: "assistant", message: { role: "assistant", content: toolUses.map((u, i) => ({ type: "tool_use", id: "t" + i, name: u.name, input: u.input })) } },
  ];
  fs.writeFileSync(f, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return f;
}

function run(root, tf, sid, extra) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "recheck-home-"));
  const input = Object.assign({ hook_event_name: "Stop", session_id: sid, transcript_path: tf, cwd: root }, extra || {});
  const r = spawnSync("node", [SCRIPT], {
    input: JSON.stringify(input),
    env: Object.assign({}, process.env, { CLAUDE_PROJECT_DIR: root, HOME: home, USERPROFILE: home }),
    encoding: "utf8",
  });
  return { out: r.stdout.trim(), home };
}

const LEDGER = [
  "# guild-ui",
  "## 現況",
  "- 舊問題重開 這行在總帳外，不算",
  "## 總帳",
  "| # | 問題 | 根因 | 修法 | 關係 |",
  "| 1 | 按鈕閃 | 時序 | 改 X | 新機制 |",
  "| 2 | 按鈕又閃 | 上次修在末端 | 改源頭 | 舊問題重開（第 1 項） |",
  "| 3 | 列表跳 | 判斷錯 | 改 Y | 舊問題重開 → 檢查：C1 禁 setTimeout |",
  "| 4 | 數字錯 | 不完整 | 改 Z | 旧问题重开 → 不做检查：跨系統取捨 |",
  "```",
  "| 9 | 範例 | x | y | 舊問題重開 |",
  "```",
  "## 相關路徑",
  "- 舊問題重開 這行在總帳後，不算",
].join("\n");

test("unhandledRows：只抓总帐段里没写去向的列；程式码区块与段外不算；简繁都认", () => {
  const rows = G.unhandledRows(LEDGER);
  assert.deepStrictEqual(rows, ["| 2 | 按鈕又閃 | 上次修在末端 | 改源頭 | 舊問題重開（第 1 項） |"]);
  assert.deepStrictEqual(G.unhandledRows("## 总帐\n- 旧问题重开 x\n"), ["- 旧问题重开 x"]);
  assert.deepStrictEqual(G.unhandledRows("### 總帳\n- a\n#### 細項\n- 舊問題重開 b\n## 下一段\n- 舊問題重開 c\n"), ["- 舊問題重開 b"]);
  assert.deepStrictEqual(G.unhandledRows("## 總帳\r\n- 舊問題重開 x  \r\n"), ["- 舊問題重開 x"]);
});

test("本轮写了进度档、有没写去向的列 → 挡一次；同一列第二次不再挡", () => {
  const root = tmpProject();
  const pf = path.join(root, ".claude", "state", "guild-ui.md");
  fs.writeFileSync(pf, LEDGER);
  const tf = transcript(root, [{ name: "Edit", input: { file_path: pf, old_string: "a", new_string: "b" } }]);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "recheck-home-"));
  const env = Object.assign({}, process.env, { CLAUDE_PROJECT_DIR: root, HOME: home, USERPROFILE: home });
  const input = JSON.stringify({ hook_event_name: "Stop", session_id: "s1", transcript_path: tf, cwd: root });
  const r1 = spawnSync("node", [SCRIPT], { input, env, encoding: "utf8" });
  const o = JSON.parse(r1.stdout);
  assert.strictEqual(o.decision, "block");
  assert.match(o.reason, /按鈕又閃/);
  assert.doesNotMatch(o.reason, /列表跳|數字錯/);
  const r2 = spawnSync("node", [SCRIPT], { input, env, encoding: "utf8" });
  assert.strictEqual(r2.stdout.trim(), "", "同一列只提醒一次");
});

test("本轮没写进度档、写的是 todo.md、或 stop_hook_active → 不挡", () => {
  const root = tmpProject();
  const pf = path.join(root, ".claude", "state", "guild-ui.md");
  fs.writeFileSync(pf, LEDGER);
  const todo = path.join(root, ".claude", "state", "todo.md");
  fs.writeFileSync(todo, LEDGER);
  assert.strictEqual(run(root, transcript(root, [{ name: "Edit", input: { file_path: path.join(root, "src", "a.ts") } }]), "s2").out, "");
  assert.strictEqual(run(root, transcript(root, [{ name: "Write", input: { file_path: todo } }]), "s3").out, "");
  const tf = transcript(root, [{ name: "Write", input: { file_path: pf } }]);
  assert.strictEqual(run(root, tf, "s4", { stop_hook_active: true }).out, "");
});

test("设定 recheckGate: false → 不挡；进度档已删 → 不挡", () => {
  const root = tmpProject();
  const pf = path.join(root, ".claude", "state", "guild-ui.md");
  fs.writeFileSync(pf, LEDGER);
  fs.writeFileSync(path.join(root, ".claude", "engineering-discipline.config.json"), JSON.stringify({ recheckGate: false }));
  const tf = transcript(root, [{ name: "Write", input: { file_path: pf } }]);
  assert.strictEqual(run(root, tf, "s5").out, "");
  fs.unlinkSync(path.join(root, ".claude", "engineering-discipline.config.json"));
  fs.unlinkSync(pf);
  assert.strictEqual(run(root, tf, "s6").out, "");
});

test("全部列都写了去向 → 不挡", () => {
  const root = tmpProject();
  const pf = path.join(root, ".claude", "state", "x.md");
  fs.writeFileSync(pf, "## 總帳\n- 舊問題重開 → 檢查：C2 lint\n- 舊問題重開 → 不做檢查：只發生一次的資料問題\n");
  assert.strictEqual(run(root, transcript(root, [{ name: "Write", input: { file_path: pf } }]), "s7").out, "");
});
