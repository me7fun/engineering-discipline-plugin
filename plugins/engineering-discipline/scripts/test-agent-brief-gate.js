/**
 * agent-brief-gate.js 测试（模型闸门）
 * 跑法：node --test scripts/test-agent-brief-gate.js
 */

"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const SCRIPT = path.join(__dirname, "agent-brief-gate.js");

function run(toolInput, cfg) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "brief-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "brief-home-"));
  if (cfg) {
    fs.mkdirSync(path.join(root, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(root, ".claude", "engineering-discipline.config.json"), JSON.stringify(cfg));
  }
  const r = spawnSync("node", [SCRIPT], {
    input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Agent", tool_input: toolInput }),
    env: Object.assign({}, process.env, { CLAUDE_PROJECT_DIR: root, HOME: home, USERPROFILE: home }),
    encoding: "utf8",
  });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr };
}

const READ_ONLY = "只讀：盤點 src 底下有哪些場景，列成清單";

test("没写 model → exit 2 挡下，原因附选法", () => {
  const r = run({ subagent_type: "general-purpose", prompt: READ_ONLY });
  assert.strictEqual(r.code, 2);
  assert.match(r.err, /沒寫明模型/);
  assert.match(r.err, /Sonnet，思考量中/);
  assert.match(r.err, /最強的模型/);
});

test("写了 model、只读派工 → 放行，不输出", () => {
  const r = run({ subagent_type: "general-purpose", model: "sonnet", prompt: READ_ONLY });
  assert.strictEqual(r.code, 0);
  assert.strictEqual(r.out, "");
});

test("fork 不看 model", () => {
  const r = run({ subagent_type: "fork", prompt: READ_ONLY });
  assert.strictEqual(r.code, 0);
  assert.strictEqual(r.out, "");
});

test("modelGate: warn → 只提醒（exit 0，additionalContext 带选法）", () => {
  const r = run({ subagent_type: "general-purpose", prompt: READ_ONLY }, { modelGate: "warn" });
  assert.strictEqual(r.code, 0);
  const o = JSON.parse(r.out);
  assert.match(o.hookSpecificOutput.additionalContext, /沒寫明模型/);
});

test("修改类缺机制笔记、有 model、warn 模式 → 只提醒笔记；缺 model 时两项一起挡", () => {
  const brief = "修 src/a.ts 的按鈕閃爍 bug";
  const r1 = run({ subagent_type: "general-purpose", model: "opus", prompt: brief });
  assert.strictEqual(r1.code, 0);
  assert.match(JSON.parse(r1.out).hookSpecificOutput.additionalContext, /缺機制筆記/);
  const r2 = run({ subagent_type: "general-purpose", prompt: brief });
  assert.strictEqual(r2.code, 2);
  assert.match(r2.err, /缺機制筆記/);
  assert.match(r2.err, /沒寫明模型/);
});
