/**
 * lint-on-edit.js 测试
 * 跑法：ESLINT_DIR=<装了 eslint 的资料夹> node --test scripts/test-lint-on-edit.js
 * 没有 ESLINT_DIR（或那里没有 node_modules/eslint）时，要真的跑 ESLint 的几项会跳过。
 */

"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const L = require("./lint-on-edit");

const SCRIPT = path.join(__dirname, "lint-on-edit.js");
const ESL = process.env.ESLINT_DIR ? path.resolve(process.env.ESLINT_DIR, "node_modules") : "";
const skip = ESL && fs.existsSync(path.join(ESL, "eslint")) ? false : "没有 ESLINT_DIR";

function project(withEslint, config) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lintedit-"));
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  if (config !== null) {
    fs.writeFileSync(
      path.join(root, "eslint.config.mjs"),
      config ||
        'export default [{ files: ["**/*.js"], rules: { "no-restricted-globals": ["error", { name: "setTimeout", message: "改成等狀態" }], "no-unused-vars": "warn" } }];\n'
    );
  }
  if (withEslint) fs.symlinkSync(ESL, path.join(root, "node_modules"), "junction");
  return root;
}

function run(root, file, tool, extraCfg) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "lintedit-home-"));
  if (extraCfg) {
    fs.mkdirSync(path.join(root, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(root, ".claude", "engineering-discipline.config.json"), JSON.stringify(extraCfg));
  }
  const input = { hook_event_name: "PostToolUse", tool_name: tool || "Edit", tool_input: { file_path: file }, session_id: "s", cwd: root };
  const r = spawnSync("node", [SCRIPT], {
    input: JSON.stringify(input),
    env: Object.assign({}, process.env, { CLAUDE_PROJECT_DIR: root, HOME: home, USERPROFILE: home }),
    encoding: "utf8",
  });
  return r.stdout.trim();
}

test("pickMessages：只取 error；warnings=true 才连 warning；被忽略的档不算", () => {
  const json = [
    {
      messages: [
        { severity: 2, ruleId: "a", message: "x" },
        { severity: 1, ruleId: "b", message: "y" },
        { severity: 1, ruleId: null, message: "File ignored because of a matching ignore pattern." },
      ],
    },
  ];
  assert.deepStrictEqual(L.pickMessages(json, false).map((m) => m.ruleId), ["a"]);
  assert.deepStrictEqual(L.pickMessages(json, true).map((m) => m.ruleId), ["a", "b"]);
});

test("settings：false 关掉；物件逐项覆盖；坏值用预设", () => {
  assert.strictEqual(L.settings({ lintOnEdit: false }).enabled, false);
  assert.deepStrictEqual(L.settings({ lintOnEdit: { warnings: true, timeoutMs: 5 } }), { enabled: true, warnings: true, timeoutMs: 20000 });
});

test("findConfigDir：往上找到专案根为止；子资料夹自己有设定就用它的", () => {
  const root = project(false);
  fs.mkdirSync(path.join(root, "pkg", "lib"), { recursive: true });
  fs.writeFileSync(path.join(root, "pkg", "eslint.config.js"), "export default [];\n");
  assert.strictEqual(L.findConfigDir(path.join(root, "src", "a.js"), root), root);
  assert.strictEqual(L.findConfigDir(path.join(root, "pkg", "lib", "a.js"), root), path.join(root, "pkg"));
  const bare = project(false, null);
  assert.strictEqual(L.findConfigDir(path.join(bare, "src", "a.js"), bare), "");
});

test("有 error → block，带行号、规则与讯息；warning 预设不报", { skip }, () => {
  const root = project(true);
  const f = path.join(root, "src", "a.js");
  fs.writeFileSync(f, "const unused = 1;\nsetTimeout(() => 1, 0);\n");
  const o = JSON.parse(run(root, f));
  assert.strictEqual(o.decision, "block");
  assert.match(o.reason, /src\/a\.js/);
  assert.match(o.reason, /2:1 no-restricted-globals .*改成等狀態/);
  assert.doesNotMatch(o.reason, /no-unused-vars/);
});

test("只有 warning：预设不报，warnings=true 才报", { skip }, () => {
  const root = project(true);
  const f = path.join(root, "src", "a.js");
  fs.writeFileSync(f, "const unused = 1;\n");
  assert.strictEqual(run(root, f), "");
  const o = JSON.parse(run(root, f, "Write", { lintOnEdit: { warnings: true } }));
  assert.match(o.reason, /no-unused-vars（warning）/);
});

test("不挡的情况：没 error、非程式档、没设定、没装 eslint、设定关掉、不是改档工具", { skip }, () => {
  const root = project(true);
  const ok = path.join(root, "src", "ok.js");
  fs.writeFileSync(ok, "export const a = 1;\n");
  assert.strictEqual(run(root, ok), "");
  const md = path.join(root, "src", "a.md");
  fs.writeFileSync(md, "setTimeout\n");
  assert.strictEqual(run(root, md), "");
  const bad = path.join(root, "src", "bad.js");
  fs.writeFileSync(bad, "setTimeout(() => 1, 0);\n");
  assert.strictEqual(run(root, bad, "Read"), "");
  assert.strictEqual(run(root, bad, "Edit", { lintOnEdit: false }), "");
  const noCfg = project(true, null);
  fs.writeFileSync(path.join(noCfg, "src", "bad.js"), "setTimeout(() => 1, 0);\n");
  assert.strictEqual(run(noCfg, path.join(noCfg, "src", "bad.js")), "");
  const noEslint = project(false);
  fs.writeFileSync(path.join(noEslint, "src", "bad.js"), "setTimeout(() => 1, 0);\n");
  assert.strictEqual(run(noEslint, path.join(noEslint, "src", "bad.js")), "");
});

test("设定档坏掉（ESLint exit 2）→ 放行", { skip }, () => {
  const root = project(true, "export default [ syntax error\n");
  const f = path.join(root, "src", "bad.js");
  fs.writeFileSync(f, "setTimeout(() => 1, 0);\n");
  assert.strictEqual(run(root, f), "");
});

test("changedRanges：Edit 用 new_string 找行号；replace_all 找全部；MultiEdit 逐条；Write 回 null", () => {
  const content = "a\nb\nfoo()\nc\nfoo()\n";
  assert.deepStrictEqual(L.changedRanges("Edit", { new_string: "foo()" }, content), [[3, 3]]);
  assert.deepStrictEqual(L.changedRanges("Edit", { new_string: "foo()", replace_all: true }, content), [[3, 3], [5, 5]]);
  assert.deepStrictEqual(L.changedRanges("MultiEdit", { edits: [{ new_string: "b\nfoo()" }, { new_string: "" }] }, content), [[2, 3]]);
  assert.deepStrictEqual(L.changedRanges("Edit", { new_string: "x\r\ny" }, "x\r\ny\r\n"), [[1, 2]]);
  assert.strictEqual(L.changedRanges("Write", { content }, content), null);
});

test("这次改到的行每次都报；其他行同一条只报一次", { skip }, () => {
  const root = project(true);
  const f = path.join(root, "src", "a.js");
  fs.writeFileSync(f, "setTimeout(() => 1, 0);\nexport const x = 1;\nsetTimeout(() => 2, 0);\n");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "lintedit-home-"));
  const env = Object.assign({}, process.env, { CLAUDE_PROJECT_DIR: root, HOME: home, USERPROFILE: home });
  const call = (ns) =>
    spawnSync("node", [SCRIPT], {
      input: JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: f, new_string: ns }, session_id: "s9" }),
      env,
      encoding: "utf8",
    }).stdout.trim();
  const o1 = JSON.parse(call("setTimeout(() => 2, 0);"));
  assert.match(o1.reason, /這次改到的行：\n- 3:1/);
  assert.match(o1.reason, /其他行[^\n]*\n- 1:1/);
  const o2 = JSON.parse(call("setTimeout(() => 2, 0);"));
  assert.match(o2.reason, /這次改到的行：\n- 3:1/);
  assert.doesNotMatch(o2.reason, /其他行/);
  assert.strictEqual(call("export const x = 1;"), "", "只剩之前报过的其他行 → 不挡");
});
