/**
 * report-check-gate.js — PreToolUse（matcher 含 artifact 的工具）：决策报告发布前，照模板检查一次，没过就挡下
 *
 * 决策报告（decision-report skill）规定发布前要跑 `build.py --check` 印出「检查通过」，但只是规则，常常漏跑。
 * 这里在发布那一刻自动跑：
 *   1. 只看发布：工具名称含 artifact（不分大小写），而且是发布类——名称含 publish（claude-artifacts 的 publish_*），
 *      或名称本身只是 Artifact 之类、参数里的动作栏（action／operation／command／mode）没写成读、列、db、留言、edit 等。
 *      读、列、db、留言、只改几个字的 edit_version、copy、delete…一律放行。
 *   2. 从工具参数里找要发布的 HTML：参数里任何一段字串本身是 HTML（含 <html 或 <!DOCTYPE html），
 *      或是 path／file／file_path／filePath 栏位里存在的 .html／.htm 档案（相对路径从对话目录算；
 *      publish_files 的 as 是 artifact 里的路径，不是本机档，不看）。Claude Code 的 Artifact 工具：file_path 有给 root 时
 *      相对 root 算；发布时带 edits（old_str→new_str）的，先在记忆体里套上再查（每条要刚好出现一次，套不上就放行）。
 *   3. 只检查决策报告：内容有 data-dr= 标记（报告模板的 <style>／<script> 都带；总表页面和其他页面没有）。
 *   4. 用 python 跑 `build.py --check`（先试 python3，再 python，Windows 是 python、py -3、python3）。印出「N 個警告」才挡下
 *      （permissionDecision: deny），把检查印出的问题原样给 Claude，请它修好再发。
 * 放行：不是报告、找不到能用的 python（Python 2、太旧跑不动 build.py 的都算）、检查自己当掉或逾时、设定 reportCheck: false、
 * 任何例外（不输出、exit 0）。整个 hook 最多花 25 秒（hooks.json 给 30 秒），暂存档在 finally 里删。
 * 限制：只改几个字的 edit_version 拿不到整页内容，查不到（报告 skill 规定每次更新前先在本机档案跑检查）。
 */

"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const lib = require("./lib");

const BUILD = path.join(__dirname, "..", "skills", "decision-report", "build.py");
const HTML_RE = /<!doctype\s+html|<html[\s>]/i;
const REPORT_RE = /\bdata-dr\s*=/;
const MAX_FILE = 16 << 20;

const PATH_KEYS = /^(path|file|file_path|filePath|filepath)$/;
const READ_ONLY_TOOL = /read|list|get|db_|query|comment|declare|describe|guide|delete|watch|pin|move|copy|asset|type|folder|edit_version|emulator|check|profile|usage|whoami|rules/i;
const READ_ONLY_ACTION = /^(read|list|get|db|query|comment|declare|describe|guide|delete|watch|unwatch|pin|unpin|move|copy|edit|search|types?|status|info)/i;

/** 参数里所有字串，连同它所在的栏位名（递回；最多 2000 个，避免怪参数拖慢） */
function strings(v, out, depth, key) {
  out = out || [];
  depth = depth || 0;
  if (out.length >= 2000 || depth > 8 || v == null) return out;
  if (typeof v === "string") out.push({ key: key || "", value: v });
  else if (Array.isArray(v)) for (const x of v) strings(x, out, depth + 1, key);
  else if (typeof v === "object") for (const k of Object.keys(v)) strings(v[k], out, depth + 1, k);
  return out;
}

/** 这次呼叫是不是发布 */
function isPublish(name, input) {
  name = String(name || "");
  if (!/artifact/i.test(name)) return false;
  if (/publish/i.test(name)) return true;
  if (READ_ONLY_TOOL.test(name.replace(/artifacts?/gi, ""))) return false;
  const i = input && typeof input === "object" ? input : {};
  for (const k of ["action", "operation", "command", "mode", "op"]) {
    if (typeof i[k] === "string" && READ_ONLY_ACTION.test(i[k].trim())) return false;
  }
  return true;
}

/** 要发布的决策报告：[{ label, file?, content? }] */
const EDIT_KEYS = /^(old|new)_?(str|string|text)$/i;

/** Artifact 发布时带的 edits（old_str→new_str）：每条都要刚好出现一次才套；套不上回 null（放行，不猜） */
function applyEdits(text, edits) {
  for (const e of edits) {
    if (!e || typeof e !== "object") return null;
    const from = [e.old_str, e.old_string, e.old_text].find((x) => typeof x === "string");
    const to = [e.new_str, e.new_string, e.new_text].find((x) => typeof x === "string");
    if (!from || to === undefined) return null;
    const at = text.indexOf(from);
    if (at < 0 || text.indexOf(from, at + 1) >= 0) return null;
    text = text.slice(0, at) + to + text.slice(at + from.length);
  }
  return text;
}

function reports(input, cwd) {
  const found = [];
  const seen = new Set();
  const i = input && typeof input === "object" ? input : {};
  // Artifact 工具：file_path 相对对话目录，或相对 root
  const base = typeof i.root === "string" && i.root.trim() ? path.resolve(cwd || process.cwd(), i.root.trim()) : cwd || process.cwd();
  const edits = Array.isArray(i.edits) && i.edits.length ? i.edits : null;
  for (const { key, value: s } of strings(input)) {
    if (EDIT_KEYS.test(key)) continue; // edits 里的片段不是要发布的整页
    if (HTML_RE.test(s)) {
      if (REPORT_RE.test(s) && !seen.has(s)) {
        seen.add(s);
        found.push({ label: "這次要發佈的內容", content: s });
      }
      continue;
    }
    if (!PATH_KEYS.test(key) || s.length > 1024 || /[\r\n]/.test(s) || !/\.html?$/i.test(s.trim())) continue;
    let file = s.trim();
    if (file.startsWith("file://")) file = file.slice(7);
    file = path.resolve(base, file);
    if (seen.has(file)) continue;
    try {
      const st = fs.statSync(file);
      if (!st.isFile() || st.size > MAX_FILE) continue;
      let text = fs.readFileSync(file, "utf8");
      seen.add(file);
      if (edits && key === "file_path") {
        // 发布前先套 edits：检查的是套完的内容；套不上就不查
        text = applyEdits(text, edits);
        if (text != null && REPORT_RE.test(text)) found.push({ label: file + "（套用這次的 edits 後）", content: text, edits: true, src: file });
        continue;
      }
      if (REPORT_RE.test(text)) found.push({ label: file, file });
    } catch (_) {}
  }
  return found;
}

/** 带 edits 被挡：说清楚是 edits 的问题，还是本机档本身也没过 */
function editsNote(own) {
  const head = "（被擋的發佈沒有動到本機檔案。）";
  if (!own)
    return head + "沒能另外檢查本機檔案本身，分不出哪些是 edits 造成的：先把這次 edits 要改的內容用 Edit 改進本機檔、跑 --check 通過，再不帶 edits 發佈。";
  if (own.ok)
    return head + "本機檔案本身通過檢查，上面的問題都是這次 edits 造成的：改 edits 再發；或把 edits 改進本機檔、跑 --check 通過後，不帶 edits 發佈。";
  // 不逐條分哪條是 edits 造成的（警告文字含序号、标题，edits 一动就对不上，容易说错）：只说本机档本身也没过
  return (
    head +
    "本機檔案本身就沒照模板（可能是規則更新後的舊報告），上面列的是套用 edits 後的全部問題。" +
    "做法：把這次 edits 要改的內容連同上面的問題，一起用 Edit 改進本機檔，跑 --check 通過，再不帶 edits 發佈（不要直接拿掉 edits 重發，那樣這次要改的會不見）。"
  );
}

const PYTHONS = process.platform === "win32" ? [["python"], ["py", "-3"], ["python3"]] : [["python3"], ["python"]];

const WARN_RE = /^檢查 .*：\d+ 個警告/m;

/** 跑 build.py --check；回 { ok, out } 或 null（没有能用的 python、检查当掉、逾时：放行） */
function runCheck(file, cwd, deadline) {
  deadline = deadline || Date.now() + 20000;
  for (const [bin, ...pre] of PYTHONS) {
    const left = deadline - Date.now();
    if (left < 1000) return null;
    const r = spawnSync(bin, [...pre, BUILD, "--check", file], {
      cwd: cwd || process.cwd(),
      encoding: "utf8",
      timeout: left,
      windowsHide: true,
      env: Object.assign({}, process.env, { PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" }),
    });
    if (r.error) {
      if (r.error.code === "ENOENT") continue; // 没有这个 python，试下一个
      return null; // 逾时等
    }
    if (r.status === 0) return { ok: true, out: r.stdout || "" };
    if (r.status === 1 && WARN_RE.test(r.stdout || "")) return { ok: false, out: (r.stdout || "").trim() };
    if (r.status === 1 && /Traceback \(most recent call last\)/.test(r.stderr || "")) return null; // 检查自己当掉，不怪报告
    // 其他（Python 2／太旧的 SyntaxError、9009 Windows 商店的假 python、2 用法…）：这个 python 不能用，试下一个
  }
  return null;
}

function decide(data, env) {
  if (!data || !isPublish(data.tool_name, data.tool_input)) return null;
  const deadline = Date.now() + 25000;
  const cwd = (data.cwd && fs.existsSync(data.cwd) && data.cwd) || (env && env.CLAUDE_PROJECT_DIR) || process.cwd();
  const list = reports(data.tool_input, cwd);
  if (!list.length) return null;
  try {
    if (lib.loadConfig(lib.projectRoot()).reportCheck === false) return null;
  } catch (_) {}
  const problems = [];
  let withEdits = false;
  let plain = false;
  for (const rep of list) {
    let file = rep.file;
    let dir = "";
    let res = null;
    try {
      if (!file) {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "ed-report-"));
        file = path.join(dir, "report.html");
        fs.writeFileSync(file, rep.content);
      }
      res = runCheck(file, cwd, deadline);
    } catch (_) {
      res = null;
    } finally {
      if (dir) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch (_) {}
      }
    }
    if (res && !res.ok) {
      const out = dir ? res.out.split(file).join(rep.label) : res.out; // 暂存档已删，路径换回看得懂的名字
      problems.push(`${rep.label}：\n${out.replace(/^/gm, "  ").slice(0, 3000)}`);
      if (rep.edits) {
        withEdits = true;
        problems.push("  " + editsNote(runCheck(rep.src, cwd, deadline)));
      } else plain = true;
    }
  }
  if (!problems.length) return null;
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason:
        `${lib.TAG} 決策報告沒照模板，先不發佈。build.py --check 的結果：\n` +
        problems.join("\n") +
        (plain
          ? "\n" + (withEdits ? "沒帶 edits 的：" : "") + "照 decision-report skill 修好（版面照 examples/progress-decisions.html），本機跑 `python <decision-report 目錄>/build.py --check <報告檔>` 印出「檢查通過」，再發佈一次。"
          : "") +
        (withEdits ? "\n帶 edits 的：照它底下「（被擋的發佈沒有動到本機檔案。）」那段的做法；本機檔通過檢查不代表帶同樣的 edits 會過。" : ""),
    },
  };
}

async function main() {
  const data = await lib.readStdinJson();
  let out = null;
  try {
    out = decide(data, process.env);
  } catch (_) {
    out = null;
  }
  if (out) await lib.emit(JSON.stringify(out));
}

if (require.main === module) {
  main().then(
    () => process.exit(0),
    () => process.exit(0)
  );
}

module.exports = { decide, reports, strings, runCheck, isPublish, applyEdits, editsNote };
