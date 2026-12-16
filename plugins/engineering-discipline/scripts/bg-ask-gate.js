/**
 * bg-ask-gate.js — PreToolUse（matcher AskUserQuestion）：背景对话不准开选择题视窗
 *
 * 背景对话（claude --bg 开的：有 CLAUDE_JOB_DIR、且没有 CLAUDE_CODE_SESSION_ATTENDED=1，见 lib.isBackgroundSession）开的选择题视窗，
 * 一定要有人亲手按选项才会关；调度对话转过来的答案只会排在视窗下面等，背景对话就卡住了。
 * 所以挡下来（permissionDecision: deny），请它改成：问题写进自己的报告，再用一般文字问一次，问完就结束这一轮。
 *
 * 调度对话派工时另外加了 --disallowedTools AskUserQuestion，这里是第二道保险，也涵盖使用者自己手动开的背景对话。
 * 前景对话（有人看着）照常放行。任何例外一律放行（不输出、exit 0）。
 */

"use strict";

const lib = require("./lib");

const isBackground = (env) => lib.isBackgroundSession(env);

const REASON =
  `${lib.TAG} 這是背景對話（用戶不在旁邊看），選擇題視窗要有人親手按才會關，轉過來的答案收不到，會卡住。` +
  "改成：問題寫進自己的報告（A／T，同步總表「等你」欄），再用一般文字在這裡問一次（選項寫成 a、b、c），問完就結束這一輪等回覆。";

function decide(data, env) {
  if (!data || data.tool_name !== "AskUserQuestion") return null;
  if (!isBackground(env)) return null;
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: REASON,
    },
  };
}

async function main() {
  const data = await lib.readStdinJson();
  const out = decide(data, process.env);
  if (out) await lib.emit(JSON.stringify(out));
}

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch(() => process.exit(0));
}

module.exports = { isBackground, decide };
