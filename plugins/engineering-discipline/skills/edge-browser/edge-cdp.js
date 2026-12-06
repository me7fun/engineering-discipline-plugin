#!/usr/bin/env node
/**
 * edge-cdp.js — 用 Chrome DevTools Protocol 遙控一個獨立的 Edge 實例（純 node，無相依，需 Node 22+）
 *
 * 用法：node edge-cdp.js <指令> [參數...]
 *   status                         遙控埠有沒有開、Edge 版本
 *   start [網址]                   埠沒開才啟動 Edge（獨立資料夾、獨立實例，不碰用戶日常的 Edge）
 *   tabs                           列出分頁：id、網址、標題
 *   open <網址>                    開一個新分頁，印出它的 id
 *   nav <分頁> <網址>              讓「自己開的」分頁換網址
 *   shot <分頁> <輸出.png>         截圖（可視範圍）
 *   eval <分頁> <JS 運算式>        在頁面執行 JS，印出結果（JSON）
 *   click <分頁> <x> <y>           點擊；x、y 介於 0～1 視為比例（0.5 0.5＝正中央），否則是 CSS 像素
 *   type <分頁> <文字>             在目前焦點輸入文字
 *   key <分頁> <鍵名>              按一個鍵：Enter、Tab、Escape、Backspace、ArrowUp/Down/Left/Right
 *   close <分頁>                   關掉分頁（只剩一個分頁時拒絕，避免遙控斷線）
 *
 * <分頁>＝tabs 列出的 id，或網址片段；網址片段命中不只一個分頁時報錯，不會「取第一個」。
 * 環境變數：EDGE_CDP_PORT（預設 9222）、EDGE_CDP_PROFILE（預設 ~/.edge-cdp-profile）。
 */

"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const PORT = Number(process.env.EDGE_CDP_PORT || 9222);
const PROFILE = process.env.EDGE_CDP_PROFILE || path.join(os.homedir(), ".edge-cdp-profile");
const BASE = `http://127.0.0.1:${PORT}`;

function die(msg) {
  console.error(msg);
  process.exit(1);
}

async function http(p, method = "GET") {
  const r = await fetch(BASE + p, { method, signal: AbortSignal.timeout(3000) });
  const t = await r.text();
  try { return JSON.parse(t); } catch (_) { return t; }
}

async function alive() {
  try { return await http("/json/version"); } catch (_) { return null; }
}

async function pages() {
  const all = await http("/json/list");
  return all.filter((t) => t.type === "page");
}

async function resolve(sel) {
  if (!sel) die("缺少 <分頁>：給 tabs 列出的 id，或網址片段");
  const list = await pages();
  const byId = list.find((t) => t.id === sel);
  if (byId) return byId;
  const hits = list.filter((t) => t.url.includes(sel));
  if (hits.length === 1) return hits[0];
  if (hits.length === 0) die(`找不到分頁：${sel}（先跑 tabs 看 id）`);
  die(`「${sel}」命中 ${hits.length} 個分頁，請改用 id：\n` + hits.map((t) => `  ${t.id}  ${t.url}`).join("\n"));
}

/** 對一個分頁開 WebSocket，依序送 CDP 指令 */
async function session(target, fn) {
  if (typeof WebSocket === "undefined") die("這個 node 沒有內建 WebSocket，請升級到 Node 22 以上");
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((ok, bad) => {
    ws.onopen = ok;
    ws.onerror = () => bad(new Error("連不上分頁（可能被別的工具佔用或已關閉）"));
  });
  let seq = 0;
  const waiting = new Map();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && waiting.has(m.id)) {
      const { ok, bad } = waiting.get(m.id);
      waiting.delete(m.id);
      m.error ? bad(new Error(m.error.message)) : ok(m.result);
    }
  };
  const send = (method, params = {}) =>
    new Promise((ok, bad) => {
      const id = ++seq;
      waiting.set(id, { ok, bad });
      ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => waiting.has(id) && (waiting.delete(id), bad(new Error(`${method} 逾時`))), 15000);
    });
  try {
    return await fn(send);
  } finally {
    ws.close();
  }
}

async function viewport(send) {
  const r = await send("Runtime.evaluate", {
    expression: "JSON.stringify({w: innerWidth, h: innerHeight})",
    returnByValue: true,
  });
  return JSON.parse(r.result.value);
}

function edgeCommand(url) {
  const args = [`--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`, "--no-first-run", url || "about:blank"];
  if (process.platform === "darwin") {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE; // 從 Electron 系的編輯器啟動時要拿掉，否則 Edge 起不來
    return { cmd: "open", args: ["-na", "Microsoft Edge", "--args", ...args], env };
  }
  if (process.platform === "win32") {
    const cands = [process.env["ProgramFiles(x86)"], process.env.ProgramFiles, process.env.LOCALAPPDATA]
      .filter(Boolean)
      .map((d) => path.join(d, "Microsoft", "Edge", "Application", "msedge.exe"));
    const exe = cands.find((p) => fs.existsSync(p));
    if (!exe) die("找不到 msedge.exe，查過：\n" + cands.join("\n"));
    return { cmd: exe, args, env: process.env };
  }
  return { cmd: "microsoft-edge", args, env: process.env };
}

const COMMANDS = {
  async status() {
    const v = await alive();
    console.log(v ? `開著：port ${PORT}，${v.Browser}` : `沒開：port ${PORT}`);
  },

  async start(url) {
    const v = await alive();
    if (v) return console.log(`已經開著：port ${PORT}，${v.Browser}（不重複啟動）`);
    fs.mkdirSync(PROFILE, { recursive: true });
    const { cmd, args, env } = edgeCommand(url);
    spawn(cmd, args, { env, detached: true, stdio: "ignore" }).unref();
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 500));
      const ok = await alive();
      if (ok) return console.log(`已啟動：port ${PORT}，${ok.Browser}，資料夾 ${PROFILE}`);
    }
    die("等了 15 秒遙控埠還沒開。常見原因：同一個資料夾已有一個沒開遙控埠的 Edge 在跑——關掉那個實例再試。");
  },

  async tabs() {
    const list = await pages();
    if (!list.length) return console.log("沒有分頁");
    for (const t of list) console.log(`${t.id}  ${t.url}  ${t.title}`);
  },

  async open(url) {
    if (!url) die("缺少網址");
    const t = await http(`/json/new?${encodeURI(url)}`, "PUT");
    console.log(t.id);
  },

  async nav(sel, url) {
    if (!url) die("缺少網址");
    const t = await resolve(sel);
    await session(t, (send) => send("Page.navigate", { url }));
    console.log("ok");
  },

  async shot(sel, out) {
    if (!out) die("缺少輸出檔名");
    const t = await resolve(sel);
    const r = await session(t, (send) => send("Page.captureScreenshot", { format: "png" }));
    fs.writeFileSync(out, Buffer.from(r.data, "base64"));
    console.log(path.resolve(out));
  },

  async eval(sel, ...expr) {
    const t = await resolve(sel);
    const r = await session(t, (send) =>
      send("Runtime.evaluate", { expression: expr.join(" "), returnByValue: true, awaitPromise: true })
    );
    if (r.exceptionDetails) die("JS 錯誤：" + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    console.log(JSON.stringify(r.result.value ?? null));
  },

  async click(sel, xs, ys) {
    const t = await resolve(sel);
    let x = Number(xs), y = Number(ys);
    if (!Number.isFinite(x) || !Number.isFinite(y)) die("x、y 要是數字");
    await session(t, async (send) => {
      if (x <= 1 && y <= 1) {
        const vp = await viewport(send);
        x *= vp.w;
        y *= vp.h;
      }
      for (const type of ["mousePressed", "mouseReleased"])
        await send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
    });
    console.log(`clicked ${Math.round(x)},${Math.round(y)}`);
  },

  async type(sel, ...words) {
    const t = await resolve(sel);
    await session(t, (send) => send("Input.insertText", { text: words.join(" ") }));
    console.log("ok");
  },

  async key(sel, name) {
    const KEYS = {
      Enter: 13, Tab: 9, Escape: 27, Backspace: 8,
      ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
    };
    const code = KEYS[name];
    if (!code) die("支援的鍵：" + Object.keys(KEYS).join("、"));
    const t = await resolve(sel);
    await session(t, async (send) => {
      const base = { key: name, code: name, windowsVirtualKeyCode: code };
      await send("Input.dispatchKeyEvent", { type: "keyDown", ...base, ...(name === "Enter" ? { text: "\r" } : {}) });
      await send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
    });
    console.log("ok");
  },

  async close(sel) {
    const t = await resolve(sel);
    if ((await pages()).length <= 1) die("只剩這一個分頁，關掉會讓遙控斷線；要收工就留著它（或先 open about:blank）");
    await http(`/json/close/${t.id}`);
    console.log("closed");
  },
};

(async () => {
  const [cmd, ...args] = process.argv.slice(2);
  const fn = COMMANDS[cmd];
  if (!fn) die("指令：" + Object.keys(COMMANDS).join("、") + "（說明見檔頭）");
  if (cmd !== "status" && cmd !== "start" && !(await alive()))
    die(`遙控埠 ${PORT} 沒開：先跑 start`);
  await fn(...args);
})().catch((e) => die(e.message));
