// tools/fetch-comps.mjs
// 抓职业比赛的逐场 BP，统计每张排位地图上"职业队常一起拿的两人核心和搭配的第三人"，生成 comps.js。
//
// 数据来自 Leafstats（leafstats.net），它收录了 2026 年荒野乱斗全球锦标赛（BSC）官方赛事的逐局记录：
// 每一局的地图、每队的 3 个禁用和 3 个选取、胜负。职业比赛里一个 set 就是一次 BP、一张地图、一套阵容，
// set 内打两三局，所以按 set 统计，一个 set 算一次。
//
// 职业队没有固定的三人套：同一张图上完全相同的三人组合几乎不重复，第三人要看对面的 Ban/Pick 现场定。
// 稳定的是两人核心（比如佩佩+珀尔、布洛克+格斯）。所以这里统计两人核心，再给它配上同场最多的第三人。
//
// 用法（在项目根目录执行）：node tools/fetch-comps.mjs            只抓决赛级赛事（世界总决赛、LCQ、Brawl Cup、各赛区月度决赛）
//                              node tools/fetch-comps.mjs --all   连公开资格赛一起抓（多两千多场，样本大十倍，要跑二十分钟左右）
// 原始数据缓存在 .tmp/leafstats/，重跑时已有的不重复抓。

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CACHE = path.join(ROOT, ".tmp", "leafstats");
const BASE = "https://www.leafstats.net/api/officials";
const HEADERS = {
  "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
  referer: "https://www.leafstats.net/officials.html",
  accept: "application/json",
};
const ALL = process.argv.includes("--all");
const CACHED_ONLY = process.argv.includes("--cached-only"); // 只统计已经抓下来的，一个网络请求都不发（/all 除外）

// ---------- 统计规则（想调就改这里） ----------
const MIN_CORE = 3; // 一对两人核心至少一起拿过几次才列出来
const TOP_COMPS = 4; // 每张图最多列几套
const TOP_BUILDS = 3; // 每张图最多列几种职业构成
const CONCURRENCY = 1; // Leafstats 对连续请求限流，默认串行；资格赛要用 --all 时也别并发硬刷

// 比赛里的英文名 -> 项目里的地图。排位 24 张图
const MAPS = {
  "Double Swoosh": 15000115,
  "Gem Fort": 15000010,
  "Hard Rock Mine": 15000007,
  Undermine: 15000011,
  "Bridge Too Far": 15000072,
  "Hot Potato": 15000053,
  "Kaboom Canyon": 15000018,
  "Safe Zone": 15000019,
  "Dry Season": 15000083,
  Hideout: 15000022,
  "Layer Cake": 15000082,
  "Shooting Star": 15000005,
  "Center Stage": 15000132,
  "Pinball Dreams": 15000118,
  "Sneaky Fields": 15000050,
  "Triple Dribble": 15000025,
  "Dueling Beetles": 15000306,
  "Open Business": 15000292,
  "Parallel Plays": 15000293,
  "Ring of Fire": 15000300,
  "Belle's Rock": 15000368,
  "Flaring Phoenix": 15000440,
  "New Horizons": 15000703,
  "Out in the Open": 15000548,
};

// 比赛里的英雄名和英雄表里的英文名对不上的，在这里写上
const ALIAS = { GLOWBERT: "glowy" };

// 决赛级赛事优先；公开资格赛水平参差，只在 --all 时才抓
function tierOf(title) {
  if (/World Finals/.test(title)) return "world";
  if (/LCQ/.test(title)) return "lcq";
  if (/Brawl Cup/.test(title)) return "cup";
  if (/Monthly Finals/.test(title)) return "finals";
  if (/Qualifiers/.test(title)) return "qualifiers";
  return "other";
}
const ELITE = new Set(["world", "lcq"]); // 世界总决赛和 LCQ 是最高水平的比赛
const PRO_TIERS = new Set(["world", "lcq", "cup", "finals"]); // 正赛/决赛级，和公开资格赛分开

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function get(url, tries = 4) {
  for (let i = 1; i <= tries; i++) {
    try {
      const res = await fetch(BASE + url, { headers: HEADERS });
      if (!res.ok) {
        if (res.status === 429) throw new Error("HTTP 429（对方限流）");
        throw new Error("HTTP " + res.status);
      }
      return await res.json();
    } catch (e) {
      if (i === tries) throw new Error(`${url} 抓取失败：${e.message}`);
      // Leafstats 对连续请求限流，429 就多等一会儿，不硬刷
      await sleep((/429/.test(e.message) ? 10000 : 1500) * i);
    }
  }
}

// "EL PRIMO" -> "el-primo"，"LARRY & LAWRIE" -> "larry-lawrie"，"MR. P" -> "mr-p"
const slugOf = (name) =>
  String(name).toLowerCase().replace(/[.'&’]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

function loadJs(file, key) {
  const sandbox = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, file), "utf8"), sandbox, { filename: file });
  return sandbox.window[key];
}

const sorted = (a) => a.slice().sort();

// 英雄职业来自 classes.js（由 fetch-data.mjs 生成）
let _classes = null;
function classOf(name) {
  if (_classes === null) {
    try {
      _classes = loadJs("classes.js", "BP_CLASSES")?.brawlers ?? {};
    } catch {
      _classes = {};
    }
  }
  return _classes[name] ?? "?";
}
const bump = (map, key, win) => {
  const v = map.get(key) ?? { n: 0, w: 0 };
  v.n++;
  if (win) v.w++;
  map.set(key, v);
  return v;
};
const ranked = (map, n) => [...map].sort((a, b) => b[1].n - a[1].n || b[1].w - a[1].w).slice(0, n);

// 最多同时跑几个抓取任务
async function pool(items, worker, size) {
  let next = 0;
  await Promise.all(
    Array.from({ length: size }, async () => {
      while (next < items.length) await worker(items[next++]);
    })
  );
}

async function main() {
  fs.mkdirSync(CACHE, { recursive: true });
  const t0 = Date.now();
  const brawlers = loadJs("brawlers.js", "BP_BRAWLERS");
  const data = loadJs("data.js", "BP_DATA");
  const bySlug = new Map(Object.entries(brawlers).map(([name, b]) => [b.slug, name]));
  const zh = (en) => bySlug.get(ALIAS[en] ?? slugOf(en));
  if (!fs.existsSync(path.join(ROOT, "classes.js"))) throw new Error("缺 classes.js（英雄职业），先运行 node tools/fetch-data.mjs");

  let all;
  const allFile = path.join(CACHE, "_all.json");
  if (CACHED_ONLY && fs.existsSync(allFile)) all = JSON.parse(fs.readFileSync(allFile, "utf8"));
  else {
    all = await get("/all");
    fs.writeFileSync(allFile, JSON.stringify(all), "utf8");
  }
  const { items } = all;
  // --all 决定"要不要去抓资格赛"；统计始终覆盖所有已经抓过的赛事。
  // 默认更新只补抓决赛级，资格赛只用缓存。--cached-only 则一个比赛都不抓，只重新统计缓存。
  const events = items.filter((e) => {
    if (e.status !== "ended") return false;
    if (CACHED_ONLY) return fs.existsSync(path.join(CACHE, `_event_${e.id}.json`));
    if (ALL || tierOf(e.title) !== "qualifiers") return true;
    return fs.existsSync(path.join(CACHE, `_event_${e.id}.json`));
  });
  const includesQualifiers = events.some((e) => tierOf(e.title) === "qualifiers");
  console.log(`[1/4] 赛事 ${events.length} 个（${CACHED_ONLY ? "只统计缓存" : ALL ? "本次去抓资格赛" : includesQualifiers ? "包含已抓的资格赛，资格赛只用缓存" : "只算决赛级"}）`);

  console.log("[2/4] 列出每场比赛");
  const queue = [];
  for (const ev of events) {
    const file = path.join(CACHE, `_event_${ev.id}.json`);
    let t;
    if (fs.existsSync(file)) t = JSON.parse(fs.readFileSync(file, "utf8"));
    else {
      await sleep(250);
      t = await get(`/tournaments/${ev.id}`);
      fs.writeFileSync(file, JSON.stringify(t), "utf8");
    }
    for (const m of t.matches ?? []) {
      if (m.status !== "done" || !m.a?.id || !m.b?.id) continue;
      const hasCache = fs.existsSync(path.join(CACHE, `${m.id}.json`));
      // 资格赛只有显式 --all 才去抓新的；默认更新和 --cached-only 只用已经抓到的
      if (tierOf(ev.title) === "qualifiers" && (!ALL || CACHED_ONLY) && !hasCache) continue;
      queue.push({ ev, m });
    }
  }
  console.log(`      ${queue.length} 场，其中 ${queue.filter((q) => !fs.existsSync(path.join(CACHE, `${q.m.id}.json`))).length} 场需要新抓`);

  console.log(`[3/4] 抓每场比赛的逐局记录（同时 ${CACHED_ONLY ? "0" : CONCURRENCY} 个）`);
  let done = 0;
  const unknownBrawlers = new Set();
  const unknownMaps = new Map();
  const lineups = []; // 每个 set 的每一方算一条
  const failures = [];
  await pool(
    queue,
    async ({ ev, m }) => {
      const file = path.join(CACHE, `${m.id}.json`);
      let detail;
      try {
        if (fs.existsSync(file)) detail = JSON.parse(fs.readFileSync(file, "utf8"));
        else {
          await sleep(150);
          detail = await get(`/tournaments/${ev.id}/matches/${m.id}`);
          fs.writeFileSync(file, JSON.stringify(detail), "utf8");
        }
      } catch (e) {
        failures.push(`${ev.title} 第 ${m.matchNum} 场：${e.message}`);
        return;
      }
      const seen = new Set();
      const tier = tierOf(ev.title);
      const date = (m.endAt ?? ev.startAt ?? "").slice(0, 10);
      for (const g of detail.games ?? []) {
        if (seen.has(g.set) || g.teams?.length !== 2) continue; // 同一个 set 的几局是同一套阵容，只算一次
        seen.add(g.set);
        const mapId = MAPS[g.map];
        if (!mapId) unknownMaps.set(g.map, (unknownMaps.get(g.map) ?? 0) + 1);
        for (const team of g.teams) {
          const names = team.players.map((p) => zh(p.brawler));
          const bans = team.bans.map(zh);
          names.filter((n) => !n).length && team.players.forEach((p) => !zh(p.brawler) && unknownBrawlers.add(p.brawler));
          bans.forEach((b, i) => !b && unknownBrawlers.add(team.bans[i]));
          lineups.push({ mapId, trio: names, win: !!team.isWinner, bans, date, tier, setKey: `${m.id}:${g.set}` });
        }
      }
      if (++done % 100 === 0) console.log(`      已处理 ${done} / ${queue.length}`);
    },
    CONCURRENCY
  );
  if (failures.length) {
    console.log(`      ${failures.length} 场没读到（多半是上次限流时没抓完或缓存损坏），先跳过：`);
    for (const f of failures.slice(0, 10)) console.log("        " + f);
    if (failures.length > 10) console.log(`        ……另有 ${failures.length - 10} 场`);
  }

  console.log("[4/4] 统计每张图的正赛核心、资格赛补位、职业构成");
  const out = {};

  // 一批阵容 -> 统计结果。一个 set 双方都完整才算，不拿半套阵容硬凑
  function summarize(list) {
    const bySet = new Map();
    for (const l of list) {
      const a = bySet.get(l.setKey) ?? [];
      a.push(l);
      bySet.set(l.setKey, a);
    }
    const validSets = [...bySet.values()].filter((a) => a.length === 2 && a.every((l) => l.trio.every(Boolean)));
    if (!validSets.length) return { sets: 0, comps: [], builds: [], picks: [], bans: [], from: null, last: null };
    const valid = validSets.flat();
    const duos = new Map();
    const builds = new Map();
    const picks = new Map();
    const bans = new Map();
    for (const l of valid) {
      l.trio.forEach((n) => bump(picks, n, l.win));
      l.bans.filter(Boolean).forEach((n) => bump(bans, n, false));
      bump(builds, sorted(l.trio.map((n) => classOf(n))).join("|"), l.win);
      for (let a = 0; a < 3; a++)
        for (let b = a + 1; b < 3; b++) {
          const key = sorted([l.trio[a], l.trio[b]]).join("|");
          const v = bump(duos, key, l.win);
          const third = l.trio[3 - a - b];
          (v.thirds ??= new Map()).set(third, (v.thirds.get(third) ?? 0) + 1);
          if (l.date > (v.last ?? "")) v.last = l.date;
          if (ELITE.has(l.tier)) v.elite = (v.elite ?? 0) + 1;
        }
    }
    const dates = valid.map((l) => l.date).sort();
    return {
      sets: validSets.length,
      from: dates[0],
      last: dates.at(-1),
      comps: ranked(
        new Map([...duos].filter(([, v]) => v.n >= MIN_CORE)),
        TOP_COMPS
      ).map(([key, v]) => {
        const thirds = [...v.thirds].sort((a, b) => b[1] - a[1]);
        const [third, thirdN] = thirds[0];
        return { core: key.split("|"), third, coreN: v.n, coreW: v.w, trioN: thirdN, last: v.last, elite: v.elite ?? 0 };
      }),
      builds: ranked(builds, TOP_BUILDS).map(([key, v]) => ({ classes: key.split("|"), n: v.n, w: v.w })),
      picks: ranked(picks, 10).map(([k, v]) => [k, v.n, v.w]),
      bans: ranked(bans, 6).map(([k, v]) => [k, v.n]),
    };
  }

  for (const m of data.maps) {
    const all = summarize(lineups.filter((l) => l.mapId === m.id));
    if (!all.sets) continue;
    const pro = summarize(lineups.filter((l) => l.mapId === m.id && PRO_TIERS.has(l.tier)));
    // 正赛核心优先；正赛样本不足时，用资格赛里同样反复出现的核心补位。同一对核心只出现一次
    const comps = [];
    const seen = new Set();
    for (const [source, list] of [["pro", pro.comps], ["qualifier", all.comps]]) {
      for (const c of list) {
        const key = c.core.slice().sort().join("|");
        if (seen.has(key)) continue;
        seen.add(key);
        comps.push({ ...c, source });
        if (comps.length >= TOP_COMPS) break;
      }
      if (comps.length >= TOP_COMPS) break;
    }
    out[m.id] = { name: m.name, sets: all.sets, proSets: pro.sets, from: all.from, last: all.last, comps, builds: all.builds, picks: all.picks, bans: all.bans };
  }

  const dates = lineups.map((l) => l.date).filter(Boolean).sort();
  const body = {
    source: "Leafstats 收录的 2026 年荒野乱斗全球锦标赛官方赛事",
    fetchedAt: new Date().toISOString().slice(0, 10),
    from: dates[0],
    to: dates.at(-1),
    matches: done,
    sets: lineups.length / 2,
  };
  const J = JSON.stringify;
  const lines = [
    "// 由 tools/fetch-comps.mjs 生成，一般不用手改。职业比赛里每张排位地图上常一起拿的两人核心和搭配的第三人。",
    `// 来源：${body.source}，${body.from} 到 ${body.to}，${body.matches} 场比赛、${body.sets} 个 set${includesQualifiers ? "（含公开资格赛）" : "（只算决赛级）"}。`,
    "window.BP_COMPS = {",
    `  "source": ${J(body.source)},`,
    `  "fetchedAt": ${J(body.fetchedAt)},`,
    `  "from": ${J(body.from)},`,
    `  "to": ${J(body.to)},`,
    `  "matches": ${body.matches},`,
    `  "sets": ${body.sets},`,
    '  "maps": {',
  ];
  const entries = Object.entries(out);
  entries.forEach(([id, v], i) => {
    lines.push(`    ${J(id)}: { "name": ${J(v.name)}, "sets": ${v.sets}, "proSets": ${v.proSets}, "from": ${J(v.from)}, "last": ${J(v.last)},`);
    lines.push(`      "comps": [`);
    v.comps.forEach((c) => lines.push(`        { "core": ${J(c.core)}, "third": ${J(c.third)}, "coreN": ${c.coreN}, "coreW": ${c.coreW}, "trioN": ${c.trioN}, "last": ${J(c.last)}, "elite": ${c.elite}, "source": ${J(c.source)} },`));
    lines.push(`      ], "builds": [`);
    v.builds.forEach((b) => lines.push(`        { "classes": ${J(b.classes)}, "n": ${b.n}, "w": ${b.w} },`));
    lines.push(`      ], "picks": ${J(v.picks)}, "bans": ${J(v.bans)} }${i < entries.length - 1 ? "," : ""}`);
  });
  lines.push("  }", "};");
  fs.writeFileSync(path.join(ROOT, "comps.js"), lines.join("\n") + "\n", "utf8");

  for (const v of Object.values(out)) {
    console.log(`  ${v.name}：${v.sets} 个 set，核心 ${v.comps.map((c) => c.core.join("+") + "×" + c.coreN).join("  ") || "没有一起拿过 3 次以上的"}`);
  }
  const missed = data.maps.filter((m) => !out[m.id]).map((m) => m.name);
  if (missed.length) console.log(`  职业比赛没打过的排位图：${missed.join("、")}`);
  console.log(`  非排位地图的 set（已忽略）：${[...unknownMaps].length} 张`);
  if (unknownBrawlers.size) console.log(`  注意：这些英雄名对不上英雄表，含它们的阵容已跳过：${[...unknownBrawlers].join("、")}`);
  console.log(`完成：${body.matches} 场比赛、${body.sets} 个 set，用时 ${((Date.now() - t0) / 1000).toFixed(0)} 秒`);
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
