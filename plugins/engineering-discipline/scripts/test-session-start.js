/**
 * session-start.js 测试（开场注入的长度、总表附件、权限设定只问一次）
 * 跑法：node --test scripts/test-session-start.js
 */

"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const SCRIPT = path.join(__dirname, "session-start.js");
const EXAMPLE = path.join(__dirname, "..", "skills", "overview", "examples", "overview.md");

const tmpDirs = [];
function tmp(prefix) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(d);
  return d;
}
test.after(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

function run(withOverview) {
  const root = tmp("ss-");
  spawnSync("git", ["init", "-q"], { cwd: root });
  const home = tmp("ss-home-");
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".claude", "settings.json"),
    JSON.stringify({ permissions: { allow: ["mcp__claude-in-chrome__*"], defaultMode: "bypassPermissions" }, skipDangerousModePermissionPrompt: true })
  );
  if (withOverview) {
    fs.mkdirSync(path.join(root, ".claude"), { recursive: true });
    fs.copyFileSync(EXAMPLE, path.join(root, ".claude", "overview.md"));
  }
  const r = spawnSync("node", [SCRIPT], {
    input: JSON.stringify({ source: "startup", session_id: "t" }),
    cwd: root,
    env: Object.assign({}, process.env, { CLAUDE_PROJECT_DIR: root, HOME: home, USERPROFILE: home }),
    encoding: "utf8",
  });
  return JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
}

test("没有总表：规则 ≤45 行，不印总表规则；该在的规则都在", () => {
  const t = run(false);
  assert.ok(t.split("\n").length <= 45, `现在 ${t.split("\n").length} 行`);
  assert.doesNotMatch(t, /總表規則/);
  for (const must of ["先查專案知識庫", ".claude/state/todo.md", "糾正變檢查", "mechanism-note", "decision-report", "hook 會擋下這次派工"]) {
    assert.ok(t.includes(must), "缺：" + must);
  }
  assert.doesNotMatch(t, /思考量高/, "选模型对照表只在派工闸门");
});

test("有总表：附总表规则；完成、放弃的列拿掉并注明；未完成的列与页首照留", () => {
  const t = run(true);
  assert.match(t, /總表規則（這個專案有總表/);
  assert.match(t, /\| P2 \| 加入公會 \| 等你/);
  assert.match(t, /\| P3-3 \| 踢人與權限 \| 排隊/);
  assert.doesNotMatch(t, /\| P1 \| 公會 UI \| 完成/);
  assert.doesNotMatch(t, /\| P3-1 \| 成員資料 API \| 完成/);
  assert.match(t, /已完成或放棄的 2 列沒附/);
  assert.match(t, /下一個插件編號：X5/);
  assert.match(t, /## 等你決定/);
});

// ---------- 权限设定：新安装或新资料夹才问，同一资料夹只问一次 ----------

const HOUR = 3600 * 1000;
const ago = (h) => new Date(Date.now() - h * HOUR).toISOString();
const CHROME = "mcp__claude-in-chrome__*";
const ALL_SET = { permissions: { allow: [CHROME], defaultMode: "bypassPermissions" }, skipDangerousModePermissionPrompt: true };
const ASK = /請在本輪第一則回覆問使用者/;
const ITEM_CHROME = /permissions\.allow/;
const ITEM_MODE = /permissions\.defaultMode/;
const ITEM_SKIP = /skipDangerousModePermissionPrompt/;

function writeFile(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data));
}

/** 暂存 HOME：settings 是电脑层级设定（null＝没有档），plugin 预设 10 小时前以 user scope 安装 */
function newHome(settings, installs) {
  const home = tmp("ss-home-");
  if (settings !== null) writeFile(path.join(home, ".claude", "settings.json"), settings);
  setInstalled(home, installs || [{ scope: "user", installedAt: ago(10), lastUpdated: ago(10) }]);
  return home;
}
function setInstalled(home, installs) {
  writeFile(path.join(home, ".claude", "plugins", "installed_plugins.json"), {
    version: 2,
    plugins: { "engineering-discipline@engineering-discipline-plugin": installs },
  });
}
function newRepo() {
  const root = tmp("ss-");
  const g = (...a) => spawnSync("git", a, { cwd: root, encoding: "utf8" });
  g("init", "-q");
  g("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");
  return root;
}
const projDir = (home, root) => path.join(home, ".claude", "projects", root.replace(/[^a-zA-Z0-9]/g, "-"));
// startedAgo＝对话开始（第一个 timestamp），writtenAgo＝最后写入（mtime），单位小时；content 可直接给档案内容
function addTranscript(home, root, name, startedAgo, writtenAgo = startedAgo, content) {
  const f = path.join(projDir(home, root), name + ".jsonl");
  // 第一行没有 timestamp：真实纪录的开头常是这种行
  writeFile(f, content !== undefined ? content : `{"type":"summary"}\n{"timestamp":"${ago(startedAgo)}"}\n`);
  const t = (Date.now() - writtenAgo * HOUR) / 1000;
  fs.utimesSync(f, t, t);
}
const recordDir = (home) => path.join(home, ".claude", "engineering-discipline", "settings-asked");
function records(home) {
  try {
    return fs.readdirSync(recordDir(home)).map((f) => JSON.parse(fs.readFileSync(path.join(recordDir(home), f), "utf8")));
  } catch (_) {
    return [];
  }
}
function setAskedAt(home, iso) {
  const [f] = fs.readdirSync(recordDir(home));
  const p = path.join(recordDir(home), f);
  writeFile(p, Object.assign(JSON.parse(fs.readFileSync(p, "utf8")), { askedAt: iso }));
}

/** 开一次对话，回整段注入文字；o.source 为 null＝不带 source */
function open(home, root, o) {
  const opt = o || {};
  const sid = opt.sid || "self";
  const input = { session_id: sid, transcript_path: path.join(projDir(home, root), sid + ".jsonl") };
  if (opt.source !== null) input.source = opt.source || "startup";
  const env = Object.assign({}, process.env, { CLAUDE_PROJECT_DIR: root, HOME: home, USERPROFILE: home });
  delete env.CLAUDE_JOB_DIR;
  delete env.CLAUDE_CODE_SESSION_ATTENDED;
  const r = spawnSync("node", [SCRIPT], { input: JSON.stringify(input), cwd: root, env: Object.assign(env, opt.env), encoding: "utf8" });
  const t = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  assert.match(t, /動手前先畫機制/, "规则一定要在");
  return t;
}
/** 只取设定提醒那一段 */
const reminderOf = (t) => t.split("\n\n").find((b) => ITEM_CHROME.test(b) || ITEM_MODE.test(b) || ITEM_SKIP.test(b)) || "";

test("新资料夹＋auto：问，讲理由、电脑层级、所有专案、只问一次；约 10 行内", () => {
  const home = newHome({ permissions: { defaultMode: "auto" } });
  const root = newRepo();
  const r = reminderOf(open(home, root));
  assert.match(r, ASK);
  for (const re of [ITEM_CHROME, ITEM_MODE, ITEM_SKIP]) assert.match(r, re);
  for (const must of ["方便", "不是非開不可", "不開也能正常使用", "電腦層級", "所有專案", "寫在專案裡不會生效", "不再逐次詢問", "只問這一次", "只同意其中幾項", "同意才寫入", "保留", "JSON", "重開對話", ".claude/settings.local.json"]) {
    assert.ok(r.includes(must), "缺：" + must);
  }
  assert.doesNotMatch(r, /缺少以下項目|格式錯/);
  assert.ok(r.split("\n").length <= 10, `现在 ${r.split("\n").length} 行`);
  const [rec] = records(home);
  assert.strictEqual(rec.root, root);
  assert.ok(Math.abs(Date.parse(rec.askedAt) - Date.now()) < 60000);
});

test("defaultMode：没设、default、没有设定档都问；bypassPermissions 不问这项", () => {
  for (const s of [{}, { permissions: { defaultMode: "default" } }, null]) {
    assert.match(reminderOf(open(newHome(s), newRepo())), ITEM_MODE);
  }
  const r = reminderOf(open(newHome({ permissions: { defaultMode: "bypassPermissions" } }), newRepo()));
  assert.doesNotMatch(r, ITEM_MODE);
  assert.doesNotMatch(r, /所有專案/);
  assert.match(r, ITEM_CHROME);
  assert.match(r, ITEM_SKIP);
});

test("三项都设好：不问，但写纪录；之后拿掉设定也不问", () => {
  const home = newHome(ALL_SET);
  const root = newRepo();
  assert.strictEqual(reminderOf(open(home, root)), "");
  assert.strictEqual(records(home).length, 1);
  writeFile(path.join(home, ".claude", "settings.json"), {});
  assert.strictEqual(reminderOf(open(home, root, { sid: "b" })), "");
});

test("同资料夹第二次不问；换另一个新资料夹再问", () => {
  const home = newHome({});
  const root = newRepo();
  assert.match(open(home, root), ASK);
  for (const source of ["startup", "resume", "fork", "clear", null]) assert.strictEqual(reminderOf(open(home, root, { sid: "b", source })), "");
  assert.match(open(home, newRepo()), ASK);
  assert.strictEqual(records(home).length, 2);
});

test("路径转成同一个 slug 的两个资料夹各问各的", () => {
  const home = newHome({});
  const base = tmp("ss-");
  for (const d of ["a-b", "a_b"]) {
    fs.mkdirSync(path.join(base, d));
    assert.match(open(home, path.join(base, d)), ASK, d);
  }
  assert.strictEqual(records(home).length, 2);
});

test("resume、fork、clear、没带 source：第一次也问；compact 与不认得的来源不附也不写纪录", () => {
  for (const source of ["resume", "fork", "clear", null]) assert.match(open(newHome({}), newRepo(), { source }), ASK, String(source));
  for (const source of ["compact", "other"]) {
    const home = newHome({});
    assert.strictEqual(reminderOf(open(home, newRepo(), { source })), "", source);
    assert.strictEqual(records(home).length, 0);
  }
});

test("旧资料夹（有安装后的其他对话纪录）：不问并补写纪录；只有安装前的、或只有自己的：问", () => {
  const home = newHome({});
  const used = newRepo();
  addTranscript(home, used, "old", 5);
  assert.strictEqual(reminderOf(open(home, used)), "");
  assert.strictEqual(records(home)[0].root, used);

  const before = newRepo();
  addTranscript(home, before, "old", 20);
  addTranscript(home, before, "self", 0);
  assert.match(open(home, before), ASK);
});

test("resume：自己那份纪录是旧对话，安装后开始的算用过；安装前开始的、startup 只有自己的照问", () => {
  const openOwn = (source, startedAgo, installs) => {
    const home = newHome({}, installs || [{ scope: "user", installedAt: ago(100) }]);
    if (installs === false) fs.unlinkSync(path.join(home, ".claude", "plugins", "installed_plugins.json"));
    const root = newRepo();
    addTranscript(home, root, "old", startedAgo, 1);
    return reminderOf(open(home, root, { sid: "old", source }));
  };
  assert.strictEqual(openOwn("resume", 50), "", "安装后开始的旧对话");
  assert.match(openOwn("resume", 200), ASK, "安装前开始的对话");
  for (const source of ["startup", "clear", "fork", null]) assert.match(openOwn(source, 50), ASK, String(source));
  assert.strictEqual(openOwn("resume", 2000, false), "", "安装时间不明：自己那份存在就算用过");
});

/** 新资料夹里放一份别的对话纪录后开场，回设定提醒那一段 */
function openWith(startedAgo, writtenAgo, content) {
  const home = newHome({});
  const root = newRepo();
  addTranscript(home, root, "old", startedAgo, writtenAgo, content);
  return reminderOf(open(home, root));
}

test("安装前开始、安装后还在写的对话不算用过：问", () => {
  assert.match(openWith(20, 1), ASK);
});

test("安装后才开始的对话算用过：不问", () => {
  assert.strictEqual(openWith(5, 1), "");
});

test("读不出开始时间的纪录（空档、坏档）不算用过：问", () => {
  assert.match(openWith(0, 1, ""), ASK, "空档");
  assert.match(openWith(0, 1, "{坏\n{}\n"), ASK, "坏档");
});

test("只读档头 256 KB：超大纪录照样判断，切在一行中间的跳过", () => {
  const home = newHome({});
  const long = JSON.stringify({ timestamp: ago(5), text: "x".repeat(300 * 1024) }) + "\n";
  const cut = newRepo();
  addTranscript(home, cut, "old", 0, 1, long);
  assert.match(open(home, cut), ASK, "第一个时间在读取范围内解析不出来");
  const big = newRepo();
  addTranscript(home, big, "old", 0, 1, `{"timestamp":"${ago(5)}"}\n` + long);
  assert.strictEqual(reminderOf(open(home, big)), "");
});

test("安装时间不明：有任何别的对话纪录就算用过；没有就问；有纪录就不问", () => {
  const home = newHome({});
  fs.unlinkSync(path.join(home, ".claude", "plugins", "installed_plugins.json"));
  const used = newRepo();
  addTranscript(home, used, "old", 2000);
  assert.strictEqual(reminderOf(open(home, used)), "");
  const fresh = newRepo();
  assert.match(open(home, fresh), ASK);
  assert.strictEqual(reminderOf(open(home, fresh)), "");
});

test("更新版本（只动 lastUpdated）不问；重新安装（installedAt 晚于 askedAt）再问一次", () => {
  const home = newHome({});
  const root = newRepo();
  open(home, root);
  setAskedAt(home, ago(8));
  setInstalled(home, [{ scope: "user", installedAt: ago(10), lastUpdated: ago(1) }]);
  assert.strictEqual(reminderOf(open(home, root)), "");
  setInstalled(home, [{ scope: "user", installedAt: ago(2), lastUpdated: ago(2) }]);
  assert.match(open(home, root), ASK);
  assert.strictEqual(reminderOf(open(home, root)), "");
});

test("project／local scope 的安装时间只在它的 projectPath 是目前专案时采用，且优先于 user", () => {
  const root = newRepo();
  const other = newRepo();
  const home = newHome({}, [
    { scope: "user", installedAt: ago(10) },
    { scope: "project", projectPath: root, installedAt: ago(2) },
  ]);
  addTranscript(home, root, "old", 5);
  addTranscript(home, other, "old", 5);
  assert.match(open(home, root), ASK, "这个专案 2 小时前才装");
  assert.strictEqual(reminderOf(open(home, other)), "", "别的专案看 user scope 的 10 小时前");
});

test("各项看哪些设定档：defaultMode 只看电脑；Chrome 看三份；skipDangerous 不看专案 settings.json", () => {
  const withProject = (name, settings) => {
    const root = newRepo();
    writeFile(path.join(root, ".claude", name), settings);
    return reminderOf(open(newHome({ permissions: { defaultMode: "auto" } }), root));
  };
  const shared = withProject("settings.json", ALL_SET);
  assert.match(shared, ITEM_MODE);
  assert.doesNotMatch(shared, ITEM_CHROME);
  assert.match(shared, ITEM_SKIP);
  const local = withProject("settings.local.json", ALL_SET);
  assert.match(local, ITEM_MODE);
  assert.doesNotMatch(local, ITEM_CHROME);
  assert.doesNotMatch(local, ITEM_SKIP);
  assert.match(withProject("settings.local.json", "{坏"), ITEM_CHROME, "专案档坏掉当没设");
});

test("worktree 视为主资料夹：主资料夹问过或用过就不问；先在 worktree 问的，主资料夹不再问", () => {
  const addWt = (root) => {
    const wt = path.join(root, ".claude", "worktrees", "w");
    const r = spawnSync("git", ["worktree", "add", "-q", wt, "-b", "w"], { cwd: root, encoding: "utf8" });
    assert.strictEqual(r.status, 0, r.stderr);
    return wt;
  };
  const home = newHome({});
  const asked = newRepo();
  open(home, asked);
  assert.strictEqual(reminderOf(open(home, addWt(asked))), "");

  const used = newRepo();
  addTranscript(home, used, "old", 5);
  assert.strictEqual(reminderOf(open(home, addWt(used))), "");

  const fresh = newRepo();
  const r = reminderOf(open(home, addWt(fresh)));
  assert.match(r, ASK);
  assert.ok(r.includes(path.join(fresh, ".claude", "settings.local.json")), "写进主资料夹，worktree 删掉设定才不会不见");
  assert.strictEqual(reminderOf(open(home, fresh)), "");
});

test("背景对话：不附也不写纪录，之后前景对话仍会问", () => {
  const home = newHome({});
  const root = newRepo();
  const t = open(home, root, { env: { CLAUDE_JOB_DIR: "/x/jobs/1", CLAUDE_CODE_SESSION_ATTENDED: "0" } });
  assert.strictEqual(reminderOf(t), "");
  assert.match(t, /這是背景對話/);
  assert.strictEqual(records(home).length, 0);
  assert.match(open(home, root), ASK);
});

test("不在场：第一次附「不要问，记进 away.md」并写纪录，第二次不附", () => {
  const home = newHome({});
  const root = newRepo();
  writeFile(path.join(root, ".claude", "state", "away.md"), "# away\n");
  const t = open(home, root);
  const r = reminderOf(t);
  assert.match(r, /不在場模式中：不要問，記進 away\.md「等使用者動手的」。/);
  assert.doesNotMatch(r, ASK);
  assert.match(r, /所有專案/);
  assert.match(t, /不在場模式進行中/);
  assert.strictEqual(records(home).length, 1);
  assert.strictEqual(reminderOf(open(home, root)), "");
});

test("纪录写不进去：不问，规则照常", () => {
  const home = newHome({});
  writeFile(recordDir(home), "这里是档案，不是资料夹");
  assert.strictEqual(reminderOf(open(home, newRepo())), "");
});

test("电脑设定档坏掉：注明、不改写坏档；专案层级已设的项不列；只问一次", () => {
  for (const bad of ["{坏", "[]", "null"]) {
    const home = newHome(bad);
    const root = newRepo();
    writeFile(path.join(root, ".claude", "settings.local.json"), { permissions: { allow: [CHROME] } });
    const r = reminderOf(open(home, root));
    assert.match(r, /設定檔讀不到或格式錯/);
    assert.match(r, /不要改寫/);
    assert.match(r, /先告訴使用者/);
    assert.match(r, ITEM_MODE);
    assert.doesNotMatch(r, ITEM_CHROME);
    assert.strictEqual(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8"), bad);
    assert.strictEqual(reminderOf(open(home, root)), "");
  }
});
