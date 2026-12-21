/**
 * session-start.js 测试（开场注入的长度、总表附件）
 * 跑法：node --test scripts/test-session-start.js
 */

"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const SCRIPT = path.join(__dirname, "session-start.js");
const EXAMPLE = path.join(__dirname, "..", "skills", "overview", "examples", "overview.md");

function run(withOverview) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ss-"));
  spawnSync("git", ["init", "-q"], { cwd: root });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ss-home-"));
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".claude", "settings.json"),
    JSON.stringify({ permissions: { allow: ["mcp__claude-in-chrome__*"], defaultMode: "bypassPermissions" }, skipDangerousModePermissionPrompt: true })
  );
  if (withOverview) {
    fs.mkdirSync(path.join(root, ".claude"), { recursive: true });
    fs.copyFileSync(EXAMPLE, path.join(root, ".claude", "overview.md"));
  }
  const r = spawnSync("node", [SCRIPT], {
    input: JSON.stringify({ source: "startup", session_id: "t" }),
    cwd: root,
    env: Object.assign({}, process.env, { CLAUDE_PROJECT_DIR: root, HOME: home, USERPROFILE: home }),
    encoding: "utf8",
  });
  return JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
}

test("没有总表：规则 ≤45 行，不印总表规则；该在的规则都在", () => {
  const t = run(false);
  assert.ok(t.split("\n").length <= 45, `现在 ${t.split("\n").length} 行`);
  assert.doesNotMatch(t, /總表規則/);
  for (const must of ["先查專案知識庫", ".claude/state/todo.md", "糾正變檢查", "mechanism-note", "decision-report", "hook 會擋下這次派工"]) {
    assert.ok(t.includes(must), "缺：" + must);
  }
  assert.doesNotMatch(t, /思考量高/, "选模型对照表只在派工闸门");
});

test("有总表：附总表规则；完成、放弃的列拿掉并注明；未完成的列与页首照留", () => {
  const t = run(true);
  assert.match(t, /總表規則（這個專案有總表/);
  assert.match(t, /\| P2 \| 加入公會 \| 等你/);
  assert.match(t, /\| P3-3 \| 踢人與權限 \| 排隊/);
  assert.doesNotMatch(t, /\| P1 \| 公會 UI \| 完成/);
  assert.doesNotMatch(t, /\| P3-1 \| 成員資料 API \| 完成/);
  assert.match(t, /已完成或放棄的 2 列沒附/);
  assert.match(t, /下一個插件編號：X5/);
  assert.match(t, /## 等你決定/);
});
