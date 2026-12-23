# engineering-discipline-plugin

Claude Code marketplace，只含一个 plugin：`engineering-discipline`。

**用途**：不分专案的工作纪律。规则只写成文字，对话一长就会被稀释，所以用 hook 放进流程：开对话时自动带入规则，在该检查的时机自动检查。纯 node、无相依。

目前收八组规则，另附一个回覆风格、一个操控 Edge 的工具与一个权限设定提醒：

### 一、修改前先画机制

- **为什么**：修 bug 只盯眼前症状，容易修好 A 弄坏 B，多轮才收敛。
- **规则**：
  - 动手前回答五个问题，写成「机制笔记」五行（系统与职责／症状所在／现况为何如此／改什么、牵动谁／怎么验整个系统）。第五行要实际跑过（测试、启动画面截图、log）并附证据，只读程式码推论不算验过。修 bug 先写会失败的重现测试再修（写不出自动测试就写可重跑的重现步骤）；新功能先写明输入→输出范例（含边界值，用户确认）再写测试；测试要先看它失败过。
  - 找程式位置先查专案的功能地图（`docs/catalog/`），新增、移除或搬动功能入口时同步更新。
  - 「范围与总帐」：开工先定结案清单、定了就封；任何来源的异常先过三问（使用者正常操作会碰到吗、看得出来或算错或卡住吗、是这次造成的吗），三题都是才这次修，①②是③否记待办另开，①或②不成立只写一行观察（不写进待办或进度档）；每个发现的问题记一行总帐，标明新机制／旧问题重开／自己改出来的，总帐只属于该任务、任务结束时跟进度档一起删（先记一行统计）；进度档只放现况与总帐，现况整份覆写不追加，长期规则写进 CLAUDE.md。
- **检查时机**：
  - 动手前——主对话这一轮第一次要改正式程式码，而这一轮还没有机制笔记。
  - 派工时——修改类 brief 没附机制笔记。
  - 收工时——宣称修好，回报却没附改动影响声明。
  - 收工时——程式码有变就自动验证（`verify-gate.js`，Stop hook）：用 git 判断这个对话开始后程式档有没有变（含子代理改的、用 sed 之类 shell 指令改的、已经 commit 的），有变才跑。① 型别检查：专案根有 `tsconfig.json`、专案自己装了 typescript（往上找 node_modules，不用全域的）就跑 `tsc --noEmit`；有变动的档案里的错每次报，其他档案的错同一个对话同一条只报一次（提醒照范围规则处理）。② 测试指令：设定 `verify.command` 才跑（例 `"npm test --silent"`；不自动猜 package.json 的 test，npm init 预设的会永远失败、有的是 watch 模式）。没过就挡下附错误行与输出尾段；没改东西再收工就放行（可能是在问用户），改了再收工会重跑，同一轮连续挡 3 次放行。开场记基准，用户原本就有的未 commit 变动不算。程式档含 ts／js／vue／cs。自动判断专案类型：Cocos Creator（`package.json` 有 `creator` 栏位）跑 tsc，专案没装 typescript 时跟用户说一次怎么装（不挡）；Unity（有 `ProjectSettings/ProjectVersion.txt`）没设 `verify.command` 就不跑——编辑器开着同一个专案时命令列的 Unity 开不起来，产生的 .csproj 也不适合 dotnet build——第一次跟用户说一次（每个专案只说一次，不挡），设了 command 就照跑。设定 `verify: false` 关掉，或 `{ typecheck, command, timeoutMs }`。测试一整套慢的话，`command` 只放几个关键流程，其余留给 CI。

### 二、派 agent：分工与选模型

- **为什么**：主对话自己动手实作，context 会被实作细节塞满，规划与验收也没有人把关；派工不写模型会沿用主对话的最高档，一次派很多只，额度很快用完。
- **规则**：
  - 分工：主对话负责规划、派工、验收、汇整；改程式码、跑脚本、git 写入都派 agent 做；只有单档、不碰程式码的文件或规则编辑，主对话可以自己改。
  - 每一只 agent 都明写模型与思考量；依「判错的代价多大、做法定了没」选档；大批派工前先跑一小批量单价。
  - 小改（单档、20 行内、做法已定）：派一只新 agent（Sonnet／中），brief＝机制笔记五行（可以很短）＋相关知识页；它自己验，不另写计划档、不另派复核。超过这个量才实作与复核分开派。
  - 接着做下一件事一律派新 agent，不续用带着长历史的那只（续用每轮都要重读整段历史，一个 5 行修正就能烧掉几十万 token）；修同一改动的复核意见也一样。
- **检查时机**：派工时没写明模型（fork、代理定义档自己写了 model 的除外）→ PreToolUse hook 挡下这次派工，原因里附选法（哪类工作用哪个模型、思考量），补上再派；挡在派出去之前，不会先用错的模型跑一轮。选法只在这里出现，不放开场规则。设定 `modelGate: "warn"` 改回只提醒。分工目前只有开场注入的文字。

### 三、纠正一次就改成自动检查

- **为什么**：同一件事被纠正第二次，表示文字规则没挡住它；再加一条文字只会更容易被稀释。
- **规则**：同一件事被纠正第二次，或总帐出现「旧问题重开」时，要提文字规则或知识提案之前，先想能不能做成自动检查（lint、测试、hook），能就改提这个；加任何 hook 或检查都要用户当次同意；做不成自动检查的才写成文字。总帐每条「旧问题重开」列尾写去向：「→ 檢查：C<号> …」（C 编号只增不重用，要用户同意才加）或「→ 不做檢查：<理由>」。
- **检查时机**：开场注入的文字；回合结束时 Stop hook（`recheck-gate.js`）看这一轮写过的进度档，总帐段里有「舊問題重開」却没写「檢查：」或「不做檢查」的列，就挡下一次请 Claude 补去向（同一对话同一列只提醒一次；程式码区块里的不算；`recheckGate: false` 关掉）。「被纠正第二次」还是只有文字，因为用程式判断不出来。
- **规则范本**：`/engineering-discipline:lint-kit` 附 `agent-rules.mjs`（ESLint 9 flat config，纯 JS）：禁没附连结的说明型注解（注解没人检查、会过时，也常被 agent 拿来替绕路的写法辩护；附 issue、规格连结的放行，工具指令、授权宣告也放行）、禁特定 API（`bannedApis`）、目录 import 边界（`importBoundaries`）。错误讯息写给 agent 看：原因＋正确做法。用户同意 C 提案后照 skill 步骤加：只加那一项、先量既有违规数，多的话让用户选先 warn 还是先清。
- **改完档自动跑 lint**：规则要有东西去跑才有用。PostToolUse hook（`lint-on-edit.js`，matcher `Edit|Write|MultiEdit`）每改一个 js／ts／vue 档，就从那个档往上找专案的 ESLint 设定（`eslint.config.*` 或 `.eslintrc*`），用专案自己装的 eslint 检查那一个档（找不到设定或没装 eslint 就什么都不做，不会用 npx 下载；逾时 20 秒放行）。有 error 就把「行:栏 规则 讯息」回给改档的那一方，子代理改档也一样。分两类：这次改到的行（Edit 用 new_string 的位置算，Write 整个档都算）每次都报；其他行多半是原本就有的，同一个对话、同一个档、同一条只报一次，并提醒照范围规则处理、不要顺手修。warning 预设不报（`lintOnEdit.warnings: true` 才报）；`lintOnEdit: false` 关掉。

### 四、结案检查

- **为什么**：对话结束时常留下暂存脚本、截图、debug log、没拍板的决策和完结了还没删的进度档；逐项问使用者又很烦。
- **规则**：使用者要结案时，先自己跑完六步再一次回报——清本对话产生的一次性残留（不确定来源、可重用、看起来重要的才先问）；盘整个对话还没拍板的 A 决策、没回覆的 W 提案、结案清单没验过的项目、做一半的事；**删进度档前先整理**：试验／路线结论、会再踩的坑走 `/wiki:review` 提案进知识库，使用者交代的长期规则提案进 CLAUDE.md，任务真的结束时总帐先在 `.claude/ledger-stats.md` 记一行「关系」统计（`review-stats.js` 用）再删，其余过程直接删；进度档完结就删、还有待办就搬到 `.claude/state/todo.md`（观察不搬）、还没做完要换对话就改用交接（见四之三）；有总表就更新本对话那一项的那一行、新冒出来的工作经使用者同意加成工项或插件、重发总表页面；最后给结论「可以关闭对话」或「还不能关＋原因」，要使用者决定的合成一个问题。
- **检查时机**：手动。使用者输入 `/engineering-discipline:close`，或说「可以结案吗」「收工」「能关对话吗」时载入 skill；没有 hook。

### 四之一、不在场模式

- **为什么**：开场规则预设使用者在场——要决定的事停下来问、卡住就交还。使用者离开几个小时时，这会让整段时间卡在等人。
- **规则**：使用者说要离开（开工时讲或做到一半才讲都行），主对话用一则讯息列出任务清单与各自上限、写下 `.claude/state/away.md`（离开期间的锚点），然后不再停下来等：要决定的照建议选项先做并记成待决策；卡住、超时、原本要交还的，写交接、标未完成、换下一件；push、Release、删除、改 CLAUDE.md 这类收不回来的做到前一步就停；wiki 提案只列不写；报告不轮询。全部做完或到了预计回来的时间就出一份决策报告并停下。使用者回来时一次回报所有结果，合成一个问题。
- **检查时机**：手动。使用者说「我要离开 N 小时」「接下来不在」「要出门／去睡了，你继续做」，或输入 `/engineering-discipline:away` 时载入 skill；没有 hook。

### 四之二、总表（一个系统一份）

- **为什么**：一件事一个对话，对话之间要有一个地方看得到「这个系统还有哪些事、各在什么状态」，新对话开场也要自动知道。
- **规则**：一份总表＝一个系统（例如公会系统），正本是专案主资料夹的 `.claude/overview.md`，固定格式。总表最上面可以有「等你决定」一区（总表-A1：不属于任何一项的问题，像分组、要合并哪些、要不要新增或拆工项；编号一路往下编、不重用，头栏「下一个决定编号」记下一号；回答完就删掉）。系统里的子功能是工项（P1、P2…，每份总表从 1 编；太大的工项拆成子项 P3-1、P3-2…，紧接在母项底下，页面上缩排显示、做完的收起来；母项归拆它的对话，先开母项报告再问拆法，每个子项是一般工项：自己的对话、报告、那一行；子项都完成或放弃，母项才能完成）；跟系统无关、临时插进来的是插件（X1、X2…，全专案一路往下编，不挡总表结束、没做完就带到下一份）。同时只有一份总表；没有分系统时可以只用插件区。一个对话只做一项，收工时只改自己那一行（先重读、精准替换、跑 `overview.py --check`）；新增工项或插件要使用者同意。专案原本有「整个专案一份」的旧报告时，冻结当纪录，没处理完的编号搬进各工项的报告。总表不进 git，只在这台电脑上。给使用者看的总表页面由 `overview.py --page` 转出来发成 Artifact，不手写。每个工项或插件一开工就开自己的决策报告（报告头一行「← 总表」连回总表；总表页面上该项的标题连到报告），编号在各报告里各自从 1 编，跨项目写成 P2-A1；要使用者决定或动手的事一律写进报告并同步总表那一行的「等你」栏，对话里只指向报告。总表结束前要把 todo.md 过一遍（现在修／延后／不修），系统的结论提案进知识库，总表封存到 `.claude/archive/`。
- **检查时机**：开场 hook 有总表就附上，连同总表规则一起（没有总表的专案不印这段规则）；附的总表拿掉状态「完成」「放弃」的列（做越久越多，每个对话都读一遍没用；改总表照旧先重读正本）（在 worktree 里开的对话也会找回主资料夹那一份）；回合结束时 Stop hook（`overview-sync.js`）检查这一轮改了进度档（或这个对话写过进度档、这一轮 commit 了）、这一轮却没改总表，就挡下一次提醒同步那一行（同一对话 30 分钟内最多一次；没变就不改；都不另外回报，照原本的话结束；进度档不属于总表任何一项时同一个档只提醒一次；派给 agent 的 commit、关掉自动交接时只有 commit 的轮次看不到；设定 `overviewSync: false` 关掉）；结案检查多一步「更新总表」；`overview.py --check` 检查格式；`build.py --check` 在有总表的专案检查报告头的「← 总表」连结。

### 四之三、交接与接续

- **为什么**：一件事做到一半要换对话（context 快满、换电脑、想重开）时，以前要另外交代一大段，才不会漏掉还在跑的 agent、没核准的提案、交接档名。
- **规则**：说「交接」「换对话」「context 快满了」→ 等背景工作回报、清残留、把进度档整份重写成交接用的现况（做到哪、下一步、待使用者决定含没核准的提案编号、相关路径；总帐照留）、有总表就更新自己那一行，最后给一行「接续 .claude/state/<任务名>.md」。新对话收到「接续 …」只读那份交接档与总表，五行内确认现况，没有要问的就直接做下一步。事情做完用结案检查，没做完用交接。
- **自动交接**：Claude Code 在 context 快满时会自动压缩、对话继续跑（使用者不在时也一样；前提是自动压缩没被关掉）。为了压缩后不用重新摸索进度，快到压缩点时由 hook 提醒 Claude 先把进度档写成交接格式：
  - 门槛看「离自动压缩点还剩多少 tokens」，不看百分比（一步吃掉的 context 跟视窗大小无关）。压缩点＝自动压缩视窗 − 约 33K（官方：400K 视窗约 367K、1M 视窗约 967K 压缩）；视窗依序取设定 `autoHandoff.compactAt`、环境变数 `CLAUDE_CODE_AUTO_COMPACT_WINDOW`、settings 档的 `modelSettings`／`autoCompactWindow`、模型预设（原生 1M 的新模型 400K）。环境变数不带单位的数字就是 tokens（官方：`=200` 是 200 tokens，拉到 100K 下限）。`modelSettings` 只认完全相同或只差日期后缀的模型名；它写 `"auto"`（`/autocompact auto`）就用模型预设，不往下读顶层的 `autoCompactWindow`。设了 `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`：压缩点取「视窗×百分比」与预设点较早的；原生 1M 模型在云端以外、没指定视窗时，视窗照官方改成 1M。同一个模型、同一个视窗之前真的自动压缩过（不是闲置压缩），当时的用量比推算早（但不低于推算的六成）就用它；用量超过它 20K 还没压缩＝这笔纪录不对，删掉。对话纪录里的真实用量超过推算的压缩点 20K 以上却还没压缩＝推算错了（例如 `[1m]` 视窗没算到）：先退回不含实际压缩纪录的推算，还不够就用 1M 视窗（照样套百分比）重算；改到还没进门槛的点时提醒阶段归零，不会一路提醒到底；修正后的点记在状态里（只套在同一个模型上），下一次压缩（自动或手动）后恢复照推算。记过的进度档被删了（任务结案）就暂停提醒、Stop 也不挡；写了新进度档、旧档又出现、又多用 10K、或压缩后就恢复，下一个任务照样会被提醒写交接档。设定直接指定 `compactAt` 时不自我修正。
  - 剩 80K（软门槛）：等到「一步完成」（Agent 回报、git commit 成功、写进度档或总表、任务打勾、回合结束）提醒写一次完整交接档；之后每一步提醒只更新「现况」「下一步」两段（刚更新过就不提醒）。剩 40K（硬门槛）：不等一步完成也提醒，至少隔 10K。回合结束时本轮动过手、交接档却没更新，挡下一次请 Claude 先更新。
  - 检查本身不进 context：没到门槛什么都不输出（每次工具呼叫约 40 毫秒）。工具输出也算进用量，图片与 base64 每张只算约 1.6K。
  - 压缩那一刻，PreCompact hook 用脚本在交接档补一段「交接后变动（自动记录）」：交接档最后一次更新之后的 commit（所有分支）、还没 commit 的变动、改过的档、跑过的指令、派出的 agent、使用者最后一则讯息。只读 git（`log`、`--no-optional-locks status`），不改任何东西；git 读不到时照实写「读不到」，不写「无」。这一段有结尾标记，只换这一段，进度档其余内容、总帐、换行符号原样保留，先写暂存档再改名。同时告诉压缩摘要要保留什么。
  - 压缩后开场 hook 指名交接档，请 Claude 用 git 确认压缩前那一步做到哪再接着做；使用者打 `/clear` 后，开场 hook 列出最近 24 小时别的对话留下的交接档。
  - 门槛可在设定档的 `autoHandoff` 改（`softRemaining`、`hardRemaining`、`hardEvery`、`compactAt`、`enabled`）。每个对话的交接状态记在使用者层级 `~/.claude/engineering-discipline/handoff/sessions/<session_id>.json`（7 天没动自动清掉），不在专案里建资料夹。
  - 看不到的视窗来源（`--autocompact` 旗标、受管设定、被放大的视窗）算不到，算错时多半是偏早提醒。
- **检查时机**：交接手动（skill）；自动交接由 PostToolUse／Stop hook（`context-watch.js`）提醒；压缩前后由 PreCompact、SessionStart hook 处理。

### 四之四、调度（背景对话平行做）

- **为什么**：一个对话只做一项，开发速度慢；子代理又不能跟使用者直接对话。Claude Code 的背景对话（`claude --bg`）是完整、独立的对话：在背后自己跑、有自己的 context、会载入同一套 plugin 规则与总表，使用者可以 `claude attach` 进去直接对话，也能用 `claude agents` 一次看全部。
- **规则**（`/engineering-discipline:dispatch`）：开始前先载入 overview 与 decision-report skill。要使用者决定的事调度对话也不在对话里问：属于某一项的请那一项的背景对话写进它的报告，不属于任何一项的（分组、合并哪些）写进总表「等你决定」。使用者说「P3 拆开来做」时，调度对话就是母项的对话：先开母项报告，拆法、分组、授权写成母项报告的 A，同意后才把子项加进总表，再把子项当一般工项派工（同一条队伍的子项可以沿用同一个 worktree；依赖别的子项的，等依赖都完成，从它们完成时的 commit 开）；母项的进度档就是调度纪录（照交接格式，第一行写接续要载入的 skill）。使用者说「平行做 P5、P6、P8」，这个对话当调度员——读总表与各项计划，会改到同一批档案的排队，其余同时开（`dispatch.maxParallel`，预设 3），预设只派「排队」的项目，分组连同要授权的 git 动作给使用者确认一次；每一项先开好自己的 worktree（`.claude/worktrees/<编号>-<简称>`），在子 shell 里用 `claude --bg --name P5 --disallowedTools AskUserQuestion -- "<派工指令>"` 开背景对话（派工指令用 heredoc 传）。开 worktree、开背景对话、盯状态由调度对话自己做（分工规则的例外）。派工指令固定写：照总表第 5 节开报告、维护那一行；只在自己的 worktree 改档（总表与 todo.md 在主资料夹，是例外）；问题写进报告并用一般文字问、问完就停；被检查挡下就停下来回报，不准写授权档；不 push、不合并；总表那一行的状态要跟实际一致。调度对话用背景执行跑 `scripts/dispatch-watch.js --record <调度纪录档名> P5=<对话编号> P6=<对话编号>:parked …`：定时查 `claude agents --json --all`，盯着的对话一停下来（含一开始就停着、编号找不到）就结束，印出判读、总表那一行、log 尾段；等你、卡住、卡在视窗的加 `:parked` 一起盯（停着不变不报；使用者自己 attach 回答后它接着做完、状态或总表那一行有变就报，失败、不在清单上的不列；比对基准存在 `.claude/state/dispatch-watch.<调度纪录档名>.json`，两个 watcher 之间的变化也不漏，总表那一行读到空的当「不知道」）；同一个调度对话同时只留一个 watcher（新开的写进 `.claude/state/dispatch-watch.<调度纪录档名>.owner`，旧的下一轮或报告前看到就安静结束，exit 4；不同调度对话档名不同、各盯各的；`--record` 取档名，中文也行；新档还没有时读旧版的 `dispatch-watch.json`。调度进行中升级 plugin 的，先等旧版 watcher 结束再开新的，免得报两次），调度对话压缩后照交接重开不会重复报；「进行中却停了」同一项只提醒一次（调度纪录记「已提醒」），第二次当卡住；以总表那一行判断完成／等你／卡住，做完的自动接下一个排队的，等你的跟使用者说一声，被 git 检查挡的问使用者授权后转讯息请它重试，卡在视窗的请使用者 attach 或用手机回覆。使用者在调度对话打「P5-A1-a」或「P5 回好了」，调度对话用 SendMessage 转给那个背景对话。全部做完列出各分支，合并照专案 git 规则，使用者同意后才停掉背景对话、移除 worktree。
- **检查时机**：PreToolUse hook（`bg-ask-gate.js`，matcher `AskUserQuestion`）在背景对话（有 `CLAUDE_JOB_DIR`、且没有 `CLAUDE_CODE_SESSION_ATTENDED=1`）里挡掉选择题视窗——那种视窗要有人亲手按才会关，转过去的答案收不到；派工时的 `--disallowedTools` 是第一道，这是第二道，也涵盖使用者自己手动开的背景对话。背景对话开场 hook 另附一段背景对话说明，不附权限设定提醒，也不算不在场模式；总表整个 repo 共用一份，对话开在子资料夹或 linked worktree 都会找主 checkout 那一份；不在场模式（开场与压缩摘要同一套判断）与 plugin 设定档只在 linked worktree 才回退到主资料夹（设定档每个档各自回退，worktree 没有的那个读主资料夹的；一般 checkout 与子资料夹不往上找，路径经过符号连结也不会误判）。背景对话照该资料夹的预设权限模式启动，不是 bypassPermissions 的话改 `.claude/` 底下的档会卡在权限询问，调度时先问使用者要不要加 `--permission-mode`。

### 五、回答与决策

- **为什么**：推理会绕着眼前个案打转，结论答成别的问题；文件写进修改过程，读的人分不清哪句是现行规则；要使用者决定的事散在对话里，回覆时对不上号。
- **规则**：
  - 写结论前重读使用者最初的问题；问通则时主词是流程、规则、模板本身，个案只当例子。
  - 报告、记忆档、规则档只留正确内容，不写修改过程。
  - 要决定的事编 A1／选项 a、b、c，提案编 W1（编号后标【新页】、【补写】〔加内容〕或【改写】〔改、合并、删〕，补写与改写写明那页已有什么、这次变动什么；`build.py --check` 会查），同一任务只增不重用；每件写白话说明与 2～3 个选项。
  - 累积 4 件以上待决策或使用者要求统整时，用 `/engineering-discipline:decision-report` 出 HTML 报告（3 个分页共 8 段：进度〔现在在做什么、要留意的、各阶段状态〕、要你回覆〔要你动手的、待决策、待同意的提案〕、纪录〔做完的工作、已处理〕；可点的选项框（使用者在报告上点选、Claude 更新报告时读取；预设不定期读，点完回对话说一声，使用者明说才每 30 分钟检查——定期检查每次都带整段对话跑，很贵）、修前修后对比图、主动刷新），附 `build.py`：把截图内嵌成单档 HTML，`--check` 在发布前检查报告（数字对得上、长度上限、状态一致、编号顺序、修改过程字眼）。
- **检查时机**：开场注入的文字＋skill；发布报告时 PreToolUse hook（`report-check-gate.js`，matcher 是名称含 artifact 的工具，只看发布：名称含 publish，或动作栏不是读、列、db、留言、edit 之类）从参数里找要发布的 HTML（参数本身是 HTML，或 path／file 栏位里存在的 .html 档；`publish_files` 的 `as` 是 artifact 里的路径，不看；Artifact 工具的 `file_path` 有 `root` 时相对 `root`，带 `edits` 时先套上再查，套不上就放行），有 `data-dr` 标记（决策报告模板才有，总表页面没有）就跑 `build.py --check`，印出警告才挡下并附检查结果；找不到能用的 python（python3／python／py -3，Python 2 或太旧的算不能用）、检查自己当掉或逾时都放行，整个 hook 最多 25 秒；只改几个字的 `edit_version` 拿不到整页，查不到；设定 `reportCheck: false` 关掉。

- **对话里列选项的检查**：Stop hook（`ask-gate.js`），有总表的专案，这一段（最近一笔使用者讯息、背景工作通知或转来的讯息之后；压缩摘要不算新的一段）最后在对话里列了 a／b 选项（两行以 a、b 开头，或同一行「a：…；b：…」；程式码区块、行内 code、缩排的程式码不算），这一段却没写报告或总表（会写入的 artifact 工具、改总表、跑 overview.py --page，或用 SendMessage 请背景对话写；只读报告、跑 build.py 或 --check 不算），挡下一次提醒先写进去；提到总表上已经写好的编号（总表-A1、P5-A1、「X9 报告上有 A2」「P5 在等你：A1」）的那一句和紧接的选项不算，同一段又问新问题照挡；之前已经写过、只是再列一次的照原本的话结束即可；`askGate: false` 关掉。

### 回覆风格「精简白话」

`output-styles/concise-plain.md`：最后一则讯息要能单独看懂、逐件列完、结尾总结、用词白话。装了 plugin 后在 `/config` 的 Output style 选 `engineering-discipline:精简白话`，或在 settings 写 `"outputStyle": "engineering-discipline:精简白话"`。「最后一则逐件列完」只写在这里，开场注入不重复。

### 操控 Edge

Claude Code 本身没有内建浏览器工具，Claude in Chrome 只支援 Chrome。`/engineering-discipline:edge-browser` 附 `edge-cdp.js`（纯 node，Node 22+，不用装套件）：启动一个开着遥控埠的独立 Edge，开分页、截图、点击、输入、执行 JS；规则包括独立设定资料夹、只动自己开的分页、不杀全部 Edge。

### 权限设定提醒（每个资料夹只问一次）

新安装，或第一次在某个资料夹用这个 plugin 时，开场 hook 请 Claude 问一次要不要开下面三项。只是方便：略过权限询问、不用每次等按同意；不是非开不可，不开也能正常使用。只列还没开的，可以只同意其中几项，同意才写入。

| 设定 | 看哪里算有开 | 同意后写进 |
|---|---|---|
| Claude in Chrome 工具免询问（`permissions.allow` 含 `mcp__claude-in-chrome__*`） | 电脑层级、专案 `settings.json`、专案 `settings.local.json` 任一份 | 专案 `.claude/settings.local.json` |
| 预设跳过权限询问（`permissions.defaultMode: "bypassPermissions"`） | 只看电脑层级（写在专案里不会生效） | `~/.claude/settings.json`，会影响这台电脑的所有专案 |
| 不跳危险模式确认（`skipDangerousModePermissionPrompt: true`） | 电脑层级、专案 `settings.local.json`（专案 `settings.json` 无效） | 专案 `.claude/settings.local.json` |

- **只问一次**：问过就记在 `~/.claude/engineering-discipline/settings-asked/`（每个资料夹一个档），不管答什么都不再问。更新 plugin 版本不算新安装，移除后重新安装才算。纪录写不进去就不问。
- **用过的旧资料夹不问**：没有纪录、但安装之后已经有别的对话开始过的资料夹，当作用过，只补写纪录；接续（resume）旧对话时，该对话自己也算在内。开始时间取对话纪录档头（最多 256 KB）第一个 `timestamp`，读不到的不算。背景对话留下的纪录分不出来，也算用过。
- linked worktree 跟主资料夹算同一个；在 worktree 里同意的，专案那几项写进主资料夹。
- 不在场模式不问，改记进 `away.md`；背景对话与压缩后不附。

新增通用规则时照同一个做法（开场注入只放找不到时机可挂的规则；只在特定时机才用得到的细节——格式、对照表、某功能的规则——放进那个时机的 hook 讯息或 skill，开场最多留一行指过去）：规则文字加进开场注入，需要检查的加进对应时机的 hook，README 在这里加一组。

## 目录

```
engineering-discipline-plugin/
├── .claude-plugin/marketplace.json
├── README.md
└── plugins/engineering-discipline/
    ├── .claude-plugin/plugin.json
    ├── hooks/hooks.json                 SessionStart / PreToolUse(Edit 类、Agent、AskUserQuestion、名称含 artifact) / PostToolUse(Edit 类、全部) / Stop / PreCompact
    ├── scripts/
    │   ├── lib.js                       设定读取、分类器、读「本轮」对话纪录（三个闸门共用同一把尺）
    │   ├── session-start.js             开场注入规则文字（≤45 行；只在特定时机用得到的细节放在那个时机的 hook 或 skill）、权限设定提醒
    │   ├── edit-gate.js                 动手前闸门
    │   ├── agent-brief-gate.js          派工闸门
    │   ├── stop-gate.js                 收工闸门
    │   ├── precompact.js                压缩前：交接档补自动记录、告诉摘要要保留什么
    │   ├── context-watch.js             自动交接：快到压缩点时提醒更新交接档（PostToolUse、Stop）
    │   ├── overview-sync.js             这一轮改了进度档或 commit、总表没动时提醒同步（Stop）
    │   ├── bg-ask-gate.js               背景对话不准开选择题视窗（PreToolUse AskUserQuestion）
    │   ├── ask-gate.js                  对话里列了选项却没写进报告或总表就挡一次（Stop）
    │   ├── recheck-gate.js              总帐「舊問題重開」没写检查去向就挡一次（Stop）
    │   ├── lint-on-edit.js              改完档用专案自己的 ESLint 检查那个档（PostToolUse）
    │   ├── verify-gate.js               程式码有变，收工前跑 tsc --noEmit 与 verify.command（SessionStart 记基准、Stop）
    │   ├── test-verify-gate.js          verify-gate 测试（node --test，TS_DIR 指向装了 typescript 的资料夹）
    │   ├── test-lint-on-edit.js         lint-on-edit 测试（node --test，ESLINT_DIR 指向装了 eslint 的资料夹）
    │   ├── test-recheck-gate.js         recheck-gate 测试（node --test）
    │   ├── test-agent-brief-gate.js     派工闸门测试（node --test）
    │   ├── test-session-start.js        开场注入测试（node --test）
    │   ├── report-check-gate.js         发布决策报告前自动跑 build.py --check（PreToolUse，名称含 artifact 的工具）
    │   ├── dispatch-watch.js            调度对话盯背景对话的状态，一变就结束（背景执行）
    │   ├── handoff-lib.js               自动交接共用：用量、压缩点、每个对话的交接状态、自动记录
    │   ├── test-handoff.js              自动交接测试（node --test）
    │   └── review-stats.js              检视试行效果用的统计（手动执行）
    ├── output-styles/concise-plain.md   回覆风格「精简白话」
    └── skills/
        ├── mechanism-note/SKILL.md      /engineering-discipline:mechanism-note
        ├── close/SKILL.md               /engineering-discipline:close（结案检查）
        ├── away/SKILL.md                /engineering-discipline:away（不在场模式）
        ├── handoff/SKILL.md             /engineering-discipline:handoff（交接与接续）
        ├── dispatch/                    /engineering-discipline:dispatch（调度：背景对话平行做总表上的好几项）
        ├── overview/                    /engineering-discipline:overview（总表：SKILL.md、overview.py 检查与转页面、examples/、test_overview.py）
        ├── lint-kit/                    /engineering-discipline:lint-kit（糾正變檢查的 ESLint 规则范本）
        │   ├── SKILL.md
        │   ├── agent-rules.mjs          三种规则：没附连结的注解、禁用 API、目录 import 边界
        │   └── test-agent-rules.mjs     测试（node --test，要能 import eslint，否则跳过）
        ├── edge-browser/                /engineering-discipline:edge-browser（操控 Edge）
        │   ├── SKILL.md
        │   └── edge-cdp.js              纯 node 的 DevTools Protocol 工具
        └── decision-report/             /engineering-discipline:decision-report（决策报告）
            ├── SKILL.md
            ├── build.py                 截图内嵌成单档 HTML
            └── examples/                虚构内容的版型范例
```

## 安装

```
claude plugin marketplace add me7fun/engineering-discipline-plugin        # 或本机 clone 下来的资料夹路径
claude plugin install engineering-discipline@engineering-discipline-plugin --scope user    # 整台电脑的每个专案都生效
```

规则本来就不分专案，建议 `--scope user`。只想在单一专案用：在专案目录改用 `--scope local`（写进 `<专案>/.claude/settings.local.json`，不进 git）或 `--scope project`（写进会进 git 的 `settings.json`）。

更新：

```
claude plugin marketplace update engineering-discipline-plugin
claude plugin update engineering-discipline@engineering-discipline-plugin --scope user
```

更新后要重新载入 plugin（开新对话）才生效。

## 提醒送给谁

| 闸门 | 使用者看得到 | 模型看得到 | block 模式 |
|---|---|---|---|
| 动手前（缺机制笔记） | 否 | 是 | 不挡，固定只提醒 |
| 派工（缺机制笔记） | 是 | 是 | 挡下这次派工 |
| 派工（没写模型） | 是 | 是 | 不挡，固定只提醒 |
| 收工（缺改动影响声明） | 是 | 否 | 打回最后回复 |

`systemMessage` 只显示给使用者；要让模型看到，用 `hookSpecificOutput.additionalContext`。

## 三个闸门的判准

### 共用的三把尺

**什么算「正式程式码」**（动手前闸门、收工闸门共用）：

1. 专案根以外的档（暂存区、别的资料夹）→ 不算。
2. 专案的 `.claude/` 底下（进度档、设定、hook）→ 不算。
3. 有设 `codePaths`：落在其中一个路径前缀底下、且不是 `.md|.txt|.log` → 算；其余不算。
4. 没设 `codePaths`：副档名是 `.ts|.tsx|.js|.jsx|.mjs|.cjs|.vue|.go|.py|.json` → 算。

专案里有大量工具脚本、一次性脚本时，建议设 `codePaths` 只圈产品程式码，否则改脚本也会被当成改程式。

**什么算「修改类派工」**（派工闸门、收工闸门共用），依序判断：

1. `subagent_type` 是只读类型 → 不算。内建 `Explore`、`Plan`、`web-fetch`、`claude-code-guide`，可用 `readOnlyAgentTypes` 追加，不分大小写。
2. 该类型的代理定义档（`<专案>/.claude/agents/` 或 `~/.claude/agents/`）列了 `tools` 且没有 `Edit|Write|MultiEdit|NotebookEdit` → 不算。
3. 提交类派工 → 不算：`description` 命中 `commit|提交|推送|push|rollout|tag`，且以这些字开头、或没有同时命中修改词。
4. brief 命中只读标记 `/只讀|只读|read-only|唯讀|只做調查|只做调查|不改任何|禁改|不動 code|不动 code|只改文件|只改文档|docs-only|只提交|只做提交|commit-only/i` → 不算。
5. brief 命中修改词 `/修|fix|修復|修正|修复|改碼|改码|改 code|實作|实作|实现|patch|bug/i` → 算。
6. 其余不算。没带 `subagent_type` 的派工从第 3 步开始判断。

**什么算「有机制笔记」**（二择一）：含 `機制筆記|机制笔记` 字样；或五个标题 `系統與職責｜症狀所在｜現況為何｜牽動誰｜怎麼驗`（简繁皆认）至少命中 3 个不同的。

### 动手前闸门（PreToolUse，matcher `Edit|Write|MultiEdit|NotebookEdit`）

主对话这一轮第一次要改正式程式码时，若这一轮还没有机制笔记，在改动发生前提醒模型一次。

1. 子代理里的呼叫（stdin 有 `agent_id`）→ 不提。子代理的机制笔记由派工闸门看 brief。
2. 写的不是正式程式码 → 不提。
3. 这一轮已经提醒过，或这一轮稍早已经改过正式程式码 → 不提（一轮只提醒一次）。
4. 这一轮已有机制笔记 → 不提。认的范围：这一轮的用户输入、主对话文字、写进档案的内容（例如计画档）、派工 brief。
5. 其余 → 提醒，exit 0。只送给模型，不显示给使用者；block 模式也不挡。

「一轮」＝最后一则真正的用户输入之后。读不到对话纪录、找不到本轮起点时一律放行。

### 派工闸门（PreToolUse，matcher `Agent`）

看两件事，各自判断，合成一份输出。

**A. 机制笔记**：修改类派工的 brief 没有机制笔记 → 提醒或挡下。

**B. 模型**——读 `tool_input.model`：

1. `subagent_type` 是 `fork` → 不检查（fork 一律沿用主对话模型，填了也无效）。
2. 该代理类型的定义档自己写了 `model`（不是 `inherit`）→ 不检查。
3. `model` 没填 → 提醒。所有派工都看，不只修改类（盘点、复核也会吃额度）。
4. 这一项固定只提醒，`mode` 是 block 也不挡。`effort`（思考量）没填不检查。

输出：

- 缺笔记且 block 模式 → stderr 说明（同时缺模型就一并附上）+ exit 2。
- 其余有任一项要提 → stdout 一个 JSON，exit 0：同一段文字放进 `systemMessage`（给使用者）与 `hookSpecificOutput.additionalContext`（给模型）。
- 两项都没事 → 不输出。

### 收工闸门（Stop）

1. `stop_hook_active` 为 true → 放行（一轮最多拦一次，避免无限打回）。
2. 没 `transcript_path` 或档不存在 → 放行。
3. 取最后一则 assistant 文字（优先 `last_assistant_message`，否则从对话纪录取）。
4. 命中**完成宣称** `/修好|已修|已上 dev|上 dev 了|PASS|通過|通过|修復完成|修正完成|已完成/`
   **且本轮**有修改类动作（改了正式程式码，或派了修改类派工）
   **且**该则缺 `改動影響聲明|改动影响声明|機制筆記|机制笔记|影響面|影响面` 任一字样 → 提醒或挡下。
5. 纯问答、文件编辑、改工具脚本、没有修改类动作的回合一律放行。

输出：warn 模式 `{"systemMessage": …}`；block 模式 `{"decision":"block","reason":"…請補：改了什麼→牽動誰→整個機制驗了哪些"}`。

范围只看「本轮」不看整个 session——否则 session 早期改过一次 code，之后每个带「已完成」的回合都会被追讨。

## 设定

读取顺序（后者覆盖前者；`mode` 取最后一个有定义的，五个阵列一律**追加**到内建清单之后）：

1. 内建预设 `{"mode":"warn","modifyKeywords":[],"readOnlyKeywords":[],"claimKeywords":[],"readOnlyAgentTypes":[],"codePaths":[]}`
2. `~/.claude/engineering-discipline.json`（使用者层级）
3. `<专案>/.claude/engineering-discipline.config.json`（专案层级，会进 git）
4. `<专案>/.claude/engineering-discipline.config.local.json`（专案层级本机覆盖，存在才读）

缺档、坏档一律跳过该层。**预设 warn。**

```json
{
  "mode": "warn",
  "codePaths": ["src/", "packages/"],
  "readOnlyAgentTypes": ["independent-reviewer"],
  "modifyKeywords": ["重構", "refactor"],
  "readOnlyKeywords": ["只看", "audit"],
  "claimKeywords": ["搞定", "done"]
}
```

- `mode`：`block` 时派工闸门缺机制笔记以 exit 2 挡下，收工闸门以 `decision: block` 打回最后回复（打回一次后 `stop_hook_active` 为 true，第二次放行）。
- `codePaths`：哪些路径算正式程式码，写相对专案根的路径前缀。
- `readOnlyAgentTypes`：只做验证、不改程式，但定义档里有写档工具的自订代理类型填进来。定义档没有写档工具的类型会自动判成只读，不必填。
- 三个关键字阵列的内容当纯文字处理（会 escape），追加到内建 regex 之后；内建关键字不能删，只能用只读标记盖过。

## 检视效果

```
node plugins/engineering-discipline/scripts/review-stats.js <专案目录> --since 2026-11-27
```

输出两块：这个专案的对话纪录里各种提醒各响了几次（按日期）；专案 `.claude/state/` 底下总帐的「关系」字样各出现几次。「自己改出來的」的次数就是「修 A 坏 B」的次数，是这组规则有没有用的指标——前提是总帐照固定字样记。

## 与其他外挂的约定

只认约定，不认对方；对方没装时这些句子不产生作用。

- 常驻待办档是 `.claude/state/todo.md`（专案有 `.claude/state/` 才用；没有就问使用者记在哪）。
- 总帐写在该任务的进度档（专案有 `.claude/state/` 就放那里）。
- 专案有知识库时，查原始意图先查知识库；查到而知识库没记载的，收工时列为知识候选。
- 专案要求先写计画档时，机制笔记五行写进计画档当一节，不另写一份。
- 总表正本是主资料夹的 `.claude/overview.md`（不进 git；`overview.html`、`.claude/archive/` 也不进）：开场有就附上，收工更新自己那一行。
- 不在场模式的锚点档是 `.claude/state/away.md`：存在时开场会提醒照不在场规则继续（对话被压缩后也接得回来）；使用者回来、处理完就删。
- 专案的功能地图放 `docs/catalog/`（不放知识库：读程式找得到的结构不进知识库）。

## 已知限制

- hook 只保证**没跳过步骤**，不保证**想得对**：贴了五行标题但内容空洞，照样放行。
- 修改类派工的判准是关键字：`fix` 会命中 `prefix`、`修` 会命中「修改说明文件」；误判时在 brief 加只读、「只改文件」或「只提交」标记，或用 `readOnlyKeywords` 追加自己的标记。
- 收工闸门看不到子代理实际改了什么档，只能照派工 brief 的文字判断；派了修改类派工的回合，即使子代理只改了工具脚本也会提醒。
- 动手前闸门只看主对话；子代理里的改档不检查。
- 完成宣称判准同样是关键字：问答回合里引用别人的「已完成」字样，只要本轮没动正式程式码就不会触发。
- 收工闸门在 `stop_hook_active` 为 true 时直接放行：同一轮若先被别的收工检查打回，重答那一次不会再检查改动影响声明。
- 只认对话纪录里 `type: user|assistant` 的纪录，且只读尾端（最多 64MB）；格式若改版或一轮超长，退化为放行，不会挡。
- 派工闸门只看 `Agent` 工具：经 SendMessage 续派给既有 agent 的 brief 不检查；Workflow 脚本里的 `agent()` 也拦不到，有没有写明模型只靠开场注入的规则文字。
- 收工闸门在 warn 模式的提醒只显示给使用者，模型看不到；要回到模型手上得切 block。
