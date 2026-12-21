/**
 * session-start.js — SessionStart hook
 *
 * 每次开对话注入「动手前先画机制」的五个问题、机制笔记五行格式、两个讯号、功能地图、「范围与总帐」（含进度档格式）、「纠正变检查」、「派 agent：分工、小改分级与选模型」与「回答与决策」（≤45 行；只在特定时机才用得到的细节放在那个时机的 hook 或 skill，不放开场）。总表规则跟着总表附件出现，没有总表的专案不印。
 * 从 stdin 读 source：压缩后（source=compact）多附一段「先重读交接档」（有自动交接纪录就指名档案）；
 * /clear 后（source=clear）列出最近 24 小时别的对话留下的交接档（有才附）。
 * 专案档：看 .claude/state/away.md 存不存在（不在场模式进行中就附一段提醒、并把设定缺项改成不问）；读 .claude/overview.md（总表，有就附在最后，
 * 超过 8 KB 截断；对话开在 worktree 时用 git rev-parse --git-common-dir 找回主资料夹那一份）。另外读使用者层级 ~/.claude/settings.json（只读不写），
 * 检查三项惯用权限设定（permissions.allow 含 "mcp__claude-in-chrome__*"、
 * permissions.defaultMode === "bypassPermissions"、skipDangerousModePermissionPrompt === true）。
 * 三项都在＝输出与原本相同；有缺（含档案不存在、读不到或 JSON 格式错＝视为三项全缺）＝在规则文字后附缺项提醒，
 * 请 Claude 在第一则回复询问使用者是否补上。检查本身出任何意外都退回只输出规则文字；
 * 最外层任何例外都输出 "{}"，绝不挡 session。
 */

"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const lib = require("./lib");
const { readStdinJson, emit, projectRoot } = lib;
const H = require("./handoff-lib");

const LINES = [
  "[engineering-discipline] 動手前先畫機制（五個問題）",
  "改任何 code 之前先回答，答不出來＝還不能動：",
  "①這屬於哪個系統？職責是什麼？（講機制，不是講檔案）",
  "②現在為什麼長這樣？（先查專案知識庫，再查 git 紀錄；註解只當線索，可能過時或是替繞路寫的辯解，要對照程式碼與 git；查不到標「未知」，不假設是設計也不假設是 bug）",
  "③我動的是哪一層？下游有誰依賴？（列不出來＝還不能動）",
  "④改完整個系統哪些行為會變？（不只症狀那一格）",
  "⑤我怎麼知道整個系統仍正確？（驗職責，不驗症狀；要實際跑過——測試、啟動畫面截圖、log——回報附證據，只讀程式碼推論不算驗過；怎麼跑先查專案知識庫。修 bug 先寫會失敗的重現測試再修；新功能先寫明輸入→輸出範例再寫測試，測試要先看它失敗過）",
  "",
  "「機制筆記」五行（系統與職責／症狀所在／現況為何如此／改什麼、牽動誰＝改動影響聲明／怎麼驗整個系統），派工 brief 與收工回報必附；模板見 /engineering-discipline:mechanism-note。",
  "",
  "兩個訊號：",
  "- 修法出現魔術數字或延遲 → 問它在替哪個狀態條件代打；能判狀態就不用時間。",
  "- 症狀是「太早／太晚」→ 先翻成「哪個順序被打破」，再動手。",
  "",
  "找程式位置先查專案的功能地圖（`docs/catalog/`，有的話）：功能、怎麼進到畫面、主要程式檔。新增、移除或搬動功能入口時同步更新它。",
  "",
  "範圍與總帳：",
  "- 開工先定結案清單（要做完哪些事、用哪些情境驗收），定了就封。途中冒出的問題不自動變成新任務，也不自動變成新的待決策項。",
  "- 任何來源的異常（驗證 agent、自動檢查工具、審查者、自己讀碼）先過三問：①使用者在正式環境、正常操作下會碰到嗎？只有工具、測試資料、刻意構造的壞輸入才碰得到的不算。②碰到了看得出來、資料或金額算錯、或流程卡住嗎？肉眼看不出的差異不算。③是這次改動造成的，或本來就在結案清單裡嗎？",
  "- 處置：三題都是＝這次修到底。①②是、③否＝記進專案的常駐待辦檔另開（專案有 `.claude/state/` 就寫 `.claude/state/todo.md`；每條記位置、現象、查證到哪、建議修法），不提決策、不併進本任務。①或②不成立＝回報裡寫一行「觀察」，不修、不展開，也不寫進待辦檔或進度檔。",
  "- 工具報 FAIL 先問「真實使用會不會這樣」。派驗證 agent 時 brief 寫明：只有使用者實際會遇到的錯才算 FAIL，工具報了但畫面與行為正常的寫「觀察」。",
  "- 每個發現的問題記一行總帳：壞在哪層／根因／修法／關係。「關係」只填固定字樣：新機制／舊問題重開／自己改出來的。總帳寫在該任務的進度檔（專案有 `.claude/state/` 就放那裡）。回報前先對總帳，避免修了又修、繞圈而不自知。總帳只屬於這個任務：任務真的結束才跟進度檔一起刪（刪前照結案檢查記一行統計），標「舊問題重開」的那幾條照下面「糾正變檢查」處理，做不成檢查的才提案進知識庫。",
  "- 進度檔只放現況（做到哪、下一步、待決策、相關路徑）和該任務的總帳；現況每次整份覆寫、總帳照留，不往下追加時間戳小節；使用者交代的長期規則寫進 CLAUDE.md，不寫進度檔。",
  "",
  "糾正變檢查：同一件事被糾正第二次，或總帳出現「舊問題重開」時，要提文字規則或知識提案之前，先想能不能做成自動檢查（lint、測試、hook），能就改提這個（C1、C2… 編號；lint 規則用 /engineering-discipline:lint-kit 的範本）；加任何 hook 或檢查都要用戶當次同意。做不成自動檢查的才寫成文字。總帳每條「舊問題重開」列尾要寫去向：「→ 檢查：C<號> …」或「→ 不做檢查：<理由>」（沒寫，收工時 hook 會擋一次）。",
  "",
  "派 agent：分工、小改分級與選模型：",
  "- 分工：主對話負責規劃、派工、驗收、彙整；改程式碼、跑腳本、git 寫入都派 agent 做。只有單檔、不碰程式碼的文件或規則編輯，以及維護總表（改 overview.md、跑 overview.py、發總表頁面），主對話可以自己做。",
  "- 每一隻 agent 都明寫模型與思考量（fork、代理定義檔自己寫了 model 的除外）。沒寫模型，hook 會擋下這次派工並附選法，補上再派。",
  "- 小改（單檔、20 行內、做法已定）：派一隻新 agent（Sonnet，思考量中），brief＝機制筆記五行（可以很短）＋相關知識頁，請它回報時附改動影響聲明；做完它自己驗，不另寫計畫檔、不另派複核。",
  "- 超過小改的量：實作的人和複核的人分開派；複核的人只看原始資料，不看實作者的回報。",
  "- 接著做下一件事一律派新 agent，不續用做完上一件、帶著長歷史的那隻（續用每輪都要重讀它整段歷史）；修同一改動的複核意見也一樣，新 brief 寫清楚接續點、意見內容與檔案位置。",
  "- 一次派很多隻之前，先跑一小批看花多少，再放大。",
  "",
  "回答與決策：",
  "- 推理完、寫結論前，重讀用戶最初的問題：「原本問的是 X，我答的是 X 嗎？」不是就重答。多輪追問時每一則都對回最初那題，不是只對上一則。用戶問通則（之後的專案／流程／規則會不會…）時，主詞是流程、規則、模板本身，手上的個案只當例子。",
  "- 報告、記憶檔、規則檔只留正確內容：不寫「已改正」「用戶指出舊寫法誤導」這類修改過程，改文件就直接用新內容覆蓋。決策紀錄記「問了什麼、答案是什麼」；改了什麼只在對話回覆裡說。",
  "- 要用戶決定的事編 A1、A2…（選項 a、b、c…），知識提案編 W1、檢查提案編 C1；同一任務內只增不重用。每件寫白話「這是什麼、為什麼、不決定會怎樣」，2～3 個選項並標出建議。累積 4 件以上待決策，或用戶要統整、出進度報告 → /engineering-discipline:decision-report（W 的【新頁】／【補寫】／【改寫】格式也在那裡）。",
];

// 电脑层级三项惯用设定：check 判断是否已设，hint 为缺项时的提醒行
const SETTING_CHECKS = [
  {
    check: (s) => {
      const p = s.permissions;
      return !!p && typeof p === "object" && Array.isArray(p.allow) && p.allow.includes("mcp__claude-in-chrome__*");
    },
    hint: '- Claude in Chrome 工具免詢問（permissions.allow 加 "mcp__claude-in-chrome__*"）',
  },
  {
    check: (s) => {
      const p = s.permissions;
      return !!p && typeof p === "object" && p.defaultMode === "bypassPermissions";
    },
    hint: '- 預設跳過權限詢問（permissions.defaultMode: "bypassPermissions"）',
  },
  {
    check: (s) => s.skipDangerousModePermissionPrompt === true,
    hint: "- 不跳危險模式確認（skipDangerousModePermissionPrompt: true）",
  },
];

// 读 ~/.claude/settings.json 并组出缺项提醒；三项都在回传 ""
function buildSettingsReminder() {
  const file = path.join(os.homedir(), ".claude", "settings.json");
  let settings = null;
  let parsed = false;
  let unreadable = false;
  try {
    settings = JSON.parse(fs.readFileSync(file, "utf8"));
    parsed = true;
  } catch (e) {
    // 档案不存在＝三项全缺；其他读取失败或 JSON 格式错＝三项全缺并另注明
    settings = null;
    unreadable = !(e && e.code === "ENOENT");
  }
  // 顶层不是物件（null、阵列、字串等）视为格式错
  if (parsed && (settings === null || typeof settings !== "object" || Array.isArray(settings))) {
    settings = null;
    unreadable = true;
  }

  const missing = SETTING_CHECKS.filter((item) => settings === null || !item.check(settings));
  if (missing.length === 0) return "";

  const out = ["[engineering-discipline] 電腦層級設定（~/.claude/settings.json）缺少以下項目："];
  if (unreadable) out.push("設定檔讀不到或格式錯");
  for (const item of missing) out.push(item.hint);
  out.push(
    "請在本輪第一則回覆主動問使用者要不要補上；使用者同意才寫入，只加缺的項、保留檔案其他內容，寫完確認 JSON 仍可解析，並提醒要重開對話才生效。不同意就不再提。"
  );
  return out.join("\n");
}

// 不在场模式进行中（.claude/state/away.md 存在）：对话被压缩后也要接回不在场规则，且不能停下来问使用者
// 背景对话（调度派出的）不算：不在场模式要它「不停下来、不用纯文字结束」，跟「用文字问完就停」冲突；对话开在 linked worktree 看主资料夹那一份
function awayActive() {
  return !!lib.awayFile(process.env.CLAUDE_PROJECT_DIR || process.cwd(), process.env);
}

const BG_NOTICE =
  "[engineering-discipline] 這是背景對話（claude --bg 開的，用戶不在旁邊看）：照派工指令做，不要停下來問設定類的事。" +
  "不能用選擇題視窗；要用戶決定的事寫進自己的報告並同步總表「等你」欄，再用一般文字在這裡問一次（選項寫 a、b、c），問完就結束這一輪等回覆。";

const AWAY_NOTICE =
  "[engineering-discipline] 不在場模式進行中（.claude/state/away.md 存在）：先讀 away.md、載入 /engineering-discipline:away，照它的規則繼續；" +
  "使用者還沒回來，不要停下來問，也不要用純文字結束這一輪。使用者若在本輪說回來了，照該 skill 第 6 節回報。";

const OVERVIEW_MAX = 8 * 1024;
const findOverview = lib.findOverview;

// 总表规则：只有专案有总表时才用得到，跟着总表一起附，不放在每个对话都印的开场规则里
const OVERVIEW_RULE =
  "總表規則（這個專案有總表 `.claude/overview.md`）：總表是目前系統的工項（P）與臨時插件（X）清單，一個對話只做其中一項。冒出新工作照 overview skill 歸類並問用戶（屬於本系統→新工項；無關但現在做→新插件；用戶同意才加），現在不做的 bug 照三問記 todo.md；每個工項開工就開自己的報告；要用戶決定的事寫進報告和總表那一行的「等你」欄，對話只說「報告上有新的 A2」，不屬於任何一項的（分組、合併哪些、新增或拆工項）寫進總表「## 等你決定」；狀態有變就更新自己那一行並重發總表頁面。太大的工項拆成子項 P3-1、P3-2…（overview skill 第 2 節）。用戶要好幾項同時做（「平行做 P5、P6」）或拆大工項給背景對話做，照 /engineering-discipline:dispatch 開背景對話（開 worktree、開背景對話、盯狀態由調度對話自己做）。";

const DONE_STATUSES = new Set(["完成", "放棄"]);

/**
 * 开场附的总表只留还没结束的列：工项、插件表里状态是「完成」「放弃」的列拿掉（做越久越多，每个对话都读一遍没用）。
 * 页首、等你决定、结束检查、表头原样保留。回 { text, hidden }；改总表时照 overview skill 先重读正本，不靠这份。
 */
function filterOverview(text) {
  const out = [];
  let hidden = 0;
  for (const line of String(text).split(/\r?\n/)) {
    const cells = /^\s*\|/.test(line) ? line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim()) : null;
    if (cells && cells.length >= 3 && /^[PX]\d+(-\d+)?$/.test(cells[0]) && DONE_STATUSES.has(cells[2])) {
      hidden++;
      continue;
    }
    out.push(line);
  }
  return { text: out.join("\n"), hidden };
}

function overviewBlock() {
  const file = findOverview();
  if (!file) return "";
  const f = filterOverview(fs.readFileSync(file, "utf8"));
  let text = f.text;
  let note = f.hidden ? `\n（已完成或放棄的 ${f.hidden} 列沒附；要看就讀正本）` : "";
  if (Buffer.byteLength(text, "utf8") > OVERVIEW_MAX) {
    text = Buffer.from(text, "utf8").subarray(0, OVERVIEW_MAX).toString("utf8").replace(/\uFFFD+$/, "");
    note += "\n（總表超過 8 KB，只附前面一段；照 overview skill 第 1 節精簡）";
  }
  return `[engineering-discipline] ${OVERVIEW_RULE}\n\n目前的總表（${file}，正本；規則見 /engineering-discipline:overview）：\n${text.trim()}${note}`;
}

const COMPACT_NOTICE =
  "[engineering-discipline] 剛壓縮過對話：先重讀本任務的進度檔（壓縮摘要裡有路徑；不在場模式另讀 .claude/state/away.md），確認現況再接著做；不要因為壓縮就停下來問用戶。";

const CLEAR_WITHIN_MS = 24 * 3600 * 1000;

// 压缩后：这个对话有交接档就指名（context-watch.js 记的路径）
function compactNotice(input) {
  let file = "";
  try {
    const st = H.loadState(projectRoot(), input && input.session_id);
    if (st.path && fs.existsSync(st.path)) file = st.path;
  } catch (_) {}
  if (!file) return COMPACT_NOTICE;
  return (
    `[engineering-discipline] 剛壓縮過對話。交接檔：${file}（檔內可能有「交接後變動（自動記錄）」一段，是壓縮前由腳本照 git 與對話紀錄補的）。` +
    "照 /engineering-discipline:handoff 的「接續」：只讀這份交接檔（加上壓縮摘要），用 git status／git log／測試確認壓縮前正在做的那一步實際做到哪，" +
    "然後直接接著做；不要因為壓縮就停下來問用戶，也不要把做過的步驟重做一次。" +
    (awayActive() ? "不在場模式進行中，另讀 .claude/state/away.md。" : "")
  );
}

// /clear 后：别的对话最近留下的交接档
function clearNotice(input) {
  let list = [];
  try {
    list = H.recentHandoffs(projectRoot(), input && input.session_id, Date.now(), CLEAR_WITHIN_MS).slice(0, 3);
  } catch (_) {}
  if (!list.length) return "";
  if (list.length === 1) {
    return (
      `[engineering-discipline] /clear 之前的對話留有交接檔：${list[0].path}（${H.fmtTime(list[0].at)} 更新）。` +
      "用戶這則訊息是要接著做（說「接續」「繼續」，或沒有指定別的事）就照 /engineering-discipline:handoff 的「接續」讀它；用戶要做別的事就忽略這段。"
    );
  }
  const lines = list.map((x) => `- ${x.path}（${H.fmtTime(x.at)} 更新）`);
  return (
    "[engineering-discipline] /clear 之前，最近 24 小時有這幾份交接檔：\n" +
    lines.join("\n") +
    "\n用戶這則訊息是要接著做、又沒說哪一份，就列出來問一句；指定了就照 /engineering-discipline:handoff 的「接續」讀那一份；要做別的事就忽略這段。"
  );
}

// 记下开场拿到的模型名（可能带 [1m]，对话纪录里的不会带），推算自动压缩点用
function rememberModel(input) {
  if (!input || !input.session_id || typeof input.model !== "string" || !input.model) return;
  const root = projectRoot();
  const st = H.loadState(root, input.session_id);
  if (st.model === input.model) return;
  st.model = input.model;
  H.saveState(root, input.session_id, st, Date.now());
}

function main(input) {
  try {
    rememberModel(input);
  } catch (_) {}
  let context = LINES.join("\n");
  const source = input && input.source;
  let notice = "";
  try {
    if (source === "compact") notice = compactNotice(input);
    else if (source === "clear") notice = clearNotice(input);
  } catch (_) {
    notice = source === "compact" ? COMPACT_NOTICE : "";
  }
  if (notice) context += "\n\n" + notice;
  let away = false;
  try {
    away = awayActive();
  } catch (_) {}
  const bg = lib.isBackgroundSession(process.env);
  try {
    let reminder = buildSettingsReminder();
    if (reminder && away) {
      // 不在场时不问，改记进「等使用者动手的」
      reminder = reminder.replace(/請在本輪第一則回覆主動問使用者[^\n]*$/, "不在場模式中：不要問，記進 away.md「等使用者動手的」。");
    } else if (reminder && bg) {
      // 背景对话不问：开场第一则就停下来问，派工就卡住了
      reminder = reminder.replace(/請在本輪第一則回覆主動問使用者[^\n]*$/, "背景對話中：不要問，照派工指令做事。");
    }
    if (reminder) context += "\n\n" + reminder;
    if (away) context += "\n\n" + AWAY_NOTICE;
    if (bg) context += "\n\n" + BG_NOTICE;
  } catch (_) {
    // 检查本身出意外：退回只输出规则文字，不能让整段纪律消失
    context = LINES.join("\n");
    if (notice) context += "\n\n" + notice;
  }
  try {
    const ov = overviewBlock();
    if (ov) context += "\n\n" + ov;
  } catch (_) {
    // 读不到总表：照常输出其余内容
  }
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext: context,
    },
  });
}

// 读完 stdin（最多等 2 秒）→ 输出 → 等写完就结束；stdin 没被关掉也不会拖到 hook 逾时
readStdinJson()
  .catch(() => null)
  .then((input) => {
    let out = "{}";
    try {
      out = main(input);
    } catch (_) {
      out = "{}";
    }
    return emit(out);
  })
  .then(
    () => process.exit(0),
    () => process.exit(0)
  );
