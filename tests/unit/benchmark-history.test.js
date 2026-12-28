// What the benchmark says moved between two runs. None of this touches a server, and all of it
// decides whether a summary reports a regression, so it is worth pinning: a comparison that reads
// a failed arm as a zero ratio, or that compares two runs no reader would consider comparable,
// makes the whole section worse than not having one.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
    machineKey,
    looseKey,
    readHistory,
    runRecordOf,
    baselineFor,
    appendRun,
    compareRuns,
    historyMarkdown,
    NOTABLE
} = require("../../benchmark/history.js");

function row(name, express, fulmine, { expressOk = true, fulmineOk = true } = {}) {
    return {
        name,
        express: { ok: expressOk, requestsPerSec: express },
        ultimate: { ok: fulmineOk, requestsPerSec: fulmine }
    };
}

function runOf(scenarios, at, commit) {
    return { at, commit, node: process.versions.node, scenarios };
}

test("the exact key extends the loose one, so a prefix finds a loose match", () => {
    assert.ok(machineKey().startsWith(`${looseKey()}-`));
    // the major node version is in both: a ratio that moved because node:http got faster is not a
    // regression here, and has been read as one before
    assert.ok(looseKey().includes(`node${process.versions.node.split(".")[0]}`));
});

test("a run records the ratio, and records nothing for a scenario an arm failed", () => {
    const record = runRecordOf([
        row("plain/hello", 10000, 25000),
        row("static/file", 5000, 5000),
        row("broken/express", 8000, 16000, { expressOk: false }),
        row("broken/fulmine", 8000, 16000, { fulmineOk: false }),
        row("broken/zero", 0, 16000)
    ]);

    assert.deepStrictEqual(Object.keys(record.scenarios).sort(), ["plain/hello", "static/file"]);
    assert.strictEqual(record.scenarios["plain/hello"].speedup, 2.5);
    assert.strictEqual(record.scenarios["plain/hello"].express, 10000);
    assert.strictEqual(record.scenarios["plain/hello"].fulmine, 25000);
    assert.strictEqual(record.scenarios["static/file"].speedup, 1);
});

test("only a move past the noise floor is marked, in either direction", () => {
    const before = runOf({
        steady: { speedup: 2, express: 100, fulmine: 200 },
        faster: { speedup: 2, express: 100, fulmine: 200 },
        slower: { speedup: 2, express: 100, fulmine: 200 },
        gone: { speedup: 2, express: 100, fulmine: 200 }
    });
    const after = runOf({
        steady: { speedup: 2 * (1 + NOTABLE / 2), express: 100, fulmine: 210 },
        faster: { speedup: 2 * (1 + NOTABLE * 2), express: 100, fulmine: 240 },
        slower: { speedup: 2 * (1 - NOTABLE * 2), express: 100, fulmine: 160 },
        fresh: { speedup: 3, express: 100, fulmine: 300 }
    });

    const { rows, added, missing } = compareRuns(before, after);
    const marked = Object.fromEntries(rows.map((entry) => [entry.name, entry.notable]));

    assert.strictEqual(marked.steady, false);
    assert.strictEqual(marked.faster, true);
    assert.strictEqual(marked.slower, true);
    // the biggest movement first, since that is the only reason to read the section
    assert.ok(Math.abs(rows[0].change) >= Math.abs(rows[rows.length - 1].change));
    assert.deepStrictEqual(added, ["fresh"]);
    assert.deepStrictEqual(missing, ["gone"]);
});

test("the baseline is this machine when there is one, and the most recent same-shape one otherwise", () => {
    const exact = "linux-x64-4c-node26-amd-epyc";
    const loose = "linux-x64-4c-node26";
    const other = "linux-x64-4c-node26-intel-xeon";
    const older = "linux-x64-4c-node26-intel-xeon-older";
    const elsewhere = "linux-x64-8c-node26-amd-epyc";

    const history = {
        [other]: [runOf({}, "2026-08-01T00:00:00.000Z", "aaaaaaa")],
        [older]: [runOf({}, "2026-08-05T00:00:00.000Z", "bbbbbbb")],
        [elsewhere]: [runOf({}, "2026-08-06T00:00:00.000Z", "ccccccc")]
    };

    // no run on this cpu yet: the most recent one on a machine of the same shape, and not the one
    // with eight cores, whose key only looks similar
    const fallback = baselineFor(history, exact, loose);
    assert.strictEqual(fallback.exact, false);
    assert.strictEqual(fallback.run.commit, "bbbbbbb");

    history[exact] = [runOf({}, "2026-07-01T00:00:00.000Z", "ddddddd")];
    const here = baselineFor(history, exact, loose);
    // an older run on this cpu beats a newer one on another: same-machine is the stronger comparison
    assert.strictEqual(here.exact, true);
    assert.strictEqual(here.run.commit, "ddddddd");

    assert.strictEqual(baselineFor({}, exact, loose), null);
});

test("the section is absent without a baseline, and says so when the baseline is another cpu", () => {
    const current = runOf({ plain: { speedup: 2.2, express: 100, fulmine: 220 } });
    const previous = runOf(
        { plain: { speedup: 2, express: 100, fulmine: 200 } },
        "2026-08-01T10:00:00.000Z",
        "aaaaaaa"
    );

    assert.strictEqual(historyMarkdown(null, current), null);
    // a baseline that shares no scenario with this run compares nothing, so it prints nothing
    assert.strictEqual(
        historyMarkdown({ run: runOf({ other: { speedup: 1 } }), exact: true, key: "k" }, current),
        null
    );

    const exact = historyMarkdown({ run: previous, exact: true, key: "k" }, current);
    assert.match(exact, /Against the last run on this machine/);
    assert.match(exact, /`aaaaaaa`/);
    assert.match(exact, /\+10\.0%/);
    assert.doesNotMatch(exact, /different cpu/);
    // 10% is the noise floor exactly, so this row is marked, and a rise is marked as a rise
    assert.match(exact, /\| plain :trophy: \|/);
    assert.doesNotMatch(exact, /plain :eyes:/);

    const loose = historyMarkdown({ run: previous, exact: false, key: "linux-x64-4c-node26-something" }, current);
    assert.match(loose, /a machine of the same shape/);
    assert.match(loose, /different cpu/);
});

test("against another cpu the change is shown and no row is marked", () => {
    const before = {};
    const after = {};
    for (let i = 0; i < 12; i++) {
        before[`flat${i}`] = after[`flat${i}`] = { speedup: 2, express: 100, fulmine: 200 };
    }
    before.fell = { speedup: 2, express: 100, fulmine: 200 };
    after.fell = { speedup: 1.4, express: 100, fulmine: 140 };
    before.rose = { speedup: 2, express: 100, fulmine: 200 };
    after.rose = { speedup: 2.8, express: 100, fulmine: 280 };
    // five runs, the window the move of the whole table is measured against
    const runs = Array.from({ length: 5 }, () => runOf(before));
    const baseline = { run: runs[4], runs, key: "linux-x64-4c-node26-something" };

    // the same numbers on one cpu are marked, or the rest of this test would prove nothing
    const here = historyMarkdown({ ...baseline, exact: true }, runOf(after));
    assert.match(here, /\| fell :eyes: \|/);
    assert.match(here, /\| rose :trophy: \|/);

    const elsewhere = historyMarkdown({ ...baseline, exact: false }, runOf(after));
    assert.doesNotMatch(elsewhere, /:eyes:|:trophy:/);
    assert.match(elsewhere, /\| fell \| 2\.00x \| 1\.40x \| -30\.0% \|/);
    assert.match(elsewhere, /no row is marked/);

    // every row down at once: the other cpu explains it, and there is no flagged row to send to ab.js
    const slower = Object.fromEntries(
        Object.keys(before).map((name) => [name, { speedup: 1.4, express: 100, fulmine: 140 }])
    );
    assert.match(historyMarkdown({ ...baseline, exact: true }, runOf(slower)), /The whole table sits/);
    assert.doesNotMatch(historyMarkdown({ ...baseline, exact: false }, runOf(slower)), /The whole table sits/);
});

test("history survives a missing file, and keeps a bounded number of runs per machine", () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fulmine-history-")), "benchmark_history.json");
    const key = "linux-x64-4c-node26-cpu";

    // a first run, or an artifact that expired, is not a reason to fail a benchmark
    assert.deepStrictEqual(readHistory(file), {});
    fs.writeFileSync(file, "not json at all", "utf8");
    assert.deepStrictEqual(readHistory(file), {});

    /** @type {Record<string, any[]>} */
    let history = {};
    for (let index = 0; index < 25; index++) {
        appendRun(
            file,
            history,
            key,
            runOf({}, `2026-08-01T00:00:${String(index).padStart(2, "0")}.000Z`, `c${index}`)
        );
        history = readHistory(file);
    }

    assert.strictEqual(history[key].length, 20);
    assert.strictEqual(history[key][0].commit, "c5");
    assert.strictEqual(history[key][19].commit, "c24");

    fs.rmSync(path.dirname(file), { recursive: true, force: true });
});

test("a ratio that fell is marked for a look, one that rose is marked as a win", () => {
    const previous = runOf({
        fell: { speedup: 2, express: 100, fulmine: 200 },
        rose: { speedup: 2, express: 100, fulmine: 200 },
        weather: { speedup: 2, express: 100, fulmine: 200 }
    });
    const current = runOf({
        fell: { speedup: 1.7, express: 100, fulmine: 170 },
        rose: { speedup: 2.4, express: 100, fulmine: 240 },
        weather: { speedup: 2.1, express: 100, fulmine: 210 }
    });

    const out = historyMarkdown({ run: previous, exact: true, key: "k" }, current);
    assert.match(out, /\| fell :eyes: \|/);
    assert.match(out, /\| rose :trophy: \|/);
    // under the noise floor, so neither: a table of a dozen ratios always has one of these
    assert.match(out, /\| weather \|/);
});

test("with a window, a move the recent runs have already seen is not marked", () => {
    // five runs that wandered between 1.8 and 2.3 on the same code: that band is this row's own
    // weather, and a sixth run inside it is not news however far it sits from the fifth
    const wander = [1.8, 2.3, 2.0, 2.2, 1.9];
    const windowRuns = wander.map((speedup, index) =>
        runOf({ jumpy: { speedup, express: 100, fulmine: speedup * 100 } }, `2026-08-0${index + 1}T00:00:00.000Z`)
    );
    const previous = windowRuns[windowRuns.length - 1];

    // +15.8% against the last run, and inside the band: the flat floor used to flag this
    const inside = runOf({ jumpy: { speedup: 2.2, express: 100, fulmine: 220 } });
    let { rows } = compareRuns(previous, inside, windowRuns);
    assert.strictEqual(rows[0].notable, false);

    // outside the band and past the floor from the median: real news
    const outside = runOf({ jumpy: { speedup: 2.6, express: 100, fulmine: 260 } });
    ({ rows } = compareRuns(previous, outside, windowRuns));
    assert.strictEqual(rows[0].notable, true);

    // outside the band but within the floor of the median: a band this tight proves nothing
    const tightWindow = [2.0, 2.01, 2.02].map((speedup, index) =>
        runOf({ jumpy: { speedup, express: 100, fulmine: speedup * 100 } }, `2026-08-0${index + 1}T00:00:00.000Z`)
    );
    const nudge = runOf({ jumpy: { speedup: 2.1, express: 100, fulmine: 210 } });
    ({ rows } = compareRuns(tightWindow[2], nudge, tightWindow));
    assert.strictEqual(rows[0].notable, false);
});

function steadyWindow(names, speedup = 2) {
    return Array.from({ length: 5 }, (unused, index) =>
        runOf(
            Object.fromEntries(names.map((name) => [name, { speedup, express: 100, fulmine: speedup * 100 }])),
            `2026-08-0${index + 1}T00:00:00.000Z`
        )
    );
}

test("a small shift the whole table shares is divided out before any row is judged", () => {
    // the recorded 5f5fc98 shape: a table median a few percent down because the runner's session
    // capped the fast arm lower, two rows reading -11% raw that the shift explains, and one row
    // that moved further than the table did. Only the last one is news.
    const names = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l"];
    const windowRuns = steadyWindow(names);
    const scenarios = Object.fromEntries(names.map((name) => [name, { speedup: 1.92, express: 100, fulmine: 192 }]));
    scenarios.j = { speedup: 1.78, express: 100, fulmine: 178 };
    scenarios.k = { speedup: 1.78, express: 100, fulmine: 178 };
    scenarios.l = { speedup: 1.5, express: 100, fulmine: 150 };

    const { rows, shift } = compareRuns(windowRuns[4], runOf(scenarios), windowRuns);
    const marked = Object.fromEntries(rows.map((entry) => [entry.name, entry.notable]));

    assert.ok(Math.abs(shift - 0.96) < 1e-9);
    // -11% raw, -7% once the table's own -4% is divided out: the flat floor used to flag these
    assert.strictEqual(marked.j, false);
    assert.strictEqual(marked.k, false);
    assert.strictEqual(marked.l, true);
});

test("a table-wide move past the floor is not divided out, it could be the code", () => {
    // every scenario down 30% at once: a change on a path every request pays has exactly this
    // shape, so nothing is divided, every row flags, and the section says an A/B must decide
    const names = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"];
    const windowRuns = steadyWindow(names);
    const scenarios = Object.fromEntries(names.map((name) => [name, { speedup: 1.4, express: 100, fulmine: 140 }]));

    const { rows, shift, tableMove } = compareRuns(windowRuns[4], runOf(scenarios), windowRuns);
    assert.strictEqual(shift, 1);
    assert.ok(Math.abs(tableMove - 0.7) < 1e-9);
    for (const entry of rows) {
        assert.strictEqual(entry.notable, true);
    }

    const out = historyMarkdown({ run: windowRuns[4], runs: windowRuns, exact: true, key: "k" }, runOf(scenarios));
    assert.match(out, /cannot tell them apart/);
});

test("a row seen in a single window run is judged by the flat floor, not by the shift", () => {
    // ten rows carry a -9.5% session shift; one scenario exists only in the previous run and did
    // not move at all. Dividing it by the shift would read the unmoved row as +10% and flag it.
    const names = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"];
    const windowRuns = steadyWindow(names);
    windowRuns[4].scenarios.fresh = { speedup: 2, express: 100, fulmine: 200 };
    const scenarios = Object.fromEntries(names.map((name) => [name, { speedup: 1.81, express: 100, fulmine: 181 }]));
    scenarios.fresh = { speedup: 2, express: 100, fulmine: 200 };

    const { rows } = compareRuns(windowRuns[4], runOf(scenarios), windowRuns);
    const marked = Object.fromEntries(rows.map((entry) => [entry.name, entry.notable]));
    assert.strictEqual(marked.fresh, false);
    assert.strictEqual(marked.a, false);
});

// the 5.15.1 run, row for row, which is the recorded case of the ratio moving without the code:
// express rose 6 to 10% on the routing rows while fulmine sat against the load generator's
// ceiling, and four rows were flagged down where a profile read the code as flat or faster
const RUN_5_15_1 = {
    "connections/high-concurrency": [3.3, 13452, 43764, 3.5, 13471, 47150],
    "engines/art": [3.48, 10495, 37256, 3.72, 10153, 38054],
    "middlewares/body-json-4kb": [3.61, 9633, 34684, 3.96, 10167, 41428],
    "middlewares/body-json-echo": [3.86, 10337, 39990, 4.26, 10509, 44430],
    "middlewares/body-urlencoded": [4.05, 10118, 40218, 4.7, 9400, 44536],
    "middlewares/express-static": [2.05, 2355, 4855, 2.03, 2463, 5016],
    "middlewares/express-static-small": [4.3, 6860, 29562, 4.82, 6982, 33912],
    "middlewares/realistic-stack": [2.97, 9030, 27125, 3.45, 9779, 33574],
    "routing/api-endpoint": [4.29, 10707, 45594, 3.89, 10886, 43016],
    "routing/api-mixed": [3.58, 12412, 44908, 3.17, 13610, 42362],
    "routing/fallback-scan": [4.36, 7123, 31717, 6.23, 6971, 43352],
    "routing/hello-world": [2.79, 14598, 40767, 2.4, 15960, 38376],
    "routing/json-list": [3.34, 8815, 28343, 3.23, 9554, 30301],
    "routing/middlewares-100": [2.05, 18893, 38750, 2.28, 19384, 44494],
    "routing/nested-routers": [3.03, 14036, 41858, 2.93, 13834, 41366],
    "routing/query-string": [3.79, 12502, 44584, 3.25, 13339, 41826],
    "routing/router-mounted-params": [7.13, 6317, 45438, 7.21, 6153, 44340],
    "routing/routes-1000": [9.72, 4749, 46230, 9.26, 4819, 44350],
    "routing/routes-1000-params": [10.08, 4661, 46960, 9.65, 4704, 45632]
};

function armOf(index) {
    return Object.fromEntries(
        Object.entries(RUN_5_15_1).map(([name, cells]) => [
            name,
            { speedup: cells[index], express: cells[index + 1], fulmine: cells[index + 2] }
        ])
    );
}

test("a ratio that moved because the other arm did is not marked: only fulmine's own move counts", () => {
    const previous = runOf(armOf(0));
    const current = runOf(armOf(3));
    const { rows } = compareRuns(previous, current);
    const marked = Object.fromEntries(rows.map((entry) => [entry.name, entry.notable]));

    // fulmine is against the generator's ceiling on these four, so its req/sec fell by the same
    // 6% the whole table's fast arm fell: what moved is express, which rose 2 to 10%
    assert.strictEqual(marked["routing/hello-world"], false);
    assert.strictEqual(marked["routing/api-mixed"], false);
    assert.strictEqual(marked["routing/api-endpoint"], false);
    assert.strictEqual(marked["routing/query-string"], false);
    // and the rows where fulmine itself moved are still news: +37% and +24% on its own arm
    assert.strictEqual(marked["routing/fallback-scan"], true);
    assert.strictEqual(marked["middlewares/realistic-stack"], true);
});

test("a real fall is still marked when fulmine's own arm fell", () => {
    // the same table with the four flagged rows given a fulmine arm that really dropped, express
    // held still: without that the check could never fail and would be worse than no check
    const current = armOf(3);
    for (const name of ["routing/hello-world", "routing/api-mixed", "routing/api-endpoint", "routing/query-string"]) {
        const then = RUN_5_15_1[name];
        current[name] = { speedup: then[0] * 0.75, express: then[1], fulmine: Math.round(then[2] * 0.75) };
    }

    const { rows } = compareRuns(runOf(armOf(0)), runOf(current));
    const marked = Object.fromEntries(rows.map((entry) => [entry.name, entry.notable]));
    assert.strictEqual(marked["routing/hello-world"], true);
    assert.strictEqual(marked["routing/api-mixed"], true);
    assert.strictEqual(marked["routing/api-endpoint"], true);
    assert.strictEqual(marked["routing/query-string"], true);
});

test("the record keeps the round median and its spread when the run measured in rounds", () => {
    // the median of the rounds is not the quotient of the two averages, and the spread is what
    // lets a later reader tell a stable measurement from one that straddled two levels
    const record = runRecordOf([{ ...row("paired", 100, 200), speedup: 2.1, roundRatios: [1.9, 2.1, 2.3] }]);
    assert.strictEqual(record.scenarios.paired.speedup, 2.1);
    assert.deepStrictEqual(record.scenarios.paired.spread, [1.9, 2.3]);
});

test("a bound row is never marked, its ratio cannot really move", () => {
    const previous = runOf({ ceiling: { speedup: 1.09, express: 1000, fulmine: 1090, bound: true } });
    const current = runOf({ ceiling: { speedup: 0.92, express: 1000, fulmine: 920, bound: true } });

    const { rows } = compareRuns(previous, current);
    assert.strictEqual(rows[0].notable, false);
    assert.strictEqual(rows[0].bound, true);
});

test("the record carries the bound mark, and the baseline carries the recent window", () => {
    const record = runRecordOf([
        { ...row("free", 100, 200) },
        { ...row("capped", 1000, 1020), bound: { by: "utf8+JSON.parse", ceiling: 1.02 } }
    ]);
    assert.strictEqual(record.scenarios.free.bound, undefined);
    assert.strictEqual(record.scenarios.capped.bound, true);

    const key = "linux-x64-4c-node26-cpu";
    const history = {
        [key]: Array.from({ length: 8 }, (unused, index) =>
            runOf({}, `2026-08-0${index + 1}T00:00:00.000Z`, `c${index}`)
        )
    };
    const baseline = baselineFor(history, key, "linux-x64-4c-node26");
    // the window is the tail of the kept runs, and the run column stays the very last one
    assert.strictEqual(baseline.runs.length, 5);
    assert.strictEqual(baseline.runs[4], baseline.run);
});
