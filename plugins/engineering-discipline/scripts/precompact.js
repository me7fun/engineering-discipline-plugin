/**
 * precompact.js — PreCompact hook（matcher 不限：手動 /compact 與自動壓縮都跑）
 *
 * Claude Code 在 context 快滿時會自動壓縮對話、接著繼續跑（不會因為滿了就停）。
 * 這支在壓縮前輸出「摘要要保留什麼」：stdout 會被當成壓縮摘要的指示（官方文件：PreCompact 結束碼 0、
 * 不擋的話，stdout 就是摘要指示）。不擋壓縮——擋自動壓縮在已經撞到上限時會讓請求直接失敗。
 *
 * 壓縮後 SessionStart 會以 source=compact 再跑一次 session-start.js，重新注入規則、總表、不在場提醒，
 * 並請 Claude 先重讀進度檔。
 *
 * fail-soft：任何例外都不輸出、exit 0（照官方預設方式壓縮）。
 */

"use strict";

const fs = require("fs");
const path = require("path");
const { emit } = require("./lib");

function main() {
  const root = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const away = fs.existsSync(path.join(root, ".claude", "state", "away.md"));
  const lines = [
    "壓縮摘要請一定保留（寫具體值，不要只寫「見上文」）：",
    "1. 目前在做的事：總表編號（P／X，有的話）與名稱、做到哪一步、下一步是什麼。",
    "2. 本任務進度檔（交接檔）的完整路徑。",
    away
      ? "3. 不在場模式進行中：.claude/state/away.md 的路徑、預計回來時間、任務清單各自的狀態。"
      : "3. 用戶是否說過要離開、何時回來。",
    "4. 等用戶的事：報告上的 T、A、W 編號與報告網址；還沒核准的提案。",
    "5. 用戶在這個對話裡交代的限制與已拍板的決定（照原意，不改寫成更寬或更窄）。",
    "6. 改過哪些檔、哪些已驗、哪些還沒驗；還在跑的背景 agent 或指令。",
    "可以省略：已完成步驟的過程、工具輸出全文、已經解決的錯誤。",
    "壓縮後第一件事：重讀上面的進度檔" + (away ? "與 away.md" : "") + "，確認現況再接著做；不要因為壓縮就停下來問用戶。",
  ];
  return lines.join("\n");
}

// 等寫完才結束：輸出接在管線上，提早 exit 會被截斷（見 lib.emit）
let text = "";
try {
  text = main();
} catch (_) {
  text = ""; // 照官方預設方式壓縮
}
(text ? emit(text) : Promise.resolve()).then(() => process.exit(0), () => process.exit(0));
