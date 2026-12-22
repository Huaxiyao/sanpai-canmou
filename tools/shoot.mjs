// tools/shoot.mjs
// 自动验收：起一个无头浏览器，按几种屏幕尺寸打开 index.html，点一遍主要操作，截图并检查报错。
//
// 用法（在项目根目录执行）：node tools/shoot.mjs
// 截图和报告输出到 .tmp/shots/。需要本机装有 Chrome 或 Edge（或用环境变量 CHROME_PATH 指定），不需要联网。
// 启动参数和双击打开 index.html 时一致，没有放宽任何本地文件限制，这里过了真机也能过。

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, ".tmp", "shots");
const PORT = 9377;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findBrowser() {
  const candidates = [
    process.env.CHROME_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    path.join(process.env.LOCALAPPDATA ?? "", "Google\\Chrome\\Application\\chrome.exe"),
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  ].filter(Boolean);
  const hit = candidates.find((p) => fs.existsSync(p));
  if (!hit) throw new Error("没找到 Chrome 或 Edge，可以用环境变量 CHROME_PATH 指定浏览器路径");
  return hit;
}

fs.mkdirSync(OUT, { recursive: true });
const url = "file:///" + encodeURI(path.join(ROOT, "index.html").replace(/\\/g, "/"));

const browser = spawn(
  findBrowser(),
  [
    "--headless=new",
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${path.join(ROOT, ".tmp", "chrome-profile")}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--hide-scrollbars",
    "about:blank",
  ],
  { stdio: "ignore" }
);

let ws;
async function connect() {
  for (let i = 0; i < 60; i++) {
    try {
      const info = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
      ws = new WebSocket(info.webSocketDebuggerUrl);
      await new Promise((ok, no) => {
        ws.onopen = ok;
        ws.onerror = no;
      });
      return;
    } catch {
      await sleep(250);
    }
  }
  throw new Error("浏览器调试口没起来");
}

let seq = 0;
const pending = new Map();
const listeners = new Set();
function send(method, params = {}, sessionId) {
  return new Promise((ok, no) => {
    const id = ++seq;
    pending.set(id, { ok, no });
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });
}

// 一块"屏幕"：一种尺寸下的操作、截图和体检
async function openScreen() {
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  const problems = [];
  listeners.add((m) => {
    if (m.sessionId !== sessionId) return;
    const d = m.params;
    if (m.method === "Runtime.exceptionThrown") {
      problems.push("脚本异常：" + (d.exceptionDetails.exception?.description ?? d.exceptionDetails.text));
    } else if (m.method === "Runtime.consoleAPICalled" && ["error", "warning"].includes(d.type)) {
      problems.push(`控制台 ${d.type}：` + d.args.map((a) => a.value ?? a.description ?? "").join(" "));
    } else if (m.method === "Log.entryAdded" && d.entry.level === "error") {
      problems.push("日志：" + d.entry.text + (d.entry.url ? " " + d.entry.url : ""));
    } else if (m.method === "Network.loadingFailed") {
      problems.push("资源加载失败：" + d.errorText);
    }
  });
  for (const d of ["Page", "Runtime", "Log", "Network"]) await send(`${d}.enable`, {}, sessionId);

  const cmd = (method, params) => send(method, params, sessionId);
  const evaluate = async (expression) => {
    const r = await cmd("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error("页面内执行出错：" + (r.exceptionDetails.exception?.description ?? r.exceptionDetails.text));
    return r.result.value;
  };
  const waitImages = async () => {
    for (let i = 0; i < 40; i++) {
      if (await evaluate("[...document.images].every((i) => i.complete)")) return;
      await sleep(100);
    }
  };
  const shot = async (name, fullPage = false) => {
    await sleep(550); // 等卡片入场动画走完再拍
    await waitImages();
    const params = { format: "png", captureBeyondViewport: fullPage };
    if (fullPage) {
      const m = await evaluate("({ w: document.documentElement.scrollWidth, h: document.documentElement.scrollHeight })");
      params.clip = { x: 0, y: 0, width: m.w, height: m.h, scale: 1 };
    }
    const { data } = await cmd("Page.captureScreenshot", params);
    fs.writeFileSync(path.join(OUT, name + ".png"), Buffer.from(data, "base64"));
  };
  const center = (selector, nth = 0) =>
    evaluate(`(() => { const el = document.querySelectorAll(${JSON.stringify(selector)})[${nth}]; if (!el) return null;
      el.scrollIntoView({ block: "center", inline: "center" });
      const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  const click = async (selector, nth = 0) => {
    const p = await center(selector, nth);
    if (!p) throw new Error(`点不到 ${selector} 第 ${nth + 1} 个`);
    for (const type of ["mousePressed", "mouseReleased"]) {
      await cmd("Input.dispatchMouseEvent", { type, x: p.x, y: p.y, button: "left", clickCount: 1 });
    }
    await sleep(150);
  };
  const key = async (k, keyCode) => {
    // 回车要带上 text，浏览器才会当成"按了字符键"去激活按钮；真键盘天然带这个
    const text = k === "Enter" ? "\r" : "";
    for (const type of ["keyDown", "keyUp"]) {
      await cmd("Input.dispatchKeyEvent", { type, key: k, code: k, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, text, unmodifiedText: text });
    }
    await sleep(150);
  };
  const health = () =>
    evaluate(`(() => {
      const imgs = [...document.images];
      const q = (s) => document.querySelector(s);
      return {
        broken: imgs.filter((i) => !i.complete || i.naturalWidth === 0).map((i) => i.getAttribute('src')),
        imageCount: imgs.length,
        hScroll: document.documentElement.scrollWidth > window.innerWidth,
        scrollW: document.documentElement.scrollWidth,
        view: document.body.dataset.view,
        selected: q('.map[aria-pressed="true"] .nm')?.textContent ?? null,
        heading: q('.head h2')?.textContent ?? null,
        accent: q('.result').style.getPropertyValue('--accent').trim(),
        bans: [...document.querySelectorAll('.ban .nm')].map((e) => e.textContent),
        picks: [...document.querySelectorAll('.pick .nm')].map((e) => e.textContent),
        classes: document.querySelectorAll('.pick .cls').length,
        comps: document.querySelectorAll('.comp').length,
        builds: document.querySelector('.builds')?.textContent ?? null,
        proBans: document.querySelector('.pro-bans')?.textContent ?? null,
        mapButtons: document.querySelectorAll('.map').length,
        chipOn: [...document.querySelectorAll('.chip')].findIndex((c) => c.getAttribute('aria-pressed') === 'true'),
        focused: document.activeElement ? document.activeElement.className.split(' ')[0] : null,
        fatal: q('#fatal').hidden ? null : q('#fatal').textContent,
      };
    })()`);

  return {
    cmd, shot, click, key, health, evaluate, problems,
    async setSize({ width, height, mobile = false }) {
      await cmd("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile });
      await cmd("Emulation.setTouchEmulationEnabled", { enabled: mobile });
      await cmd("Page.navigate", { url });
      await sleep(600);
      await waitImages();
    },
    async close() {
      await send("Target.closeTarget", { targetId });
    },
  };
}

// ---------- 验收用例 ----------
const checks = [];
const check = (name, ok, detail = "") => {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "通过" : "失败"}  ${name}${detail ? "  " + detail : ""}`);
};

async function main() {
  await connect();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const { ok, no } = pending.get(m.id);
      pending.delete(m.id);
      m.error ? no(new Error(m.error.message)) : ok(m.result);
    } else listeners.forEach((l) => l(m));
  };
  const s = await openScreen();

  // ===== 大屏：1280×800 桌面、1024×768 平板横屏 =====
  for (const [w, h] of [
    [1280, 800],
    [1024, 768],
  ]) {
    const t = `${w}×${h}`;
    await s.setSize({ width: w, height: h });
    let info = await s.health();
    check(`${t} 打开后数据正常`, !info.fatal, info.fatal ?? "");
    check(`${t} 图片全部加载`, info.broken.length === 0, `${info.imageCount} 张，破图 ${info.broken.length}` + (info.broken.length ? "：" + info.broken.join(" ") : ""));
    check(`${t} 24 张图、7 个筛选、默认选中第一张`, info.mapButtons === 24 && info.chipOn === 0 && info.heading !== null, `图 ${info.mapButtons}，选中「${info.heading}」`);
    check(`${t} 结果是 3 个 Ban + 8 个拿`, info.bans.length === 3 && info.picks.length === 8, `Ban ${info.bans.join(" ")}；拿 ${info.picks.join(" ")}`);
    check(`${t} 每个推荐卡都有职业`, info.classes === 8, `职业标签 ${info.classes} / 8`);
    const expected = await s.evaluate("window.BP_COMPS?.maps[String(window.BP_DATA.maps[0].id)]?.comps.length ?? null");
    check(`${t} 开黑整套拿条数正确`, expected === null || info.comps === expected, `页面 ${info.comps}，数据 ${expected}`);
    check(`${t} 职业 Ban 和常见搭配有显示`, !!info.proBans && !!info.builds, info.proBans ?? "没有职业 Ban");
    check(`${t} 不横向滚动`, !info.hScroll);
    const both = await s.evaluate(`(() => { const m = document.querySelector('.maps').getBoundingClientRect(), r = document.querySelector('.result').getBoundingClientRect();
      return { mapsW: m.width, resultW: r.width, side: r.left >= m.right - 1 }; })()`);
    check(`${t} 地图和结果左右并排、不用滚动就能看`, both.side && both.mapsW > 300 && both.resultW >= 390, `地图栏 ${both.mapsW.toFixed(0)}px，结果栏 ${both.resultW.toFixed(0)}px`);
    const fold = await s.evaluate(`(() => {
      const last = (s) => [...document.querySelectorAll(s)].pop().getBoundingClientRect();
      const firstComp = document.querySelector('.comp')?.getBoundingClientRect();
      return { lastMapBottom: last('.map').bottom, firstCompBottom: firstComp ? firstComp.bottom : null,
        rows: new Set([...document.querySelectorAll('.group')].map((g) => Math.round(g.getBoundingClientRect().top))).size }; })()`);
    if (w >= 1280) check(`${t} 24 张地图一屏看完`, fold.lastMapBottom <= h, `最后一张图底部 ${fold.lastMapBottom.toFixed(0)} / ${h}，共 ${fold.rows} 行`);
    check(`${t} 首屏能看到 Ban 和开黑整套拿`, fold.firstCompBottom !== null && fold.firstCompBottom <= h, `第一套阵容底部 ${fold.firstCompBottom?.toFixed(0) ?? "无"} / ${h}`);
    const panel = await s.evaluate(`(() => { const r = document.querySelector('.result'); return { sh: r.scrollHeight, ch: r.clientHeight, oy: getComputedStyle(r).overflowY }; })()`);
    check(`${t} 结果面板变高时能在内部滚动`, panel.sh > panel.ch && panel.oy === "auto", `内容 ${panel.sh} / 可视 ${panel.ch}`);
    await s.evaluate("document.querySelector('.result').scrollTop = document.querySelector('.result').scrollHeight");
    await sleep(200);
    const bottom = await s.evaluate(`(() => { const r = document.querySelector('.result').getBoundingClientRect(); const p = [...document.querySelectorAll('.pick')].pop().getBoundingClientRect(); return { panelBottom: r.bottom, pickBottom: p.bottom }; })()`);
    check(`${t} 面板滚到底能看到全部 8 个推荐`, bottom.pickBottom <= bottom.panelBottom + 1, `最后一张卡 ${bottom.pickBottom.toFixed(0)} / 面板底 ${bottom.panelBottom.toFixed(0)}`);
    await s.shot(`desktop-${w}-result-bottom`);
    await s.evaluate("document.querySelector('.result').scrollTop = 0");
    await sleep(200);
    await s.shot(`desktop-${w}-default`);

    await s.click(".chip[data-mode='brawl_ball']");
    info = await s.health();
    check(`${t} 筛选「乱斗足球」：只剩 4 张足球图，结果跟着切`, info.mapButtons === 4 && info.chipOn === 4 && info.heading === "中心舞台" && info.accent.toLowerCase() === "#1d4ed8", `图 ${info.mapButtons}，「${info.heading}」，主色 ${info.accent}`);
    const emptyComp = await s.evaluate("document.querySelector('.sec-comps .empty')?.textContent ?? ''");
    const hasComp = await s.evaluate("!!window.BP_COMPS?.maps['15000132']");
    check(`${t} 职业比赛没打过的图有明确空状态`, !hasComp || /没打过/.test(emptyComp), hasComp ? "这张图有职业数据" : emptyComp.slice(0, 24));
    const big = await s.evaluate("document.querySelector('.map .pic').getBoundingClientRect().width");
    check(`${t} 筛选后剩下的 4 张图放大`, big >= (w >= 1280 ? 150 : 120), `缩略图宽 ${big.toFixed(0)}px`);
    await s.shot(`desktop-${w}-filter-ball`);
    await s.click(".map", 2);
    info = await s.health();
    check(`${t} 点第 3 张足球图，结果跟着换`, info.selected === "绿荫球场" && info.heading === "绿荫球场" && info.picks.length === 8, `Ban ${info.bans.join(" ")}；拿 ${info.picks.join(" ")}`);
    await s.shot(`desktop-${w}-map3`);

    // 键盘：从最后一个筛选按钮 Tab 两次应走到第 2 张地图，回车选中后焦点留在原地
    await s.click(".chip[data-mode='all']");
    await s.evaluate(`document.querySelectorAll('.chip')[6].focus()`);
    await s.key("Tab", 9);
    await s.key("Tab", 9);
    const focused = await s.evaluate("({ cls: document.activeElement.className, name: document.activeElement.querySelector?.('.nm')?.textContent ?? null })");
    check(`${t} 键盘 Tab 能走到地图按钮`, focused.cls.includes("map") && focused.name === "宝石要塞", `焦点在「${focused.name}」`);
    await s.key("Enter", 13);
    info = await s.health();
    check(`${t} 回车能选中，焦点不丢`, info.selected === "宝石要塞" && info.heading === "宝石要塞" && info.focused === "map", `选中「${info.selected}」`);
    const outline = await s.evaluate("getComputedStyle(document.activeElement).outlineStyle + ' ' + getComputedStyle(document.activeElement).outlineWidth");
    check(`${t} 键盘焦点看得见`, outline.startsWith("solid") || outline.startsWith("auto"), `outline ${outline}`);
    await s.shot(`desktop-${w}-keyboard`);
    if (w === 1280) await s.shot(`desktop-${w}-full`, true);
  }

  // ===== 手机竖屏 390×844 =====
  await s.setSize({ width: 390, height: 844, mobile: true });
  let info = await s.health();
  check("手机 打开后数据正常", !info.fatal, info.fatal ?? "");
  check("手机 图片全部加载", info.broken.length === 0, `${info.imageCount} 张，破图 ${info.broken.length}`);
  check("手机 默认停在地图列表", info.view === "maps" && info.mapButtons === 24, `视图 ${info.view}，图 ${info.mapButtons}`);
  check("手机 地图列表不横向滚动", !info.hScroll, `页宽 ${info.scrollW} / 390`);
  const mapBox = await s.evaluate("(() => { const r = document.querySelector('.map .pic').getBoundingClientRect(); return r.width; })()");
  check("手机 地图缩略图够大能认", mapBox >= 72, `缩略图宽 ${mapBox.toFixed(0)}px`);
  await s.shot("phone-maps-top");
  await s.shot("phone-maps-full", true);

  await s.click(".map", 5); // 金库攻防第 2 张：烫手山芋
  info = await s.health();
  const box = await s.evaluate(`(() => { const r = document.querySelector('.result').getBoundingClientRect();
    return { top: r.top, pickW: Math.min(...[...document.querySelectorAll('.pick')].map((e) => e.getBoundingClientRect().width)), banW: Math.min(...[...document.querySelectorAll('.ban')].map((e) => e.getBoundingClientRect().width)),
      headerShown: getComputedStyle(document.querySelector('.top')).display !== 'none', scrollY: window.scrollY }; })()`);
  check("手机 点地图进入结果页", info.view === "result" && info.heading === "烫手山芋" && info.bans.length === 3 && info.picks.length === 8, `「${info.heading}」，Ban ${info.bans.join(" ")}；拿 ${info.picks.join(" ")}`);
  check("手机 结果页从顶部开始、不横向滚动", box.top <= 20 && box.scrollY === 0 && !info.hScroll, `面板顶 ${box.top.toFixed(0)}px，页宽 ${info.scrollW}`);
  check("手机 结果页不留标题和筛选条", !box.headerShown);
  check("手机 卡片够大能点能看", box.pickW >= 70 && box.banW >= 90, `拿卡片最小宽 ${box.pickW.toFixed(0)}px，Ban 卡最小宽 ${box.banW.toFixed(0)}px`);
  const phoneFold = await s.evaluate("(() => { const e = document.querySelector('.comp'); return e ? e.getBoundingClientRect().bottom : null; })()");
  check("手机 首屏能看到 Ban 和第一套开黑阵容", phoneFold !== null && phoneFold <= 844, `第一套阵容底部 ${phoneFold?.toFixed(0) ?? "无"} / 844`);
  await s.shot("phone-result");
  await s.shot("phone-result-full", true);
  await s.click("#back");
  info = await s.health();
  check("手机 点「换一张地图」回到列表", info.view === "maps" && info.mapButtons === 24 && info.focused === "map", `视图 ${info.view}，焦点在 ${info.focused}`);
  await s.click(".chip[data-mode='bounty']");
  info = await s.health();
  check("手机 筛选「赏金猎人」只剩 4 张", info.mapButtons === 4 && info.heading === "酷热地带", `图 ${info.mapButtons}，「${info.heading}」`);
  await s.shot("phone-filter-bounty");

  // ===== 小屏手机 360×640 =====
  await s.setSize({ width: 360, height: 640, mobile: true });
  await s.click(".map", 10); // 赏金第 3 张：夹心蛋糕
  info = await s.health();
  check("小手机 360×640 结果页正常、不横向滚动", info.heading === "夹心蛋糕" && !info.hScroll, `「${info.heading}」，页宽 ${info.scrollW}`);
  await s.shot("phone-small-result");

  // ===== 最窄的旧手机 320×568 =====
  await s.setSize({ width: 320, height: 568, mobile: true });
  await s.click(".map", 0);
  info = await s.health();
  const tiny = await s.evaluate("({ mapW: document.querySelector('.map').getBoundingClientRect().width, pickW: document.querySelector('.pick').getBoundingClientRect().width })");
  check("旧手机 320×568 不横向滚动、还能用", !info.hScroll && info.heading === "嗖嗖作响" && tiny.pickW >= 56, `页宽 ${info.scrollW}，拿卡片宽 ${tiny.pickW.toFixed(0)}px`);
  await s.shot("phone-tiny-result");
  await s.click("#back");
  await s.shot("phone-tiny-maps");

  // ===== 系统开了"减少动效"时不播入场动画 =====
  await s.cmd("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  await s.click(".map", 3);
  const anim = await s.evaluate("getComputedStyle(document.querySelector('.pick')).animationName");
  check("系统要求减少动效时，卡片不播入场动画", anim === "none", `animation-name ${anim}`);
  await s.cmd("Emulation.setEmulatedMedia", { features: [] });
  const anim2 = await s.evaluate("getComputedStyle(document.querySelector('.pick')).animationName");
  check("正常设置下有轻微入场动画", anim2 === "pop", `animation-name ${anim2}`);

  check("全程控制台 0 报错、0 资源加载失败", s.problems.length === 0, s.problems.slice(0, 5).join(" | "));
  await s.close();

  // ===== 容错：数据改坏了、图片丢了、没有地图，页面要能说清楚，不能白屏 =====
  // 在 .tmp/bad 里放一份副本（图片第一次跑时拷过去），各种坏数据都从那里打开
  const bad = path.join(ROOT, ".tmp", "bad");
  fs.mkdirSync(bad, { recursive: true });
  fs.cpSync(path.join(ROOT, "assets"), path.join(bad, "assets"), { recursive: true, force: false, errorOnExist: false });
  fs.copyFileSync(path.join(ROOT, "index.html"), path.join(bad, "index.html"));
  for (const f of ["classes.js", "comps.js"]) {
    if (fs.existsSync(path.join(ROOT, f))) fs.copyFileSync(path.join(ROOT, f), path.join(bad, f));
  }
  const goodData = fs.readFileSync(path.join(ROOT, "data.js"), "utf8");
  const goodBrawlers = fs.readFileSync(path.join(ROOT, "brawlers.js"), "utf8");
  const badUrl = "file:///" + encodeURI(path.join(bad, "index.html").replace(/\\/g, "/"));
  const b = await openScreen();
  await b.setSize({ width: 390, height: 844, mobile: true });
  const loadBad = async (data, brawlers = goodBrawlers) => {
    fs.writeFileSync(path.join(bad, "data.js"), data, "utf8");
    fs.writeFileSync(path.join(bad, "brawlers.js"), brawlers, "utf8");
    await b.cmd("Page.navigate", { url: badUrl });
    await sleep(700);
    return b.health();
  };

  // 容错用例不管用户怎么手改，都在第一张图的 ban 数组末尾多塞一个逗号
  const syntax = goodData.replace(/("ban":\s*\[[^\]]*\])/, "$1,");
  info = await loadBad(syntax);
  check("容错 data.js 多打一个逗号：不白屏，说清原因并指向查行的办法", !!info.fatal && /语法错误/.test(info.fatal) && /检查数据\.bat/.test(info.fatal), (info.fatal ?? "没有提示").split("\n").slice(-1)[0]);
  await b.shot("bad-syntax");

  // 把第一个推荐名字写错成"阿勃"，再让第二个英雄的头像文件找不到
  const typo = goodData.replace(/("pick":\s*\[)"博尔特"/, '$1"阿勃"');
  const lostIcon = goodBrawlers.replace(/"罗莎": \{\s*"id": "16000024"/, '"罗莎": {\n    "id": "99999999"');
  info = await loadBad(typo, lostIcon);
  const d = await b.evaluate(`({ unknown: document.querySelectorAll('.pick.unknown').length, noImg: document.querySelectorAll('.pick .face.no-img').length,
    ch: document.querySelector('.pick .face.no-img')?.dataset.ch ?? null, picks: document.querySelectorAll('.pick').length,
    hiddenMaps: [...document.querySelectorAll('.pic img')].filter((i) => i.style.visibility === 'hidden').length })`);
  check("容错 英雄名打错、头像丢了：页面照常用，错的地方标出来", !info.fatal && d.unknown === 1 && d.noImg === 2 && d.ch === "阿" && d.picks === 8 && d.hiddenMaps === 0, `标红 ${d.unknown} 个，占位头像 ${d.noImg} 个，地图图缺失 ${d.hiddenMaps} 张`);
  await b.click(".map", 0);
  await b.shot("bad-typo");

  const empty = goodData.replace(/"maps": \[[\s\S]*\]\n\};?\s*$/, '"maps": []\n};\n');
  info = await loadBad(empty);
  const emptyText = await b.evaluate("document.querySelector('.maps .empty')?.textContent ?? ''");
  const emptyShown = await b.evaluate("(() => { const e = document.querySelector('.maps .empty'); return !!e && e.getBoundingClientRect().height > 0; })()");
  check("容错 一张地图都没有：给出怎么修的提示", !info.fatal && info.mapButtons === 0 && emptyShown && /还没有地图/.test(emptyText), emptyText.slice(0, 24) + "…");
  await b.shot("bad-empty");
  await b.close();
  const failed = checks.filter((c) => !c.ok);
  fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify({ time: new Date().toISOString(), url, checks, problems: s.problems }, null, 2), "utf8");
  console.log(`\n${checks.length - failed.length}/${checks.length} 项通过，截图在 .tmp/shots/`);
  return failed.length;
}

main()
  .then((failed) => (process.exitCode = failed ? 1 : 0))
  .catch((e) => {
    console.error("验收脚本出错：" + e.message);
    process.exitCode = 1;
  })
  .finally(() => {
    try {
      ws?.close();
    } catch {}
    browser.kill();
  });
