// lint-kit 測試：node --test skills/lint-kit/test-agent-rules.mjs（需要能 import eslint；ESLINT_DIR 指向裝了 eslint 的資料夾，沒有就跳過。https://eslint.org/docs/latest/integrate/nodejs-api）

import test from "node:test";
import assert from "node:assert";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { noUnlinkedComments, bannedApis, importBoundaries } from "./agent-rules.mjs";

const base = process.env.ESLINT_DIR ? path.resolve(process.env.ESLINT_DIR) + path.sep : process.cwd() + path.sep;
let ESLint, tseslint;
try {
  const req = createRequire(base);
  ESLint = (await import(pathToFileURL(req.resolve("eslint")).href)).ESLint;
  try {
    tseslint = (await import(pathToFileURL(req.resolve("typescript-eslint")).href)).default;
  } catch {}
} catch {}

const skip = ESLint ? false : "找不到 eslint（設 ESLINT_DIR）";

async function lint(code, config, filePath = "src/a.ts") {
  const lang = tseslint ? { languageOptions: { parser: tseslint.parser } } : {};
  const eslint = new ESLint({ overrideConfigFile: true, overrideConfig: [{ files: ["**/*.ts"], linterOptions: { reportUnusedDisableDirectives: "off" }, ...lang }, ...[].concat(config)] });
  const [r] = await eslint.lintText(code, { filePath });
  return r.messages;
}

test("no-unlinked-comment：沒連結的說明註解報錯；連結、工具指令、授權、分隔線放行", { skip }, async () => {
  const cfg = noUnlinkedComments(["**/*.ts"]);
  const code = [
    "#!/usr/bin/env node",
    "/*! MIT License */",
    "// eslint-disable-next-line no-console",
    "console.log(1);",
    "// @ts-expect-error 型別庫沒跟上 https://github.com/x/y/issues/1",
    "let a: number = 'x' as any;",
    "/// <reference types=\"node\" />",
    "//#region 工具",
    "// ------------------",
    "// 等一個 frame 再更新，避免與引擎渲染時序衝突",
    "setTimeout(() => a++, 0);",
    "/* 引擎 bug 暫時繞過 https://forum.cocos.org/t/123 */",
    "/** 回傳分數 */",
    "export function f() { return a; }",
  ].join("\n");
  const m = await lint(code, cfg);
  assert.deepStrictEqual(m.map((x) => x.line), [10, 13]);
  assert.match(m[0].message, /根本原因/);
});

test("no-unlinked-comment：allowJSDoc、allow 自訂樣式、level warn", { skip }, async () => {
  const code = "/** 回傳分數 */\nexport function f() { return 1; }\n// NOTE(perf) 熱路徑\nf();\n";
  const m1 = await lint(code, noUnlinkedComments(["**/*.ts"], { allowJSDoc: true, allow: ["^\\s*NOTE\\(perf\\)"] }));
  assert.strictEqual(m1.length, 0);
  const m2 = await lint(code, noUnlinkedComments(["**/*.ts"], { level: "warn" }));
  assert.ok(m2.length === 2 && m2.every((x) => x.severity === 1));
});

test("bannedApis：全域函式、屬性、語法都能禁，訊息照寫", { skip }, async () => {
  const cfg = bannedApis(["**/*.ts"], {
    globals: [{ name: "setTimeout", message: "改用狀態判斷，不要補時序" }],
    properties: [{ object: "window", property: "requestAnimationFrame", message: "同上" }],
    syntax: [{ selector: "CallExpression[callee.name='useEffect']", message: "只能在框架 API 內用" }],
  });
  const m = await lint("setTimeout(() => 1, 0);\nwindow.requestAnimationFrame(() => 1);\nuseEffect(() => {});\n", cfg);
  assert.deepStrictEqual(m.map((x) => x.ruleId), ["no-restricted-globals", "no-restricted-properties", "no-restricted-syntax"]);
  assert.match(m[0].message, /補時序/);
});

test("importBoundaries：from 底下 import 到 disallow 報錯，別的目錄不受影響", { skip }, async () => {
  const cfg = importBoundaries([{ from: ["src/renderer/**"], disallow: ["**/main/**", "@main/*"], message: "renderer 不能直接用 main，走 IPC" }]);
  const code = "import { x } from '../main/ipc';\nimport { y } from '@main/store';\nimport { z } from './ok';\nexport { x, y, z };\n";
  const m = await lint(code, cfg, "src/renderer/a.ts");
  assert.strictEqual(m.length, 2);
  assert.match(m[0].message, /走 IPC/);
  assert.strictEqual((await lint(code, cfg, "src/shared/a.ts")).length, 0);
});

test("agent-rules.mjs 自己過得了 no-unlinked-comment", { skip }, async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("./agent-rules.mjs", import.meta.url), "utf8");
  const eslint = new ESLint({ overrideConfigFile: true, overrideConfig: [noUnlinkedComments(["**/*.mjs"])] });
  const [r] = await eslint.lintText(src, { filePath: "agent-rules.mjs" });
  assert.deepStrictEqual(r.messages, []);
});
