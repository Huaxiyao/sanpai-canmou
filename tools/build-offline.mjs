// tools/build-offline.mjs
// 把整个工具打包成一个离线 HTML：数据、脚本、图片全部内嵌。
// 生成的文件可以直接用微信发到手机/平板，用浏览器打开，不联网、不用起服务。
//
// 用法（在项目根目录执行）：node tools/build-offline.mjs
// 输出：dist/三排参谋-YYYY-MM-DD.html（日期取排位和职业数据里较新的那一天）

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST = path.join(ROOT, "dist");
const SCRIPTS = ["brawlers.js", "data.js", "classes.js", "comps.js"];

function loadData(file, key) {
  const sandbox = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, file), "utf8"), sandbox, { filename: file });
  return sandbox.window[key];
}

function walk(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

const ranked = loadData("data.js", "BP_DATA");
const comps = loadData("comps.js", "BP_COMPS");
const date = [ranked?.fetchedAt, comps?.fetchedAt].filter(Boolean).sort().at(-1) ?? new Date().toISOString().slice(0, 10);

let html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");

// 1) 图片内嵌成 data URI。页面里的 assetUrl() 会优先用这份映射
const assets = {};
for (const file of walk(path.join(ROOT, "assets"))) {
  const rel = path.relative(ROOT, file).replace(/\\/g, "/");
  const ext = path.extname(file).toLowerCase();
  const mime = ext === ".webp" ? "image/webp" : ext === ".png" ? "image/png" : ext === ".svg" ? "image/svg+xml" : "application/octet-stream";
  assets[rel] = `data:${mime};base64,${fs.readFileSync(file).toString("base64")}`;
}
html = html.replace(
  "window.BP_ASSETS = window.BP_ASSETS || {};",
  () => "window.BP_ASSETS = " + JSON.stringify(assets) + ";"
);

// 2) 四个数据脚本内联，去掉 file:// 下的外部依赖
for (const file of SCRIPTS) {
  const tag = `<script src="${file}"></script>`;
  if (!html.includes(tag)) throw new Error(`index.html 里找不到 ${tag}，构建中止`);
  const code = fs.readFileSync(path.join(ROOT, file), "utf8");
  html = html.replace(tag, () => `<script>\n${code}\n</script>`);
}

// 3) 不再引用本地资源（BP_ASSETS 的键名里会有 assets/ 字样，那是数据不是请求）
if (/<script[^>]+src=|<link[^>]+href=["']assets\//i.test(html)) throw new Error("构建结果仍有外部资源引用");

fs.mkdirSync(DIST, { recursive: true });
const out = path.join(DIST, `三排参谋-${date}.html`);
fs.writeFileSync(out, html, "utf8");

const mb = (fs.statSync(out).size / 1024 / 1024).toFixed(2);
console.log(`已生成：dist/三排参谋-${date}.html（${mb} MB，内嵌 ${Object.keys(assets).length} 张图片）`);
console.log("把这个文件用微信发到手机或平板，用浏览器打开即可；不联网也能用。");
