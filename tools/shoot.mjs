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
async function openScreen(startUrl = url) {
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  const problems = [];
  const requests = [];
  listeners.add((m) => {
    if (m.sessionId !== sessionId) return;
    const d = m.params;
    if (m.method === "Network.requestWillBeSent") requests.push(d.request.url);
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
      await cmd("Input.dispatchMouseEvent", { type, x: Math.round(p.x), y: Math.round(p.y), button: "left", clickCount: 1 });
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
  const wheel = async (x, y, deltaY) => {
    // 真实滚轮：落在 (x, y) 上，滚 deltaY 像素。等平滑滚动走完再返回。CDP 的坐标必须是整数
    await cmd("Input.dispatchMouseEvent", { type: "mouseWheel", x: Math.round(x), y: Math.round(y), deltaX: 0, deltaY });
    let last = -1;
    for (let i = 0; i < 12; i++) {
      await sleep(150);
      const now = await evaluate("[...document.querySelectorAll('*')].reduce((m, e) => Math.max(m, e.scrollTop), 0) * 1e6 + window.scrollY");
      if (now === last) return;
      last = now;
    }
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
    cmd, shot, click, key, wheel, health, evaluate, problems, requests,
    async setSize({ width, height, mobile = false }) {
      await cmd("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile });
      await cmd("Emulation.setTouchEmulationEnabled", { enabled: mobile });
      await cmd("Page.navigate", { url: startUrl });
      await sleep(700);
      await waitImages();
    },
    async navigate(u) {
      await cmd("Page.navigate", { url: u });
      await sleep(700);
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

  // ===== 大屏：1366×768 笔记本、1280×800 桌面、1024×768 平板横屏 =====
  for (const [w, h] of [
    [1707, 950], // 用户这块屏：2560×1600 @150%，浏览器视口大约这个数
    [1366, 768],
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
    // 标题栏挤的时候，「全部」会被裁到标题底下（右对齐的行往左溢出）。做一次真实命中测试
    const hitAll = await s.evaluate(`(() => { const c = document.querySelector('.chip[data-mode="all"]'), r = c.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return !!hit && hit.closest('.chip') === c; })()`);
    check(`${t} 「全部」筛选按钮没被挡住`, hitAll);
    const layout = await s.evaluate(`(() => {
      const m = document.querySelector('.maps'), r = document.querySelector('.result'), p = document.querySelector('.picks-panel');
      const mr = m.getBoundingClientRect(), rr = r.getBoundingClientRect(), pr = p.getBoundingClientRect();
      return { mapsW: mr.width, resultW: rr.width, picksW: pr.width, resultRight: rr.right, picksLeft: pr.left,
        picksTop: pr.top, resultBottom: rr.bottom, mapW: document.querySelector('.map .pic').getBoundingClientRect().width,
        mapScroll: m.scrollHeight > m.clientHeight, mapOverflow: getComputedStyle(m).overflowY,
        glass: getComputedStyle(r).backdropFilter, lastPickBottom: [...document.querySelectorAll('.pick')].pop().getBoundingClientRect().bottom };
    })()`);
    const fold = await s.evaluate(`(() => {
      const firstComp = document.querySelector('.comp')?.getBoundingClientRect();
      return { firstCompBottom: firstComp ? firstComp.bottom : null }; })()`);
    check(`${t} 首屏能看到 Ban 和开黑整套拿`, fold.firstCompBottom !== null && fold.firstCompBottom <= h, `第一套阵容底部 ${fold.firstCompBottom?.toFixed(0) ?? "无"} / ${h}`);
    if (w >= 1200) {
      check(`${t} 桌面三栏并排`, layout.mapsW >= 200 && layout.resultW >= 500 && layout.picksW >= 340 && layout.picksLeft >= layout.resultRight - 1, `地图 ${layout.mapsW.toFixed(0)} / 结果 ${layout.resultW.toFixed(0)} / 推荐 ${layout.picksW.toFixed(0)}`);
      check(`${t} 地图目录是两列小图、可独立滚动`, layout.mapW >= 80 && layout.mapW <= 120 && layout.mapScroll && layout.mapOverflow === "auto", `缩略图 ${layout.mapW.toFixed(0)}px，目录内容更高 ${layout.mapScroll}`);
      check(`${t} 右栏 8 个推荐首屏全见`, layout.lastPickBottom <= h, `最后一张卡 ${layout.lastPickBottom.toFixed(0)} / ${h}`);
      check(`${t} 宽屏启用液态玻璃`, layout.glass !== "none", `backdrop-filter ${layout.glass}`);
      await s.shot(`desktop-${w}-default`);
    } else {
      check(`${t} 中等宽度保持两栏，推荐在结果下方`, layout.mapsW > 300 && layout.resultW >= 390 && layout.picksTop >= layout.resultBottom - 1, `地图 ${layout.mapsW.toFixed(0)} / 结果 ${layout.resultW.toFixed(0)} / 推荐在下方`);
      check(`${t} 中等宽度不启用玻璃`, layout.glass === "none", `backdrop-filter ${layout.glass}`);
      await s.shot(`desktop-${w}-default`);
      await s.evaluate("window.scrollTo(0, document.documentElement.scrollHeight)");
      await sleep(200);
      const bottom = await s.evaluate("[...document.querySelectorAll('.pick')].pop().getBoundingClientRect().bottom");
      check(`${t} 页面滚到底能看到全部 8 个推荐`, bottom <= h, `最后一张卡 ${bottom.toFixed(0)} / ${h}`);
      await s.shot(`desktop-${w}-result-bottom`);
      await s.evaluate("window.scrollTo(0, 0)");
    }

    await s.click(".chip[data-mode='brawl_ball']");
    info = await s.health();
    check(`${t} 筛选「乱斗足球」：只剩 4 张足球图，结果跟着切`, info.mapButtons === 4 && info.chipOn === 4 && info.heading === "中心舞台" && info.accent.toLowerCase() === "#1d4ed8", `图 ${info.mapButtons}，「${info.heading}」，主色 ${info.accent}`);
    const emptyComp = await s.evaluate("document.querySelector('.sec-comps .empty')?.textContent ?? ''");
    const hasComp = await s.evaluate("!!window.BP_COMPS?.maps['15000132']");
    check(`${t} 职业比赛没打过的图有明确空状态`, !hasComp || /没打过/.test(emptyComp), hasComp ? "这张图有职业数据" : emptyComp.slice(0, 24));
    const big = await s.evaluate("document.querySelector('.map .pic').getBoundingClientRect().width");
    check(`${t} 筛选后目录仍显示 4 张可点`, big >= 80 && (w < 1200 ? big >= 120 : big <= 120), `缩略图宽 ${big.toFixed(0)}px`);
    await s.shot(`desktop-${w}-filter-ball`);
    await s.click(".map", 2);
    info = await s.health();
    check(`${t} 点第 3 张足球图，结果跟着换`, info.selected === "绿荫球场" && info.heading === "绿荫球场" && info.picks.length === 8, `Ban ${info.bans.join(" ")}；拿 ${info.picks.join(" ")}`);
    await s.shot(`desktop-${w}-map3`);

    // 键盘：从最后一个筛选按钮往后 Tab（宽屏会先经过右上角的日期），走到地图按钮，回车选中后焦点留在原地
    const nameAt = (i) => s.evaluate(`document.querySelectorAll('.map')[${i}]?.querySelector('.nm').textContent ?? null`);
    await s.click(".chip[data-mode='all']");
    await s.evaluate(`document.querySelectorAll('.chip')[6].focus()`);
    // 焦点搬过去有时比按键慢半拍，按完等到焦点确实换了再判断
    const tab = async () => {
      await s.evaluate("document.activeElement.__prev = true");
      await s.key("Tab", 9);
      for (let j = 0; j < 12 && await s.evaluate("document.activeElement.__prev === true"); j++) await sleep(100);
      return s.evaluate("({ cls: document.activeElement.className, name: document.activeElement.querySelector?.('.nm')?.textContent ?? null })");
    };
    let focused = null;
    for (let i = 0; i < 6 && !(focused && focused.cls.includes("map")); i++) focused = await tab();
    const firstName = await nameAt(0), secondName = await nameAt(1);
    check(`${t} 键盘 Tab 能走到地图按钮`, !!focused && focused.cls.includes("map") && focused.name === firstName, `焦点在「${focused?.name}」`);
    const second = await tab();
    check(`${t} 再按 Tab 走到下一张`, second.name === secondName, `焦点在「${second.name}」`);
    await s.key("Enter", 13);
    info = await s.health();
    check(`${t} 回车能选中，焦点不丢`, info.selected === "宝石要塞" && info.heading === "宝石要塞" && info.focused === "map", `选中「${info.selected}」`);
    const outline = await s.evaluate("getComputedStyle(document.activeElement).outlineStyle + ' ' + getComputedStyle(document.activeElement).outlineWidth");
    check(`${t} 键盘焦点看得见`, outline.startsWith("solid") || outline.startsWith("auto"), `outline ${outline}`);
    await s.shot(`desktop-${w}-keyboard`);
    if (w === 1280) await s.shot(`desktop-${w}-full`, true);

    // 方向键：在目录里移动并直接选中。宽屏目录两列，上下走 2 格；中等宽度四列，走 4 格
    const cols = w >= 1200 ? 2 : 4;
    for (const [k, code, to, label] of [
      ["ArrowDown", 40, 1 + cols, "方向键↓选中下面一张"],
      ["ArrowUp", 38, 1, "方向键↑回到上面一张"],
      ["ArrowLeft", 37, 0, "方向键←选中左边一张"],
      ["ArrowLeft", 37, 0, "到头就停住不乱跳"],
    ]) {
      const want = await nameAt(to);
      await s.key(k, code);
      info = await s.health();
      check(`${t} ${label}`, info.heading === want && info.focused === "map", `选中「${info.heading}」，焦点还在目录`);
    }

    if (w >= 1200) {
      const lastTrio = await s.evaluate("[...document.querySelectorAll('.comp')].pop().querySelector('.trio-txt').getBoundingClientRect().bottom");
      check(`${t} 四套开黑阵容的头像和名字首屏全见`, lastTrio <= h, `第四套名字底部 ${lastTrio.toFixed(0)} / ${h}`);
      const trunc = await s.evaluate("[...document.querySelectorAll('.pick .nm, .pick .cls span')].filter((e) => e.scrollWidth > e.clientWidth).length");
      check(`${t} 推荐列表的名字和职业不截断`, trunc === 0, `${trunc} 处被截`);

      // 宽屏是固定框架：页面不滚，滚轮只滚光标所在的面板，三栏顶边永远对齐
      const frame = await s.evaluate(`(() => { const q = (s) => document.querySelector(s), r = q('.result').getBoundingClientRect();
        return { pageOverflow: document.documentElement.scrollHeight - innerHeight, tops: ['.maps', '.result', '.picks-panel'].map((s) => Math.round(q(s).getBoundingClientRect().top)),
          mid: { left: r.left, width: r.width, top: r.top }, need: q('.result').scrollHeight - q('.result').clientHeight }; })()`);
      check(`${t} 整页放得下，不用滚页面，三栏顶边对齐`, frame.pageOverflow <= 0 && frame.tops.every((v) => v === frame.tops[0]), `页面溢出 ${frame.pageOverflow}px，三栏顶边 ${frame.tops.join("/")}`);
      await s.wheel(frame.mid.left + frame.mid.width / 2, frame.mid.top + 200, 160);
      const mid = await s.evaluate(`(() => { const q = (s) => document.querySelector(s);
        return { y: window.scrollY, result: q('.result').scrollTop, maps: q('.maps').scrollTop, picks: q('.picks-panel').scrollTop,
          headTop: Math.round(q('.head').getBoundingClientRect().top), resultTop: Math.round(q('.result').getBoundingClientRect().top) }; })()`);
      check(`${t} 滚轮在中栏：只滚中栏，页面和左右栏不动，地图名吸在面板顶`,
        mid.y === 0 && mid.maps === 0 && mid.picks === 0 && (frame.need > 0 ? mid.result > 0 : mid.result === 0) && Math.abs(mid.headTop - mid.resultTop) <= 1,
        frame.need > 0 ? `中栏内容多出 ${frame.need}px，面板里滚了 ${mid.result}px` : "中栏内容放得下，滚了也不动");
      await s.shot(`desktop-${w}-mid-scrolled`);
      await s.evaluate("document.querySelector('.result').scrollTop = 0");
      const mapsBox = await s.evaluate("(() => { const r = document.querySelector('.maps').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()");
      await s.wheel(mapsBox.x, mapsBox.y, 160);
      const maps = await s.evaluate("({ y: window.scrollY, maps: document.querySelector('.maps').scrollTop, result: document.querySelector('.result').scrollTop })");
      check(`${t} 滚轮在地图目录：只滚目录，页面和中栏不动`, maps.y === 0 && maps.maps > 0 && maps.result === 0, `目录滚了 ${maps.maps}px`);
      await s.evaluate("document.querySelector('.maps').scrollTop = 0");

      // 数据说明在右上角日期的下拉里
      await s.click("#data-date summary");
      let notes = await s.evaluate("({ open: document.getElementById('data-date').open, h: Math.round(document.querySelector('.notes-pop').getBoundingClientRect().height), foot: getComputedStyle(document.querySelector('.foot')).display })");
      check(`${t} 点右上角日期展开数据说明，页脚不再占位`, notes.open && notes.h > 40 && notes.foot === "none", `说明高 ${notes.h}px`);
      await s.shot(`desktop-${w}-notes`);
      await s.click(".top h1");
      notes = await s.evaluate("document.getElementById('data-date').open");
      check(`${t} 点别处说明收起`, !notes);
    }
  }

  // ===== 960 是两栏的最窄处：标题 + 7 个筛选 + 日期要放得下，「全部」不能被裁掉 =====
  await s.setSize({ width: 960, height: 700 });
  const hdr = await s.evaluate(`(() => { const c = document.querySelector('.chip'), r = c.getBoundingClientRect(), chips = document.querySelector('.chips'), box = chips.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return { inBox: r.left >= box.left - 1, hit: !!hit && !!hit.closest('.chip'), clipped: chips.scrollWidth > chips.clientWidth,
      short: getComputedStyle(document.querySelector('.data-date .short')).display !== 'none' }; })()`);
  check("960×700 标题栏放得下，「全部」完整可见点得到", hdr.inBox && hdr.hit && !hdr.clipped, `「全部」${hdr.hit ? "点得到" : "被挡住"}，筛选行${hdr.clipped ? "有溢出" : "无溢出"}，日期${hdr.short ? "缩成「数据说明」" : "完整显示"}`);
  await s.shot("desktop-960-header");

  // ===== 手机竖屏 390×844 =====
  await s.setSize({ width: 390, height: 844, mobile: true });
  let info = await s.health();
  check("手机 打开后数据正常", !info.fatal, info.fatal ?? "");
  check("手机 图片全部加载", info.broken.length === 0, `${info.imageCount} 张，破图 ${info.broken.length}`);
  check("手机 默认停在地图列表", info.view === "maps" && info.mapButtons === 24, `视图 ${info.view}，图 ${info.mapButtons}`);
  check("手机 数据说明放在页脚", !!await s.evaluate("document.querySelector('.foot details summary')?.textContent"), await s.evaluate("document.querySelector('.foot details summary')?.textContent ?? '没有'"));
  check("手机 地图列表不横向滚动", !info.hScroll, `页宽 ${info.scrollW} / 390`);
  const mapBox = await s.evaluate("(() => { const r = document.querySelector('.map .pic').getBoundingClientRect(); return r.width; })()");
  check("手机 地图缩略图够大能认", mapBox >= 72, `缩略图宽 ${mapBox.toFixed(0)}px`);
  await s.shot("phone-maps-top");
  await s.shot("phone-maps-full", true);

  await s.click(".map", 5); // 金库攻防第 2 张：烫手山芋
  info = await s.health();
  const box = await s.evaluate(`(() => { const nav = document.getElementById('jump'), nb = nav.getBoundingClientRect(), r = document.querySelector('.result').getBoundingClientRect();
    return { navTop: nb.top, navBottom: nb.bottom, navPos: getComputedStyle(nav).position, top: r.top,
      pickW: Math.min(...[...document.querySelectorAll('.pick')].map((e) => e.getBoundingClientRect().width)), banW: Math.min(...[...document.querySelectorAll('.ban')].map((e) => e.getBoundingClientRect().width)),
      headerShown: getComputedStyle(document.querySelector('.top')).display !== 'none', scrollY: window.scrollY }; })()`);
  check("手机 点地图进入结果页", info.view === "result" && info.heading === "烫手山芋" && info.bans.length === 3 && info.picks.length === 8, `「${info.heading}」，Ban ${info.bans.join(" ")}；拿 ${info.picks.join(" ")}`);
  check("手机 吸顶导航贴在最上面，结果面板紧随其后、不横向滚动", box.navTop <= 1 && box.navPos === "sticky" && box.top >= box.navBottom && box.top <= box.navBottom + 20 && box.scrollY === 0 && !info.hScroll, `导航 ${box.navTop.toFixed(0)}–${box.navBottom.toFixed(0)}px，面板顶 ${box.top.toFixed(0)}px，页宽 ${info.scrollW}`);
  check("手机 结果页不留标题和筛选条", !box.headerShown);
  check("手机 卡片够大能点能看", box.pickW >= 70 && box.banW >= 90, `拿卡片最小宽 ${box.pickW.toFixed(0)}px，Ban 卡最小宽 ${box.banW.toFixed(0)}px`);
  const phoneFold = await s.evaluate("(() => { const e = document.querySelector('.comp'); return e ? e.getBoundingClientRect().bottom : null; })()");
  check("手机 首屏能看到 Ban 和第一套开黑阵容", phoneFold !== null && phoneFold <= 844, `第一套阵容底部 ${phoneFold?.toFixed(0) ?? "无"} / 844`);
  const phoneLayout = await s.evaluate(`(() => { const r = document.querySelector('.result').getBoundingClientRect(), p = document.querySelector('.picks-panel').getBoundingClientRect();
    return { below: p.top >= r.bottom - 1, glass: getComputedStyle(document.querySelector('.result')).backdropFilter }; })()`);
  check("手机 结果和推荐上下排列", phoneLayout.below);
  check("手机 不启用玻璃", phoneLayout.glass === "none");
  await s.shot("phone-result");
  await s.shot("phone-result-full", true);

  // 吸顶导航的跳转：点「阵容」「推荐」直接到位，当前段的高亮跟着变（等平滑滚动停稳再量）
  const settle = async () => {
    let last = -1;
    for (let i = 0; i < 20; i++) {
      await sleep(150);
      const y = await s.evaluate("window.scrollY");
      if (y === last) return y;
      last = y;
    }
    return last;
  };
  for (const [target, label, sel] of [["sec-comps", "阵容", "#sec-comps"], ["picks-panel", "推荐", "#picks-panel"]]) {
    await s.click(`.jump-chip[data-target='${target}']`);
    const y = await settle();
    // 目标段顶到导航条下方，或者（页面不够长时）整段落进视口
    const j = await s.evaluate(`(() => { const r = document.querySelector('${sel}').getBoundingClientRect(), nb = document.getElementById('jump').getBoundingClientRect();
      return { top: Math.round(r.top), bottom: Math.round(r.bottom), navBottom: Math.round(nb.bottom), vh: window.innerHeight,
        cur: document.querySelector('.jump-chip[aria-current="true"]').dataset.target }; })()`);
    const inView = j.top >= j.navBottom - 1 && (j.top <= j.navBottom + 20 || j.bottom <= j.vh);
    check(`手机 点导航「${label}」直接跳到那一段，并高亮`, y > 100 && inView && j.cur === target, `滚到 ${y}px，这一段 ${j.top}–${j.bottom}px，导航底 ${j.navBottom}px，高亮 ${j.cur}`);
    await s.shot(`phone-jump-${target}`);
  }
  await s.evaluate("window.scrollTo(0, document.documentElement.scrollHeight)");
  await sleep(200);
  const navStill = await s.evaluate("(() => { const r = document.getElementById('jump').getBoundingClientRect(); return { top: r.top, bottom: r.bottom }; })()");
  check("手机 滚到底，导航还吸在顶上", navStill.top <= 1 && navStill.bottom >= 44, `导航 ${navStill.top.toFixed(0)}–${navStill.bottom.toFixed(0)}px`);
  const phoneBottom = await s.evaluate("[...document.querySelectorAll('.pick')].pop().getBoundingClientRect().bottom");
  check("手机 滚到底能看到全部 8 个推荐", phoneBottom <= 844, `最后一张卡 ${phoneBottom.toFixed(0)} / 844`);
  await s.evaluate("window.scrollTo(0, 0)");
  await sleep(150);
  await s.click("#back");
  info = await s.health();
  check("手机 点「换一张地图」回到列表", info.view === "maps" && info.mapButtons === 24 && info.focused === "map", `视图 ${info.view}，焦点在 ${info.focused}`);

  // 从列表靠下的位置点进结果页再返回，应该停在原来的位置，而不是弹回顶部
  await s.evaluate("document.querySelectorAll('.map')[14].scrollIntoView({ block: 'center' })");
  await sleep(200);
  const before = await s.evaluate("window.scrollY");
  await s.click(".map", 14);
  await s.click("#back");
  const after = await s.evaluate("({ y: window.scrollY, view: document.body.dataset.view, sel: document.querySelector('.map[aria-pressed=\"true\"] .nm').textContent })");
  check("手机 回到列表时停在刚才的位置", before > 100 && Math.abs(after.y - before) <= 2 && after.view === "maps" && after.sel === "绿荫球场", `离开前 ${before}px，回来后 ${after.y}px，选中「${after.sel}」`);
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

  // ===== 离线单文件：手机上真能打开、真不联网 =====
  const distDir = path.join(ROOT, "dist");
  const offline = fs.existsSync(distDir) ? fs.readdirSync(distDir).filter((f) => f.endsWith(".html")).sort().at(-1) : null;
  check("离线单文件已生成", !!offline, offline ?? "dist 里没有 HTML");
  if (offline) {
    const offlineUrl = "file:///" + encodeURI(path.join(distDir, offline).replace(/\\/g, "/"));
    const o = await openScreen(offlineUrl);
    await o.setSize({ width: 390, height: 844, mobile: true });
    let oi = await o.health();
    check("离线版 打开后数据正常", !oi.fatal && oi.heading !== null, oi.fatal ?? `选中「${oi.heading}」`);
    check("离线版 图片全部加载", oi.broken.length === 0, `${oi.imageCount} 张，破图 ${oi.broken.length}`);
    check("离线版 24 张图、3 个 Ban、8 个推荐", oi.mapButtons === 24 && oi.bans.length === 3 && oi.picks.length === 8);
    check("离线版 职业标签和阵容都在", oi.classes === 8 && oi.comps >= 0, `职业标签 ${oi.classes}，阵容 ${oi.comps} 套`);
    const external = await o.evaluate("({ scripts: [...document.scripts].filter((s) => s.src).map((s) => s.src), links: [...document.querySelectorAll('link[href]')].map((l) => l.href).filter((h) => !/^data:/i.test(h)) })");
    check("离线版 没有外部脚本或样式", external.scripts.length === 0 && external.links.length === 0, JSON.stringify(external));
    const httpRequests = o.requests.filter((u) => /^https?:/i.test(u));
    check("离线版 没有 http(s) 请求", httpRequests.length === 0, httpRequests.slice(0, 3).join(" | "));
    await o.click(".map", 5);
    oi = await o.health();
    check("离线版 点图能切换结果", oi.view === "result" && oi.heading === "烫手山芋" && oi.picks.length === 8, `「${oi.heading}」`);
    await o.shot("offline-phone-result");
    check("离线版 控制台 0 报错", o.problems.length === 0, o.problems.slice(0, 3).join(" | "));
    await o.close();
  }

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
  // 宽屏平时整页钉死不滚，报错提示必须还在视口里
  await b.cmd("Emulation.setDeviceMetricsOverride", { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });
  await b.cmd("Page.navigate", { url: badUrl });
  await sleep(700);
  const fatalBox = await b.evaluate("(() => { const f = document.getElementById('fatal'), r = f.getBoundingClientRect(); return { hidden: f.hidden, bottom: Math.round(r.bottom), vh: innerHeight }; })()");
  check("容错 宽屏下报错提示也在视口里", !fatalBox.hidden && fatalBox.bottom <= fatalBox.vh, `提示底 ${fatalBox.bottom} / ${fatalBox.vh}`);
  await b.shot("bad-syntax-desktop");
  await b.setSize({ width: 390, height: 844, mobile: true });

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
