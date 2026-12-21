// tools/serve.mjs
// 一个极简的本地网站服务：让同一个 WiFi 下的手机、平板直接用浏览器打开这个工具，不用把文件夹拷过去。
// 双击「手机访问.bat」就会运行它。关掉那个窗口（或按 Ctrl+C）就停止。
//
// 用法（在项目根目录执行）：node tools/serve.mjs
// 端口默认 8731，被占用的话可以换：先执行 set PORT=8732 再运行。

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.PORT) || 8731;
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".webp": "image/webp",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
};

const server = http.createServer((req, res) => {
  const send = (code, type, body) => {
    res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store" });
    res.end(body);
  };
  let file;
  try {
    const rel = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
    // 点开头的目录（.git、.tmp）和工具脚本不对外，只给页面、数据和图片
    const hidden = rel.split("/").some((seg) => seg.startsWith(".")) || rel.startsWith("/tools");
    file = path.normalize(path.join(ROOT, rel === "/" ? "index.html" : rel));
    if (hidden || !file.startsWith(ROOT + path.sep)) return send(403, "text/plain; charset=utf-8", "这个路径不对外开放");
  } catch {
    return send(400, "text/plain; charset=utf-8", "地址不对");
  }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(404, "text/plain; charset=utf-8", "找不到这个文件");
    res.writeHead(200, { "Content-Type": TYPES[path.extname(file).toLowerCase()] || "application/octet-stream", "Cache-Control": "no-store" });
    fs.createReadStream(file).pipe(res);
  });
});

server.on("error", (e) => {
  if (e.code === "EADDRINUSE") console.log(`端口 ${PORT} 被别的程序占着。换个端口再试：先执行 set PORT=${PORT + 1}，再运行一次。`);
  else console.log("启动失败：" + e.message);
  process.exit(1);
});

server.listen(PORT, () => {
  const ips = Object.values(os.networkInterfaces())
    .flat()
    .filter((i) => i && i.family === "IPv4" && !i.internal)
    .map((i) => i.address)
    // 家里路由器分的地址排前面；198.18.x 是代理软件的虚拟网卡，169.254.x 是没连上网的
    .sort((a, b) => rank(a) - rank(b));
  console.log("手机、平板连上和电脑同一个 WiFi，用浏览器打开下面任意一个地址：\n");
  for (const ip of ips) console.log(`    http://${ip}:${PORT}/`);
  if (!ips.length) console.log("    （没找到局域网地址，先确认电脑连着 WiFi）");
  console.log(`\n本机自己打开：http://127.0.0.1:${PORT}/`);
  console.log("\n手机打不开的话，看看 Windows 有没有弹出防火墙提示，要点「允许」，专用和公用都勾上。");
  console.log("关掉这个窗口就停止。");
});

function rank(ip) {
  if (/^198\.18\./.test(ip) || /^169\.254\./.test(ip)) return 2;
  if (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)) return 0;
  return 1;
}
