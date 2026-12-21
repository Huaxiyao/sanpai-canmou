// tools/validate.mjs
// 检查 data.js / brawlers.js 和图片资源有没有问题。改完数据跑一下，比打开页面干瞪眼快。
//
// 用法（在项目根目录执行）：node tools/validate.mjs
// 没问题退出码 0；有问题逐条列出来，退出码 1。

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const errors = [];
const warnings = [];
const err = (msg) => errors.push(msg);
const warn = (msg) => warnings.push(msg);

// 把 xxx.js 当脚本跑一遍，拿到 window 上挂的对象；写坏了会抛出带行号的语法错误
function loadJs(file, key) {
  const full = path.join(ROOT, file);
  if (!fs.existsSync(full)) {
    err(`${file} 不存在`);
    return null;
  }
  const code = fs.readFileSync(full, "utf8");
  const sandbox = { window: {} };
  try {
    vm.runInNewContext(code, sandbox, { filename: file });
  } catch (e) {
    const where = /:\d+/.exec(e.stack || "")?.[0] ?? "";
    err(`${file} 语法错误${where}：${e.message}`);
    return null;
  }
  if (!sandbox.window[key]) {
    err(`${file} 里没有 window.${key}，是不是把这一行删了？`);
    return null;
  }
  return sandbox.window[key];
}

// 两个名字差几个字，用来给写错的名字找"你是不是想写…"
function distance(a, b) {
  const m = a.length, n = b.length;
  const d = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
  for (let j = 1; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++)
    for (let j = 1; j <= n; j++)
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[m][n];
}
function suggest(name, names) {
  return names
    .map((n) => [n, distance(name, n)])
    .filter(([n, d]) => d <= 2 || n.includes(name) || name.includes(n))
    .sort((x, y) => x[1] - y[1])
    .slice(0, 5)
    .map(([n]) => n);
}

const exists = (rel) => fs.existsSync(path.join(ROOT, rel));

// ---------- 英雄表 ----------
const brawlers = loadJs("brawlers.js", "BP_BRAWLERS");
let names = [];
if (brawlers) {
  names = Object.keys(brawlers);
  const ids = new Map();
  for (const [name, b] of Object.entries(brawlers)) {
    if (!b || !/^\d+$/.test(String(b.id))) err(`brawlers.js：${name} 的 id 不是数字`);
    else if (ids.has(b.id)) err(`brawlers.js：${name} 和 ${ids.get(b.id)} 的 id 重复（${b.id}）`);
    else ids.set(b.id, name);
    if (!exists(`assets/brawlers/${b?.id}.webp`)) err(`brawlers.js：${name} 的头像 assets/brawlers/${b?.id}.webp 不存在`);
  }
  if (names.length < 50) warn(`英雄表只有 ${names.length} 个，比预期少很多`);
}

// ---------- 地图数据 ----------
const data = loadJs("data.js", "BP_DATA");
if (data) {
  for (const file of ["index.html", "brawlers.js"]) if (!exists(file)) err(`${file} 不存在`);
  if (!Array.isArray(data.maps) || !data.maps.length) err("data.js：maps 是空的，页面没东西可显示");

  const mapIds = new Map();
  for (const m of data.maps ?? []) {
    const tag = `地图「${m.name ?? m.id}」`;
    if (mapIds.has(m.id)) err(`${tag} 的 id 和「${mapIds.get(m.id)}」重复`);
    mapIds.set(m.id, m.name);
    if (!m.name) err(`${tag}：没有名字`);
    if (!data.modes?.[m.mode]) err(`${tag}：mode "${m.mode}" 在 modes 里找不到`);
    if (m.image && !exists(m.image)) err(`${tag}：地图图片 ${m.image} 不存在`);
    for (const field of ["ban", "pick"]) {
      if (!Array.isArray(m[field])) {
        err(`${tag}：${field} 不是数组`);
        continue;
      }
      if (!m[field].length) warn(`${tag}：${field} 是空的，页面上这一栏会提示去填`);
      m[field].forEach((name, i) => {
        if (brawlers && !brawlers[name]) {
          const s = suggest(String(name), names);
          err(`${tag}：${field} 第 ${i + 1} 个「${name}」不是英雄表里的名字${s.length ? `，你是不是想写 ${s.join(" / ")}？` : "（可用名字见 brawlers.js）"}`);
        }
        if (m[field].indexOf(name) !== i) err(`${tag}：${field} 里「${name}」出现了两次`);
      });
    }
    for (const [name, s] of Object.entries(m.stats ?? {})) {
      if (brawlers && !brawlers[name]) warn(`${tag}：stats 里的「${name}」不在英雄表里，这条数据用不上`);
      if (!s || typeof s.win !== "number" || s.win < 0 || s.win > 100) err(`${tag}：stats「${name}」的 win 不是 0 到 100 之间的数`);
    }
    for (const name of [...(m.ban ?? []), ...(m.pick ?? [])]) {
      if (m.stats && !(name in m.stats)) warn(`${tag}：推荐里的「${name}」没有胜率数据，卡片上只显示名字`);
    }
  }
  for (const [key, mode] of Object.entries(data.modes ?? {})) {
    if (mode.icon && !exists(mode.icon)) err(`data.js：模式 ${key} 的图标 ${mode.icon} 不存在`);
  }
}

// ---------- 输出 ----------
for (const w of warnings) console.log("提醒  " + w);
for (const e of errors) console.log("错误  " + e);
if (errors.length) {
  console.log(`\n共 ${errors.length} 个错误，改完再跑一次。`);
  process.exit(1);
}
console.log(`\n检查通过：${names.length} 个英雄，${data?.maps?.length ?? 0} 张地图${warnings.length ? `，${warnings.length} 条提醒` : ""}。`);
