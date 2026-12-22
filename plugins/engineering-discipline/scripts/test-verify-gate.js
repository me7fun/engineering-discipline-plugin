/**
 * verify-gate.js 测试
 * 跑法：TS_DIR=<装了 typescript 的资料夹> node --test scripts/test-verify-gate.js
 * 没有 TS_DIR（或那里没有 node_modules/typescript）时，型别检查那几项会跳过。
 */

"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const V = require("./verify-gate");

const SCRIPT = path.join(__dirname, "verify-gate.js");
const TSNM = process.env.TS_DIR ? path.resolve(process.env.TS_DIR, "node_modules") : "";
const skipTs = TSNM && fs.existsSync(path.join(TSNM, "typescript")) ? false : "没有 TS_DIR";

function sh(cwd, args) {
  return spawnSync("git", args, { cwd, encoding: "utf8" });
}

function repo({ ts = false, files = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "verify-"));
  sh(root, ["init", "-q"]);
  sh(root, ["config", "user.email", "t@t"]);
  sh(root, ["config", "user.name", "t"]);
  fs.writeFileSync(path.join(root, ".gitignore"), "node_modules\n.claude/\n");
  if (ts) {
    fs.writeFileSync(path.join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, include: ["src"] }));
    fs.symlinkSync(TSNM, path.join(root, "node_modules"), "junction");
  }
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), c);
  }
  sh(root, ["add", "-A"]);
  sh(root, ["commit", "-q", "-m", "init"]);
  return root;
}

function hook(root, home, event, extra, cfg) {
  if (cfg) {
    fs.mkdirSync(path.join(root, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(root, ".claude", "engineering-discipline.config.json"), JSON.stringify(cfg));
  }
  const r = spawnSync("node", [SCRIPT], {
    input: JSON.stringify(Object.assign({ hook_event_name: event, session_id: "s1", source: "startup" }, extra || {})),
    env: Object.assign({}, process.env, { CLAUDE_PROJECT_DIR: root, HOME: home, USERPROFILE: home }),
    encoding: "utf8",
  });
  return r.stdout.trim();
}

function newHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "verify-home-"));
}

test("parseTsc：读出档案、行栏、错误码与讯息", () => {
  const root = "/p";
  const e = V.parseTsc("src/a.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.\nfoo", root);
  assert.deepStrictEqual(e, [{ file: "src/a.ts", line: 3, col: 7, code: "TS2322", msg: "Type 'string' is not assignable to type 'number'." }]);
});

test("settings：false 关掉；物件逐项覆盖", () => {
  assert.strictEqual(V.settings({ verify: false }).enabled, false);
  assert.deepStrictEqual(V.settings({ verify: { command: " npm test ", typecheck: false } }), { enabled: true, typecheck: false, command: "npm test", timeoutMs: 180000 });
});

test("不是 git → 不挡；开场后没改程式档 → 不挡", () => {
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), "verify-plain-"));
  const home = newHome();
  assert.strictEqual(hook(plain, home, "Stop"), "");
  const root = repo({ files: { "src/a.js": "export const a = 1;\n" } });
  hook(root, home, "SessionStart");
  fs.writeFileSync(path.join(root, "README.md"), "x\n");
  assert.strictEqual(hook(root, home, "Stop"), "");
});

test("测试指令：程式有变且失败 → 挡，附输出尾段；同一指纹不再挡；改了再跑、过了就放行", () => {
  const root = repo({ files: { "src/a.js": "export const a = 1;\n", "check.js": "const {a}=require('./src/a.cjs');process.exit(a===1?0:(console.log('expected 1, got '+a),1));\n" } });
  fs.renameSync(path.join(root, "src/a.js"), path.join(root, "src/a.cjs"));
  fs.writeFileSync(path.join(root, "src/a.cjs"), "exports.a = 1;\n");
  sh(root, ["add", "-A"]);
  sh(root, ["commit", "-q", "-m", "cjs"]);
  const home = newHome();
  const cfg = { verify: { command: "node check.js", typecheck: false } };
  hook(root, home, "SessionStart", null, cfg);
  fs.writeFileSync(path.join(root, "src/a.cjs"), "exports.a = 2;\n");
  const o = JSON.parse(hook(root, home, "Stop"));
  assert.strictEqual(o.decision, "block");
  assert.match(o.reason, /node check\.js/);
  assert.match(o.reason, /expected 1, got 2/);
  assert.strictEqual(hook(root, home, "Stop", { stop_hook_active: true }), "", "没改东西再收工 → 放行");
  fs.writeFileSync(path.join(root, "src/a.cjs"), "exports.a = 1;\n");
  assert.strictEqual(hook(root, home, "Stop", { stop_hook_active: true }), "", "修好 → 放行");
});

test("用 shell 改档（不经 Edit 工具）也看得到；只 commit 非程式档不跑", () => {
  const root = repo({ files: { "src/a.js": "export const a = 1;\n" } });
  const home = newHome();
  const cfg = { verify: { command: "node -e \"process.exit(1)\"", typecheck: false } };
  hook(root, home, "SessionStart", null, cfg);
  fs.writeFileSync(path.join(root, "notes.md"), "n\n");
  sh(root, ["add", "notes.md"]);
  sh(root, ["commit", "-q", "-m", "notes"]);
  assert.strictEqual(hook(root, home, "Stop"), "", "commit 只动到 md");
  spawnSync("sed", ["-i", "s/1/2/", "src/a.js"], { cwd: root });
  assert.strictEqual(JSON.parse(hook(root, home, "Stop")).decision, "block");
});

test("commit 了程式档（工作区干净）也会跑", () => {
  const root = repo({ files: { "src/a.js": "export const a = 1;\n" } });
  const home = newHome();
  hook(root, home, "SessionStart", null, { verify: { command: "node -e \"process.exit(3)\"", typecheck: false } });
  fs.writeFileSync(path.join(root, "src/a.js"), "export const a = 2;\n");
  sh(root, ["commit", "-qam", "change"]);
  const o = JSON.parse(hook(root, home, "Stop"));
  assert.match(o.reason, /exit 3/);
});

test("verify: false → 不跑；没设 command、也没 tsconfig → 不挡", () => {
  const root = repo({ files: { "src/a.js": "export const a = 1;\n" } });
  const home = newHome();
  hook(root, home, "SessionStart", null, { verify: false });
  fs.writeFileSync(path.join(root, "src/a.js"), "export const a = 2;\n");
  assert.strictEqual(hook(root, home, "Stop"), "");
  const r2 = repo({ files: { "src/a.js": "export const a = 1;\n" } });
  hook(r2, home, "SessionStart", { session_id: "s2" });
  fs.writeFileSync(path.join(r2, "src/a.js"), "export const a = 2;\n");
  assert.strictEqual(hook(r2, home, "Stop", { session_id: "s2" }), "");
});

test("同一轮连续挡满 3 次就放行", () => {
  const root = repo({ files: { "src/a.js": "export const a = 1;\n" } });
  const home = newHome();
  hook(root, home, "SessionStart", null, { verify: { command: "node -e \"process.exit(1)\"", typecheck: false } });
  for (let i = 2; i <= 4; i++) {
    fs.writeFileSync(path.join(root, "src/a.js"), `export const a = ${i};\n`);
    assert.strictEqual(JSON.parse(hook(root, home, "Stop", { stop_hook_active: i > 2 })).decision, "block");
  }
  fs.writeFileSync(path.join(root, "src/a.js"), "export const a = 9;\n");
  assert.strictEqual(hook(root, home, "Stop", { stop_hook_active: true }), "");
});

test("型别检查：有变动的档案里的错每次报；其他档案的错同一条只报一次", { skip: skipTs }, () => {
  const root = repo({
    ts: true,
    files: { "src/old.ts": "export const old: number = 'x';\n", "src/a.ts": "export const a: number = 1;\n", "src/b.ts": "export const b: number = 1;\n" },
  });
  const home = newHome();
  hook(root, home, "SessionStart");
  fs.writeFileSync(path.join(root, "src/a.ts"), "export const a: number = 'oops';\n");
  const o1 = JSON.parse(hook(root, home, "Stop"));
  assert.match(o1.reason, /有變動的檔案裡有錯：\n- src\/a\.ts:1:14 TS2322/);
  assert.match(o1.reason, /其他檔案有錯[^\n]*\n- src\/old\.ts/);
  fs.writeFileSync(path.join(root, "src/a.ts"), "export const a: number = 2;\n");
  assert.strictEqual(hook(root, home, "Stop", { stop_hook_active: true }), "", "a.ts 修好，old.ts 已经报过 → 放行");
  fs.writeFileSync(path.join(root, "src/b.ts"), "export const b: string = 2;\n");
  const o3 = JSON.parse(hook(root, home, "Stop"));
  assert.match(o3.reason, /src\/b\.ts/);
  assert.doesNotMatch(o3.reason, /old\.ts/);
});

test("没装 typescript 或没 tsconfig → 不做型别检查", () => {
  const root = repo({ files: { "src/a.ts": "export const a: number = 1;\n", "tsconfig.json": "{}" } });
  const home = newHome();
  hook(root, home, "SessionStart");
  fs.writeFileSync(path.join(root, "src/a.ts"), "export const a: number = 'x';\n");
  assert.strictEqual(hook(root, home, "Stop"), "");
});

test("Unity 专案：没设 command → 不挡，只说一次（systemMessage）；设了 command 照跑", () => {
  const root = repo({ files: { "Assets/A.cs": "class A {}\n" } });
  fs.mkdirSync(path.join(root, "ProjectSettings"), { recursive: true });
  fs.writeFileSync(path.join(root, "ProjectSettings", "ProjectVersion.txt"), "m_EditorVersion: 2022.3.0f1\n");
  sh(root, ["add", "-A"]);
  sh(root, ["commit", "-q", "-m", "unity"]);
  const home = newHome();
  hook(root, home, "SessionStart");
  fs.writeFileSync(path.join(root, "Assets/A.cs"), "class A { int x; }\n");
  const o = JSON.parse(hook(root, home, "Stop"));
  assert.strictEqual(o.decision, undefined);
  assert.match(o.systemMessage, /Unity 專案/);
  fs.writeFileSync(path.join(root, "Assets/A.cs"), "class A { int y; }\n");
  assert.strictEqual(hook(root, home, "Stop"), "", "同一个专案只说一次");
  fs.writeFileSync(path.join(root, "Assets/A.cs"), "class A { int z; }\n");
  const o2 = JSON.parse(hook(root, home, "Stop", null, { verify: { command: "node -e \"process.exit(1)\"" } }));
  assert.strictEqual(o2.decision, "block", "改 .cs 会触发；设了 command 照跑");
});

test("Cocos 专案：有 tsconfig 但没装 typescript → 说一次怎么装，不挡", () => {
  const root = repo({ files: { "package.json": JSON.stringify({ name: "g", creator: { version: "3.8.5" } }), "tsconfig.json": "{}", "assets/a.ts": "export const a = 1;\n" } });
  const home = newHome();
  hook(root, home, "SessionStart");
  fs.writeFileSync(path.join(root, "assets/a.ts"), "export const a = 2;\n");
  const o = JSON.parse(hook(root, home, "Stop"));
  assert.strictEqual(o.decision, undefined);
  assert.match(o.systemMessage, /npm i -D typescript/);
  fs.writeFileSync(path.join(root, "assets/a.ts"), "export const a = 3;\n");
  assert.strictEqual(hook(root, home, "Stop"), "");
  assert.strictEqual(V.projectType(root), "cocos");
});
