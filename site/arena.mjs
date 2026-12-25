// Refreshes the HttpArena snapshot charted on the home page: npm run arena --prefix site
// The composite is read from the board the arena renders itself, it is never recomputed here.
// The same run writes the ratios to Express quoted in the pages below, between the <!--arena:KEY-->
// markers, and the one in package.json. KEY is a workload slug, "best" or "date".
import { readFile, writeFile } from "node:fs/promises";

const PAGES = ["../README.md", "../docs/why.md", "../docs/performance.md"];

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

// The home page compares with the well-known frameworks that run on Node.js: the ones the board calls
// flagship, its tier for production-proven, and not emerging or experimental. One with several entries
// (hapi and hapi-tuned) is its best composite, tuned or not.
const names = {
    express: "Express",
    fastify: "Fastify",
    h3: "H3",
    hono: "Hono",
    koa: "Koa",
    nestjs: "NestJS"
};
const best = new Map();
for (const entry of ranked.sort((a, b) => b.score - a.score)) {
    if (entry.meta.type !== "flagship") continue;
    // the board names Bun's engine either way
    if (entry.meta.engine === "bun" || entry.meta.engine === "jsc") continue;
    const framework = entry.slug.replace(/^node-|-(?:bun|node|deno|uws|tuned)$/g, "");
    if (framework.startsWith("fulmine.js") || best.has(framework)) continue;
    best.set(framework, entry);
}
const rivals = [...best].map(([framework, { slug, name, meta }]) => ({
    slug,
    entry: name,
    name: names[framework] ?? framework,
    tuned: meta.mode === "tuned"
}));

function convert(value, scales) {
    const match = /^(\d+(?:\.\d+)?)\s*([a-zA-Z]+)$/.exec(value);
    const result = match && Number(match[1]) * scales[match[2]];
    if (!Number.isFinite(result) || result <= 0) throw new Error(`Unexpected HttpArena measurement: ${value}`);
    return result;
}

// Compare uncapped HTTP/1.1 workloads at matching concurrency, including both compressed JSON runs.
// The home page shows them in this order, the widest gap to Express first.
const workloads = [
    ["static-tls", "Static files over TLS", 1024],
    ["json-comp", "Compressed JSON", 4096],
    ["json-comp", "Compressed JSON", 16384],
    ["limited-conn", "Short-lived", 4096],
    ["async", "Async delay", 32000],
    ["baseline", "Baseline", 4096],
    ["json-tls", "JSON over TLS", 4096]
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

// the highest ratio to Express, rounded down: it is the one the titles quote, as "up to"
const bestRatio = Math.floor(
    Math.max(...profiles.map(({ fulmine, rivals: { express } }) => fulmine.rps / express.rps))
);

const snapshot = {
    date,
    round: data.rounds.name,
    cpu: data.current.cpu,
    total: rows.length,
    rank: us.rank,
    jsRank: js.indexOf(us) + 1,
    jsTotal: js.length,
    best: bestRatio,
    rivals: rivals.map(({ entry: _entry, ...rival }) => rival),
    profiles,
    rows
};
await writeFile(new URL(".vitepress/theme/arena.json", import.meta.url), JSON.stringify(snapshot, null, 4) + "\n");
// a workload with two connection counts is quoted at the first one, as the chart shows it
/** @type {Record<string, string>} */
const quoted = {
    best: `${bestRatio}x`,
    date: new Date(date).toLocaleDateString("en-GB", { dateStyle: "long", timeZone: "UTC" })
};
for (const { slug, fulmine, rivals: others } of profiles) {
    quoted[slug] ??= `${(fulmine.rps / others.express.rps).toFixed(1)}x`;
}
for (const page of PAGES) {
    const url = new URL(page, import.meta.url);
    const text = await readFile(url, "utf8");
    const out = text.replace(/<!--arena:([\w-]+)-->[^<]*<!--\/arena-->/g, (marker, key) => {
        if (!quoted[key]) throw new Error(`${page}: no HttpArena figure for ${key}`);
        return `<!--arena:${key}-->${quoted[key]}<!--/arena-->`;
    });
    if (out !== text) await writeFile(url, out);
}
const pkgUrl = new URL("../package.json", import.meta.url);
const pkg = await readFile(pkgUrl, "utf8");
await writeFile(
    pkgUrl,
    pkg.replace(/("description": "[^"]*?)[\d.]+x Express on HttpArena/, `$1${quoted.best} Express on HttpArena`)
);
console.log(`fulmine.js #${snapshot.rank} of ${snapshot.total}, #${snapshot.jsRank} of ${snapshot.jsTotal} in JS`);
