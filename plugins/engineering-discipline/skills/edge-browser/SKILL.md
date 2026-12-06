---
description: 操控用戶的 Microsoft Edge——啟動一個可遙控的 Edge、開分頁、看畫面（截圖）、點擊、輸入、執行 JS。Claude Code 本身沒有內建瀏覽器工具（Claude in Chrome 只支援 Chrome），用戶用 Edge 時走這條路。用戶說「開瀏覽器」「用 Edge 看一下」「幫我點」「截圖給我看網頁」，或要操作需要登入的網頁時載入；用戶輸入 /engineering-discipline:edge-browser 時也載入。
---

# 操控 Edge（Edge Browser）

原理：用指令啟動 Edge 時打開遙控埠（`--remote-debugging-port`），再用 DevTools Protocol 連進去操作。本資料夾的 `edge-cdp.js` 是純 node 工具（Node 22+，不用裝任何套件），macOS／Windows／Linux 通用。

## 指令

```
node <本 skill 資料夾>/edge-cdp.js <指令> ...
```

| 指令 | 做什麼 |
|---|---|
| `status` | 遙控埠有沒有開 |
| `start [網址]` | 埠沒開才啟動 Edge；已開就不重複啟動 |
| `tabs` | 列出分頁：id、網址、標題 |
| `open <網址>` | 開自己的新分頁，印出 id |
| `nav <分頁> <網址>` | 讓自己開的分頁換網址 |
| `shot <分頁> <輸出.png>` | 截圖，截完用 Read 看圖 |
| `eval <分頁> <JS>` | 在頁面執行 JS，印出結果 |
| `click <分頁> <x> <y>` | 點擊；0～1 是比例（0.5 0.5＝正中央），否則是 CSS 像素 |
| `type <分頁> <文字>` | 在目前焦點輸入文字 |
| `key <分頁> <鍵名>` | Enter、Tab、Escape、Backspace、方向鍵 |
| `close <分頁>` | 關分頁；只剩一個時拒絕 |

`<分頁>` 用 `tabs` 的 id，或網址片段；片段命中多個分頁會報錯，不會自己挑一個。環境變數 `EDGE_CDP_PORT`（預設 9222）、`EDGE_CDP_PROFILE`（預設 `~/.edge-cdp-profile`）。

## 標準流程

1. `status`。已開著 → 直接 `open` 自己的分頁，不用問用戶。沒開 → 先問用戶再 `start`（會在用戶桌面彈出一個 Edge 視窗）。
2. 要登入的網站：請用戶在那個 Edge 視窗裡登入一次；登入狀態存在固定資料夾，之後重開還在。
3. 每做一步就 `shot` 一張看實際畫面，再決定下一步，不盲操作。點擊座標從截圖換算，不猜；點完確認畫面真的變了。
4. 讀網頁內容優先用 `eval`（例如 `document.body.innerText`），比看截圖準。
5. 收工：只 `close` 自己開的分頁，至少留一個分頁（關光之後遙控會斷）。

## 規則

- **一律用獨立資料夾**（`EDGE_CDP_PROFILE`），不用用戶日常的 Edge 設定檔：新版 Edge 對預設設定檔會忽略遙控埠，而且那等於把用戶所有網站的登入交給程式。這個資料夾第一次啟動時，Edge 可能自動匯入用戶主設定檔的登入資料，所以**資料夾內容禁止讀取、複製、上傳、進 git**；也不要每次另建新資料夾，固定沿用同一個。
- **不碰別人的分頁**：自己的事一律 `open` 新分頁做；不要 `nav` 別人（用戶或其他對話）開的分頁。
- **不殺全部 Edge**：禁止 `killall msedge`、`Stop-Process -Name msedge`，會連用戶自己的 Edge 視窗一起關掉。真的要關遙控用的實例，先問用戶，再只對命令列含那個 `--user-data-dir` 的主進程送結束訊號。
- 多個對話可以同時連同一個 Edge，各開各的分頁就不衝突；會衝突的只有：兩邊操作同一個分頁、關掉整個瀏覽器、在共用的登入狀態裡登出或換帳號。
- 網址或頁面裡的 token、個資不印進回報、不存進會進 git 的地方。
- 派 agent 操作瀏覽器時，brief 寫明：只用自己 `open` 的分頁、不關瀏覽器、不讀設定資料夾。

## 常見狀況

- `start` 等 15 秒還沒開：同一個資料夾已有一個沒開遙控埠的 Edge 在跑，請用戶關掉那個視窗再試。
- macOS 從 VS Code 這類 Electron 編輯器裡啟動時，`ELECTRON_RUN_AS_NODE` 會讓 Edge 起不來；工具已自動拿掉這個變數，自己手動啟動時要寫 `env -u ELECTRON_RUN_AS_NODE open -na "Microsoft Edge" --args ...`。
- 流程複雜（等某個元素出現、攔網路請求、大量點擊）時，可以改用 Playwright 的 `chromium.connectOverCDP("http://127.0.0.1:9222")` 連同一個 Edge；規則照上面。專案若有更專門的瀏覽器 skill（例如某個網站的操作 SOP），以專案的為準。
