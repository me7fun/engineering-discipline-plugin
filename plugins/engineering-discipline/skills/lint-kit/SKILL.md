---
description: 把「糾正變檢查」落到專案裡：用現成的 ESLint 規則範本（禁沒附連結的註解、禁特定 API、目錄 import 邊界）加檢查，錯誤訊息寫給 agent 看。用戶同意了 C 編號的檢查提案、要幫專案加 lint 規則，或輸入 /engineering-discipline:lint-kit 時載入。
---

# lint-kit：把糾正寫成 lint 規則

> 文字規則會被稀釋，lint 不會。同一件事被糾正、或總帳出現「舊問題重開」，先想能不能寫成這裡的規則。
> 加任何檢查都要用戶當次同意（C 編號提案）；這個 skill 是同意之後怎麼加。

範本檔：本資料夾的 `agent-rules.mjs`（ESLint 9 flat config，純 JS、不用另裝套件）。提供三種：

| 函式 | 擋什麼 | 用的 ESLint 規則 |
|---|---|---|
| `noUnlinkedComments(files, opt)` | 沒附連結的說明型註解 | 自訂 `agent-rules/no-unlinked-comment` |
| `bannedApis(files, spec)` | 特定全域函式、物件屬性、語法 | 內建 `no-restricted-globals`／`-properties`／`-syntax` |
| `importBoundaries(list)` | 某目錄 import 另一個目錄 | 內建 `no-restricted-imports` |

## 為什麼禁沒附連結的註解

- 註解沒有任何檢查在管：程式改了，註解可以不動，下一個 agent 會把過時的說明當事實。
- agent 常先用繞路的寫法（延遲、補時序、特例判斷）蓋掉問題，再補一句註解替它辯護；review 時看到有解釋就放行，下一個 agent 連寫法帶註解一起照抄。
- 要說的話有更好的去處：命名與型別、lint 規則（錯誤訊息就是規則本身）、測試、commit 訊息（為什麼這樣改）、專案知識庫（長期知識）。
- 附連結的放行：連結指向 issue、規格、引擎 bug，那邊有自己的生命週期，不會跟著程式碼一起過時。

放行的還有：工具指令（`eslint-disable`、`@ts-expect-error`、`/// <reference>`、`#region`、`prettier-ignore` 等）、`/*! 授權宣告 */`、空註解與分隔線。`allowJSDoc: true` 放行 `/** */`（對外 API 要產文件時用）；`allow: ["正規式"]` 放行專案自訂的樣式。

## 步驟（照順序做）

1. **看專案現況**：`package.json` 有沒有 eslint、版本多少；設定檔是 `eslint.config.*`（flat）還是 `.eslintrc*`（舊式）；有沒有 lint 指令、CI 有沒有跑。
   - 沒有 ESLint，或是舊式設定：停下來寫進報告問用戶（要裝 ESLint 9 或遷移設定，都會動到專案依賴），不自己裝。
2. **複製範本**：把 `agent-rules.mjs` 原樣複製到專案（建議 `tools/eslint/agent-rules.mjs`），不改內容；plugin 更新時整份重抄。
3. **只加這次 C 提案說的那一項**：不要一次全開。例：

   ```js
   import { noUnlinkedComments, bannedApis, importBoundaries } from "./tools/eslint/agent-rules.mjs";

   export default [
     // ……專案原本的設定……
     noUnlinkedComments(["src/**/*.ts"], { level: "warn" }),
     bannedApis(["src/**/*.ts"], {
       globals: [{ name: "setTimeout", message: "不要用延遲補時序：找出哪個狀態還沒好，改成等那個狀態（事件或 await）。" }],
     }),
     ...importBoundaries([
       { from: ["src/renderer/**"], disallow: ["**/main/**", "@main/*"], message: "renderer 不能直接用 main 的程式，改走 IPC。" },
     ]),
   ];
   ```

   - `bannedApis` 的 `syntax` 用 ESLint selector，例 `"CallExpression[callee.name='useEffect']"`。
   - `importBoundaries` 比對的是 import 字串本身：相對路徑和別名（`@main/*`）都要列進 `disallow`。
4. **寫錯誤訊息**：agent 只會讀到這一句，要寫「原因＋正確做法」，不要只寫「禁止」。範本內建的註解訊息已經照這個寫。
5. **先量既有違規**：跑一次全專案 lint，數出這條新規則報了幾處。
   - 很少（大概十處內）：這次一起修掉，規則用 `error`。
   - 很多（舊專案的註解規則通常是這樣）：數量寫進報告，讓用戶選——先用 `warn` 上線、另開工項清；只套用在新目錄；或先清完再開 `error`。不自己決定。
6. **驗證**：故意寫一行違規，確認會報、訊息是你寫的那句；再跑一次全專案 lint。回報附兩次的輸出。
   - 之後不用靠誰記得跑：plugin 的 `lint-on-edit.js` 會在每次改檔後自動用專案的 ESLint 檢查那個檔，有 error 就回給改檔的那一方（主對話或子代理）。所以規則要放進專案原本的 `eslint.config.*`，不要另開一份。
7. **回寫總帳**：那一列的去向改成「→ 檢查：C<號> 已加（規則名、套用範圍）」。

## 測試範本本身

```
ESLINT_DIR=<裝了 eslint 的資料夾> node --test skills/lint-kit/test-agent-rules.mjs
```

找不到 eslint 時測試會跳過。
