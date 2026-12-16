/**
 * precompact.js — PreCompact hook（matcher 不限：手动 /compact、自动压缩、闲置压缩都跑）
 *
 * 做三件事，都不挡压缩（挡自动压缩在已经撞到上限时会让请求直接失败）：
 *   1. 自动记录：这个对话有交接档（context-watch.js 记下的路径）就在交接档里放一段
 *      「交接後變動（自動記錄）」——交接档最后一次由 Claude 更新之后的 commit（所有分支）、还没 commit 的变动、
 *      改过的档、跑过的指令、派出的 agent、用户最后一则讯息。纯读 git（log、--no-optional-locks status），不改任何东西。
 *      这一段有结尾标记，已有就只换掉这一段；没有就插在总帐标题前面。只动这一段，其余内容与换行符号原样保留，
 *      先写暂存档再改名（写到一半被中断不会弄坏进度档）。没有交接档时，同样内容附在压缩摘要指示里。
 *      设定 autoHandoff.enabled=false 时不做 1、2，只输出摘要指示。
 *   2. 这个对话的自动交接状态归零（压缩后 context 变小，下一轮重新从软门槛算），「推算修正过」的标记也清掉。
 *      自动压缩（不是闲置压缩）、而且这个对话没修正过推算时，记下当时用量（键＝模型＋当时推算的视窗），之后推算压缩点用。
 *      交接档不是 UTF-8（读出来有乱码或 NUL）就不改写，记录改附在摘要指示里。
 *   3. stdout 输出「摘要要保留什么」（官方：PreCompact exit 0 时 stdout 是摘要指示）。
 *
 * 压缩后 SessionStart 以 source=compact 再跑 session-start.js，指名要读的交接档。
 * fail-soft：任何一步出错就略过那一步；整个出错就不输出、exit 0（照官方预设方式压缩）。
 */

"use strict";

const fs = require("fs");
const path = require("path");
const lib = require("./lib");
const H = require("./handoff-lib");

const NO_HANDOFF_SINCE_MS = 2 * 3600 * 1000; // 没有交接档时，自动记录往回看多久

function baseLines(away, handoffPath) {
  return [
    "壓縮摘要請一定保留（寫具體值，不要只寫「見上文」）：",
    "1. 目前在做的事：總表編號（P／X，有的話）與名稱、做到哪一步、下一步是什麼。",
    handoffPath
      ? `2. 本任務交接檔的完整路徑：${handoffPath}（壓縮前已在檔內補「交接後變動（自動記錄）」一段）。`
      : "2. 本任務進度檔（交接檔）的完整路徑。",
    away
      ? "3. 不在場模式進行中：.claude/state/away.md 的路徑、預計回來時間、任務清單各自的狀態。"
      : "3. 用戶是否說過要離開、何時回來。",
    "4. 等用戶的事：報告上的 T、A、W 編號與報告網址；還沒核准的提案。",
    "5. 用戶在這個對話裡交代的限制與已拍板的決定（照原意，不改寫成更寬或更窄）。",
    "6. 改過哪些檔、哪些已驗、哪些還沒驗；還在跑的背景 agent 或指令；壓縮前正在做、還沒做完的那一步。",
    "可以省略：已完成步驟的過程、工具輸出全文、已經解決的錯誤。",
    "壓縮後第一件事：重讀上面的交接檔" + (away ? "與 away.md" : "") + "，用 git 確認正在做的那一步做到哪，再接著做；不要因為壓縮就停下來問用戶。",
  ];
}

function main(data) {
  const root = lib.projectRoot();
  const now = Date.now();
  const away = !!lib.awayFile(root, process.env); // 背景对话不算；linked worktree 看主资料夹那一份（跟 session-start 同一套）
  const sid = data && data.session_id;
  const transcript = data && data.transcript_path && fs.existsSync(data.transcript_path) ? data.transcript_path : "";
  const cwd = (data && data.cwd && fs.existsSync(data.cwd) && data.cwd) || root;
  let enabled = true;
  let cfg = lib.DEFAULT_CONFIG;
  try {
    cfg = lib.loadConfig(root);
    enabled = cfg.autoHandoff.enabled !== false;
  } catch (_) {}
  if (!enabled) return baseLines(away, "").join("\n"); // 关掉自动交接：只给摘要指示

  let st = null;
  let handoffPath = "";
  let extra = "";
  try {
    st = sid ? H.loadState(root, sid) : null;
    if (st && st.path && fs.existsSync(st.path)) handoffPath = st.path;
  } catch (_) {}

  try {
    if (handoffPath) {
      const since = st.writeAt || now - NO_HANDOFF_SINCE_MS;
      const record = H.buildAutoRecord(transcript, since, cwd, now);
      const text = fs.readFileSync(handoffPath, "utf8");
      if (/[\uFFFD\u0000]/.test(text)) {
        // 不是 UTF-8 的档（UTF-16、Big5…）：不改写，免得弄坏；记录改附在摘要指示里
        extra = "\n\n交接檔不是 UTF-8，沒有寫進去。摘要請把下面這段自動記錄照原樣保留：\n" + record;
      } else {
        H.cleanTmpBeside(handoffPath, now);
        H.writeFileAtomic(handoffPath, H.upsertAutoRecord(text, record));
      }
    } else {
      const since = (st && st.compactAt) || now - NO_HANDOFF_SINCE_MS;
      extra = "\n\n摘要請把下面這段自動記錄照原樣保留（腳本照 git 與對話紀錄產生）：\n" + H.buildAutoRecord(transcript, since, cwd, now);
    }
  } catch (_) {}

  const auto = data && data.trigger === "auto";
  try {
    if (transcript && auto) {
      const usage = H.readUsage(transcript);
      if (usage) {
        const cp = H.compactPoint(usage.model, root, cfg, st && st.model);
        // 这个对话修正过推算（视窗其实比较大）、或用量超过推算：不是这个视窗的压缩点，不记
        if (!cp.fixed && !(st && st.raised) && usage.tokens <= cp.estimate) H.recordObserved(root, usage, now, cp.window);
      }
    }
  } catch (_) {}

  try {
    if (st && sid) {
      st.phase = 0;
      st.remindTokens = 0;
      st.writeTokens = 0;
      st.calls = 0;
      st.compactAt = now;
      st.raised = false; // 压缩过（自动或手动）：之后照推算重新来，真的比较大会再修正
      st.raisedAt = 0;
      st.closed = false; // 结案暂停也到此为止
      st.closedPath = "";
      if (st.path && !fs.existsSync(st.path)) st.path = ""; // 进度档已经删了：不再记着它
      H.saveState(root, sid, st, now);
    }
  } catch (_) {}

  return baseLines(away, handoffPath).join("\n") + extra;
}

// 读完 stdin（最多等 2 秒）→ 输出 → 等写完才结束（输出接在管线上，提早 exit 会被截断，见 lib.emit）
lib
  .readStdinJson()
  .catch(() => null)
  .then((data) => {
    let text = "";
    try {
      text = main(data || {});
    } catch (_) {
      text = "";
    }
    return text ? lib.emit(text) : null;
  })
  .then(
    () => process.exit(0),
    () => process.exit(0)
  );
