// tools/fetch-data.mjs
// 从 topbrawl.com 抓取排位赛数据，生成 brawlers.js / data.js，并下载头像、地图、模式图标。
//
// 用法（在项目根目录执行）：
//   node tools/fetch-data.mjs           更新数据。池子里没变的地图保留你手改过的 ban / pick
//   node tools/fetch-data.mjs --reset   不管手改，全部按规则重新生成推荐
//   node tools/fetch-data.mjs --force   图片也重新下载
//
// 需要联网。Node 18 以上，无需安装任何依赖。

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASE = "https://topbrawl.com";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

// ---------- 推荐规则（想调就改这里） ----------
const PICK_N = 8; // "该拿"给几个
const BAN_N = 3; // "该 Ban"给几个
const MIN_BATTLES = 150; // 一个英雄在这张图至少打够多少场才算数，不够就放宽
const MIN_USE_FOR_BAN = 0.03; // 出场率低于 3% 的英雄不进 Ban 候选：很少有人拿，Ban 了浪费
const MIN_STATS = 50; // data.js 里只保留场次达到这个数的英雄的胜率数据

// 模式图标文件名 -> (内部 key, 国服官方叫法)
const MODES = {
  GEM_GRAB: ["gem_grab", "宝石争霸"],
  HEIST: ["heist", "金库攻防"],
  BOUNTY: ["bounty", "赏金猎人"],
  BRAWL_BALL: ["brawl_ball", "乱斗足球"],
  HOT_ZONE: ["hot_zone", "热区争夺"],
  KNOCKOUT: ["knockout", "乱斗淘汰赛"],
};

const args = new Set(process.argv.slice(2));
const RESET = args.has("--reset");
const FORCE = args.has("--force");

// ---------- 基础工具 ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(url, binary = false, tries = 3) {
  for (let i = 1; i <= tries; i++) {
    try {
      const res = await fetch(BASE + url, {
        headers: { "user-agent": UA, "accept-language": "zh-CN,zh;q=0.9" },
      });
      if (!res.ok) throw new Error("HTTP " + res.status);
      return binary ? Buffer.from(await res.arrayBuffer()) : await res.text();
    } catch (e) {
      if (i === tries) throw new Error(`${url} 抓取失败：${e.message}`);
      await sleep(800 * i);
    }
  }
}

// 页面是服务端渲染的，完整数据藏在 React 的数据流脚本里，这里把它按顺序拼回一整段文本
function flightText(html) {
  let s = "";
  for (const m of html.matchAll(/self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g)) {
    s += JSON.parse(m[1]);
  }
  return s;
}

// 从数据流里取出"数据基于 … 场对战"后面紧跟的那个 "data":[ ... ] 数组（会跳过字符串里的括号）
function extractRows(flight) {
  const anchor = flight.indexOf("数据基于");
  const key = '"data":[';
  const start = flight.indexOf(key, anchor < 0 ? 0 : anchor);
  if (start < 0) throw new Error("页面里没找到英雄数据");
  let i = start + key.length;
  let depth = 1;
  let inStr = false;
  for (; i < flight.length && depth > 0; i++) {
    const c = flight[i];
    if (inStr) {
      if (c === "\\") i++;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === "[") depth++;
    else if (c === "]") depth--;
  }
  const rows = JSON.parse(flight.slice(start + key.length - 1, i));
  if (!Array.isArray(rows) || !rows.length || !("brawlerId" in rows[0])) {
    throw new Error("英雄数据结构不对，页面可能改版了");
  }
  return rows;
}

// ---------- 自动推荐 ----------
// 强度用 topbrawl 给的"收缩胜率"（effectivityRate）：样本越少越往 50% 拉，小样本的虚高排不到前面。
function recommend(rows) {
  const valid = rows.filter((r) => r.winRate != null && r.totalBattles > 0 && r.name);
  let pool = valid.filter((r) => r.totalBattles >= MIN_BATTLES);
  const lowSample = pool.length < PICK_N; // 样本太少就放宽，界面上会提示
  if (lowSample) pool = valid;

  const byStrength = [...pool].sort((a, b) => b.effectivityRate - a.effectivityRate);
  const pick = byStrength.slice(0, PICK_N).map((r) => r.name);

  // Ban 值不值 = 对面拿出它的概率 × 它比平均强多少
  const threat = (r) => r.useRate * (r.effectivityRate - 0.5);
  const ban = pool
    .filter((r) => r.useRate >= MIN_USE_FOR_BAN)
    .sort((a, b) => threat(b) - threat(a))
    .slice(0, BAN_N)
    .map((r) => r.name);

  return { pick, ban, lowSample };
}

// ---------- 解析页面 ----------
function parseBrawlers(html) {
  const re =
    /<a class="text-inherit no-underline " href="\/zh-cn\/brawlers\/([a-z0-9-]+)">[\s\S]*?<img src="([^"]*\/brawlers\/avatar\/(\d+)\.webp[^"]*)" alt="头像 ([^"]+)"[\s\S]*?<p class="text-card-text[^"]*">([^<]+)<\/p>/g;
  const byId = new Map();
  for (const m of html.matchAll(re)) {
    if (!byId.has(m[3])) byId.set(m[3], { slug: m[1], image: m[2], id: m[3], name: m[5].trim() });
  }
  const list = [...byId.values()];
  if (list.length < 50) throw new Error(`英雄表只解析到 ${list.length} 个，页面结构可能变了`);
  return list;
}

function parseMapList(html) {
  const modes = [];
  const reMode =
    /<img src="([^"]*\/modes\/(\w+)\.webp[^"]*)" alt="模式 ([^"]+)"[\s\S]*?<h3[^>]*>([^<]+)<\/h3>/g;
  for (const head of html.matchAll(reMode)) {
    const key = MODES[head[2]]?.[0] ?? head[2].toLowerCase();
    if (modes.some((m) => m.key === key)) continue;
    const color = (html.slice(head.index - 400, head.index).match(/background-color:(#[0-9a-fA-F]{6})/) || [])[1];
    modes.push({
      key,
      name: MODES[head[2]]?.[1] ?? head[4],
      icon: head[1],
      color: color ?? "#6b7280",
      maps: [],
    });
  }
  const reMap =
    /<a class="text-inherit no-underline " href="\/zh-cn\/rankeds\/(\d+)">[\s\S]*?<span>([^<]+)<\/span>[\s\S]*?<img src="([^"]*\/maps\/\d+\.webp[^"]*)" alt="地图/g;
  // 按出现位置把地图卡片归到它前面最近的模式标题下
  const heads = [...html.matchAll(reMode)].map((m) => ({ index: m.index, key: m[2] }));
  for (const m of html.matchAll(reMap)) {
    let cur = null;
    for (const h of heads) {
      if (h.index < m.index) cur = MODES[h.key]?.[0] ?? h.key.toLowerCase();
    }
    const mode = modes.find((x) => x.key === cur);
    if (mode && !mode.maps.some((x) => x.id === Number(m[1]))) {
      mode.maps.push({ id: Number(m[1]), name: m[2].trim(), image: m[3] });
    }
  }
  return modes;
}

// ---------- 生成文件 ----------
function readOldData(file) {
  if (RESET || !fs.existsSync(file)) return null;
  const text = fs.readFileSync(file, "utf8");
  const m = text.match(/window\.BP_DATA\s*=\s*([\s\S]*);\s*$/);
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch {
    console.log("旧 data.js 读不出来，按全新生成");
    return null;
  }
}

function writeData(file, obj) {
  const J = JSON.stringify;
  const lines = [
    "// 排位地图数据。想调整推荐，就改对应地图的 ban / pick 数组，顺序即优先级。",
    "// 英雄名要和游戏里一致，可用名字见 brawlers.js。stats 是抓来的胜率数据，一般不用动。",
    "// 每个赛季更新：node tools/fetch-data.mjs（会保留你在这里改过的 ban / pick）",
    "window.BP_DATA = {",
    `  "season": ${J(obj.season)},`,
    `  "source": ${J(obj.source)},`,
    `  "fetchedAt": ${J(obj.fetchedAt)},`,
    '  "modes": {',
  ];
  const modes = Object.entries(obj.modes);
  modes.forEach(([k, v], i) => lines.push(`    ${J(k)}: ${J(v)}${i < modes.length - 1 ? "," : ""}`));
  lines.push("  },", '  "maps": [');
  obj.maps.forEach((m, i, a) => {
    lines.push("    {");
    for (const [k, v] of Object.entries(m)) {
      if (k !== "stats" && v !== undefined) lines.push(`      ${J(k)}: ${J(v)},`);
    }
    lines.push('      "stats": {');
    const stats = Object.entries(m.stats);
    stats.forEach(([name, s], j, b) => lines.push(`        ${J(name)}: ${J(s)}${j < b.length - 1 ? "," : ""}`));
    lines.push("      }", `    }${i < a.length - 1 ? "," : ""}`);
  });
  lines.push("  ]", "};");
  fs.writeFileSync(file, lines.join("\n") + "\n", "utf8");
}

// 最多同时下 4 张图，别把人家站点打疼
async function pool(items, worker, size = 4) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: size }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await worker(items[i], i);
      }
    })
  );
  return out;
}

// ---------- 主流程 ----------
async function main() {
  const t0 = Date.now();
  let downloads = 0;

  console.log("[1/4] 抓英雄表");
  const brawlers = parseBrawlers(await get("/zh-cn/brawlers"));
  const nameOfId = new Map(brawlers.map((b) => [String(b.id), b.name]));

  console.log(`[2/4] 抓排位地图列表（共 ${brawlers.length} 个英雄）`);
  const modes = parseMapList(await get("/zh-cn/rankeds"));
  const allMaps = modes.flatMap((m) => m.maps.map((map) => ({ ...map, mode: m.key })));
  if (allMaps.length === 0) throw new Error("没解析到任何排位地图，页面结构可能变了");

  console.log(`[3/4] 抓每张地图的排位数据（共 ${allMaps.length} 张）`);
  const old = readOldData(path.join(ROOT, "data.js"));
  const oldMaps = new Map((old?.maps ?? []).map((m) => [m.id, m]));
  const unknown = new Set();
  const maps = [];
  for (const map of allMaps) {
    const flight = flightText(await get(`/zh-cn/rankeds/${map.id}`));
    const anchor = flight.indexOf("数据基于");
    const rows = extractRows(flight).map((r) => {
      const name = nameOfId.get(String(r.brawlerId));
      if (!name && r.winRate != null) unknown.add(`${r.brawlerName}(${r.brawlerId})`);
      return { ...r, name };
    });
    const battles = Number((flight.slice(anchor, anchor + 60).match(/数据基于 ([\d,]+) 场对战/) || [, "0"])[1].replace(/,/g, ""));
    const updated = Number((flight.slice(anchor).match(/"seconds":(\d+)/) || [])[1]) * 1000;

    const auto = recommend(rows);
    const kept = oldMaps.get(map.id);
    maps.push({
      id: map.id,
      name: map.name,
      mode: map.mode,
      image: `assets/maps/${map.id}.webp`,
      battles,
      dataUpdatedAt: updated ? new Date(updated).toISOString().slice(0, 10) : undefined,
      ...(auto.lowSample ? { lowSample: true } : {}),
      ban: kept ? kept.ban : auto.ban,
      pick: kept ? kept.pick : auto.pick,
      // 按强度从高到低存，场次太少的（< MIN_STATS）不留，免得文件又长又没用
      stats: Object.fromEntries(
        rows
          .filter((r) => r.winRate != null && r.totalBattles >= MIN_STATS && r.name)
          .sort((a, b) => b.effectivityRate - a.effectivityRate)
          .map((r) => [
            r.name,
            {
              win: +(r.winRate * 100).toFixed(1),
              use: +(r.useRate * 100).toFixed(1),
              n: r.totalBattles,
            },
          ])
      ),
    });
    console.log(
      `  ${map.name}  ${String(battles).padStart(6)} 场  Ban: ${auto.ban.join(" ")}  [${kept ? "保留手改" : "自动生成"}]`
    );
    await sleep(250);
  }
  if (unknown.size) console.log(`  注意：这些英雄不在英雄表里，已跳过：${[...unknown].join("、")}`);

  const dropped = [...oldMaps.keys()].filter((id) => !maps.some((m) => m.id === id));
  if (dropped.length) console.log(`  旧池子里已移除的地图：${dropped.map((id) => oldMaps.get(id).name).join("、")}`);

  console.log("[4/4] 下载图片");
  const images = [
    ...brawlers.map((b) => ({ url: b.image, file: `assets/brawlers/${b.id}.webp` })),
    ...allMaps.map((m) => ({ url: m.image, file: `assets/maps/${m.id}.webp` })),
    ...modes.map((m) => ({ url: m.icon, file: `assets/modes/${m.key}.webp` })),
  ];
  await pool(images, async ({ url, file }) => {
    const dest = path.join(ROOT, file);
    if (!FORCE && fs.existsSync(dest) && fs.statSync(dest).size > 0) return;
    const buf = await get(url, true);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, buf);
    downloads++;
  });

  const fetchedAt = new Date().toISOString().slice(0, 10);
  fs.writeFileSync(
    path.join(ROOT, "brawlers.js"),
    `// 由 tools/fetch-data.mjs 生成（${fetchedAt}），一般不用手改。\n` +
      `// 数据来源：topbrawl.com，英雄名取自游戏简体中文。\n` +
      `window.BP_BRAWLERS = ${JSON.stringify(
        Object.fromEntries(brawlers.map((b) => [b.name, { id: String(b.id), slug: b.slug }])),
        null,
        2
      )};\n`,
    "utf8"
  );

  writeData(path.join(ROOT, "data.js"), {
    season: `${fetchedAt.slice(0, 7)} 赛季`,
    source: "topbrawl.com 排位赛统计（数据来源与抓取方式见 README）",
    fetchedAt,
    modes: Object.fromEntries(
      modes.map((m) => [m.key, { name: m.name, color: m.color, icon: `assets/modes/${m.key}.webp` }])
    ),
    maps,
  });

  console.log(`完成：${maps.length} 张地图，新下载图片 ${downloads} 张，用时 ${((Date.now() - t0) / 1000).toFixed(0)} 秒`);
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
