// Refreshes the HttpArena snapshot charted on the home page: npm run arena --prefix site
// The composite is read from the board the arena renders itself, it is never recomputed here.
import { writeFile } from "node:fs/promises";

const board = "https://http-arena.com/";

async function get(path) {
    const response = await fetch(new URL(path, board));
    if (!response.ok) throw new Error(`${response.url}: ${response.status}`);
    return response;
}

const [html, data] = await Promise.all([get("/").then((r) => r.text()), get("/data.json").then((r) => r.json())]);

const date = html.match(/Results updated <time datetime="(\d{4}-\d{2}-\d{2})"/)?.[1];
if (!date || !data.rounds?.name || !data.current?.cpu) throw new Error("Missing HttpArena round metadata");

// Metadata is keyed by the displayed name, which can differ from the lowercase URL slug.
// The board includes tuned entries too, while the default view and the badges use standard ones.
const rows = [];
const ranked = [];
const cell =
    /<tr><td class="n[^"]*">\d+<\/td><td><a href="\/frameworks\/([^/]+)\/">([^<]*)<\/a><\/td><td class="sb-lang">([^<]*)<\/td><td class="n">(\d+)<\/td>/g;
for (const [, slug, name, lang, score] of html.matchAll(cell)) {
    const meta = data.meta[name];
    if (!meta?.mode) throw new Error(`Missing HttpArena configuration for ${name}`);
    if (lang === "JS" || lang === "TS") ranked.push({ slug, name, score: Number(score), meta });
    if (meta.mode === "standard") rows.push({ slug, lang, score: Number(score) });
}
rows.sort((a, b) => b.score - a.score);
rows.forEach((row, i) => (row.rank = i + 1));

const us = rows.find((row) => row.slug === "fulmine.js");
if (rows.length < 50 || !us || !["express", "fastify"].every((slug) => rows.some((row) => row.slug === slug))) {
    throw new Error(`Incomplete HttpArena board (${rows.length} standard entries)`);
}
const js = rows.filter((row) => row.lang === us.lang);
// the rank in the chart's JavaScript view, which counts TypeScript too
rows.filter((row) => row.lang === "JS" || row.lang === "TS").forEach((row, i) => (row.jsRank = i + 1));

// The home page compares with the JavaScript and TypeScript framework on the board, tuned entries too,
// since some have no other. One with several entries (hono-bun and hono-node) is its best composite.
// Bun is left out: its entry is the runtime's own server, not a framework. MoroJS is left out by choice,
// the rankings on the performance page still list it.
const excluded = ["bun", "morojs"];
const names = {
    elysia: "Elysia",
    express: "Express",
    fastify: "Fastify",
    h3: "H3",
    hono: "Hono",
    "hyper-express": "HyperExpress",
    koa: "Koa",
    nestjs: "NestJS",
    nifra: "Nifra",
    spliffy: "Spliffy",
    "ultimate-express": "Ultimate Express"
};
const best = new Map();
for (const entry of ranked.sort((a, b) => b.score - a.score)) {
    const framework = entry.slug.replace(/^node-|-(?:bun|node|deno|uws|tuned)$/g, "");
    if (excluded.includes(framework) || framework.startsWith("fulmine.js") || best.has(framework)) continue;
    best.set(framework, entry);
}
const rivals = [...best].map(([framework, { slug, name, meta }]) => ({
    slug,
    entry: name,
    name: names[framework] ?? framework,
    // the board names Bun's engine either way
    bun: meta.engine === "bun" || meta.engine === "jsc",
    tuned: meta.mode === "tuned"
}));

function convert(value, scales) {
    const match = /^(\d+(?:\.\d+)?)\s*([a-zA-Z]+)$/.exec(value);
    const result = match && Number(match[1]) * scales[match[2]];
    if (!Number.isFinite(result) || result <= 0) throw new Error(`Unexpected HttpArena measurement: ${value}`);
    return result;
}

// Compare uncapped HTTP/1.1 workloads at matching concurrency, including both compressed JSON runs.
const workloads = [
    ["baseline", "Baseline", 4096],
    ["limited-conn", "Short-lived", 4096],
    ["async", "Async delay", 32000],
    ["json-comp", "Compressed JSON", 4096],
    ["json-comp", "Compressed JSON", 16384],
    ["json-tls", "JSON over TLS", 4096],
    ["static-tls", "Static files over TLS", 1024]
];
// Most frameworks subscribe to fewer profiles than Express: a workload one does not run is null for it.
const profiles = workloads.map(([slug, label, connections]) => {
    const key = `${slug}-${connections}`;
    const metrics = (name, required = true) => {
        const run = data.results[key]?.find((entry) => entry.fw === name);
        if (!run && !required) return null;
        if (!Number.isSafeInteger(run?.rps) || run.rps <= 0) throw new Error(`Missing result for ${name} in ${key}`);
        return {
            rps: run.rps,
            p99: convert(run.p99_latency, { us: 0.001, ms: 1, s: 1000 }),
            memory: convert(run.memory, { MiB: 1 / 1024, GiB: 1 })
        };
    };
    return {
        slug,
        label,
        connections,
        fulmine: metrics("fulmine.js"),
        rivals: Object.fromEntries(rivals.map(({ slug, entry }) => [slug, metrics(entry, slug === "express")]))
    };
});

const snapshot = {
    date,
    round: data.rounds.name,
    cpu: data.current.cpu,
    total: rows.length,
    rank: us.rank,
    jsRank: js.indexOf(us) + 1,
    jsTotal: js.length,
    rivals: rivals.map(({ entry: _entry, ...rival }) => rival),
    profiles,
    rows
};
await writeFile(new URL(".vitepress/theme/arena.json", import.meta.url), JSON.stringify(snapshot, null, 4) + "\n");
console.log(`fulmine.js #${snapshot.rank} of ${snapshot.total}, #${snapshot.jsRank} of ${snapshot.jsTotal} in JS`);
