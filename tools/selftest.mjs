// tools/selftest.mjs
// 测的是 tools/validate.mjs 本身：给它几种改坏的数据，看它是不是每种都能抓到并说清楚。
// 起因：validate.mjs 第一版有段代码正常数据走不到，一遇到写错的英雄名它自己就崩了，"检查通过"成了假绿灯。
//
// 用法（在项目根目录执行）：node tools/selftest.mjs

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FX = path.join(ROOT, ".tmp", "selftest"); // 一份隔离的副本，随便怎么改坏都不影响真数据

fs.mkdirSync(path.join(FX, "tools"), { recursive: true });
fs.cpSync(path.join(ROOT, "assets"), path.join(FX, "assets"), { recursive: true, force: false, errorOnExist: false });
fs.copyFileSync(path.join(ROOT, "tools/validate.mjs"), path.join(FX, "tools/validate.mjs"));
fs.copyFileSync(path.join(ROOT, "brawlers.js"), path.join(FX, "brawlers.js"));
fs.copyFileSync(path.join(ROOT, "index.html"), path.join(FX, "index.html"));
const good = fs.readFileSync(path.join(ROOT, "data.js"), "utf8");

function run(data) {
  fs.writeFileSync(path.join(FX, "data.js"), data, "utf8");
  const r = spawnSync(process.execPath, [path.join(FX, "tools/validate.mjs")], { encoding: "utf8", cwd: FX });
  return { code: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

const cases = [
  ["正常数据应该通过", good, (r) => r.code === 0 && /检查通过/.test(r.out)],
  ["多打一个逗号：报语法错误和行号", good.replace('"ban": ["阿渤","瑟奇","艾魅"],', '"ban": ["阿渤","瑟奇","艾魅"],,'), (r) => r.code === 1 && /语法错误:\d+/.test(r.out)],
  ["英雄名打错：指出来并给出候选", good.replace('"pick": ["博尔特","罗莎","阿渤","妮塔",', '"pick": ["博尔特","罗莎","阿勃","尼塔",'), (r) => r.code === 1 && /阿勃.*想写/.test(r.out) && /尼塔.*想写 妮塔/.test(r.out)],
  ["同一个英雄写了两遍：指出来", good.replace('"pick": ["博尔特","罗莎","阿渤","妮塔",', '"pick": ["博尔特","罗莎","阿渤","阿渤",'), (r) => r.code === 1 && /阿渤.*出现了两次/.test(r.out)],
  ["图片路径写错：指出来", good.replace('"image": "assets/maps/15000115.webp"', '"image": "assets/maps/nope.webp"'), (r) => r.code === 1 && /nope\.webp 不存在/.test(r.out)],
  ["整个文件是空的：报错而不是崩", "", (r) => r.code === 1 && /BP_DATA/.test(r.out)],
];

let failed = 0;
for (const [name, data, ok] of cases) {
  const r = run(data);
  const pass = ok(r);
  if (!pass) failed++;
  console.log(`${pass ? "通过" : "失败"}  ${name}${pass ? "" : "\n      实际输出：" + r.out.split("\n").filter(Boolean).slice(-3).join(" / ")}`);
}
console.log(failed ? `\n${failed} 条没过，validate.mjs 或数据结构变了。` : `\n全部通过：${cases.length} 种坏数据都能抓到。`);
process.exitCode = failed ? 1 : 0;
