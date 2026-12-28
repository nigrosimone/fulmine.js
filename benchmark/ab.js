"use strict";

// Measures this working tree against another revision of it.
//
// The two arms run at the same time and the load alternates between them round by round, rather
// than measuring one and then the other. That is not fussiness: run `--null`, which puts the same
// code on both sides, and the per-round ratios still spread by about ten percent on a laptop that
// warms up. Anything measured as "A then B" attributes that drift to the code.
//
//   node benchmark/ab.js --against main         # the noise floor first, then the change against it
//   node benchmark/ab.js --against main --scenario routes-1000 --rounds 9
//   node benchmark/ab.js --against main --no-control   # the change alone, not a result on its own
//   node benchmark/ab.js --null                 # same code both sides, to see the noise floor
//   node benchmark/ab.js --against main --pipelining 1   # one request per connection at a time
//   node benchmark/ab.js --against main --workers 2   # two threads generating the load
//   node benchmark/ab.js --against main --socket   # a unix socket instead of a port, not on Windows
//   node benchmark/ab.js --null --node-options "--max-semi-space-size=32"   # a node flag, one arm only
//   node benchmark/ab.js --against main --shim   # both served through http.createServer(app)
//
// --node-options goes to the candidate server and to nothing else, so a run measures a node or V8
// flag the way --against measures a revision: same code both sides, one arm started differently.
// Its control is the same command without it.
//
// The figure to read is the median of the per-round ratios. If it sits inside the spread that
// --null produces on the same machine, the change did not move anything this can see. So
// --against runs that --null first, in the same sitting, and says at the end which of the two it
// was: a floor read once and quoted later is not a control, the floor moves with the machine.
//
// Requests are pipelined by default, which is not the shape of ordinary traffic but is the only
// way this measures the server. autocannon is a single JS thread and runs out before either arm
// does, so with one request in flight per connection both arms report the load generator's ceiling
// and every ratio comes back 1.00 whatever the change was worth. On a fast route pipelining is not
// always enough: --workers gives autocannon more threads, see benchmark/README.md.

const path = require("path");
const autocannon = require("autocannon");
const {
    startScenarioServer,
    waitForReady,
    stopScenarioServer,
    addWorktree,
    removeWorktree,
    generatorThreads,
    useSocketPaths
} = require("./harness.js");

const BASELINE = { id: "fulmine", label: "baseline", port: 3100 };
const CANDIDATE = { id: "fulmine", label: "candidate", port: 3101 };

// switches whose value is itself a flag, so the next argument is theirs however it starts:
// --node-options "--max-semi-space-size=32" read as two switches and dropped the value
const TAKES_A_VALUE = new Set(["node-options"]);

function parseArgs(argv) {
    const args = {};
    for (let i = 0; i < argv.length; i++) {
        const value = argv[i];
        if (!value.startsWith("--")) {
            continue;
        }
        const key = value.slice(2);
        const next = argv[i + 1];
        if (next === undefined || (next.startsWith("--") && !TAKES_A_VALUE.has(key))) {
            args[key] = true;
        } else {
            args[key] = next;
            i++;
        }
    }
    return args;
}

async function load(framework, request, run) {
    const { durationSeconds, connections, pipelining, workers } = run;
    const result = await autocannon({
        url: `http://127.0.0.1${framework.socketPath ? "" : ":" + framework.port}${request.path}`,
        // autocannon dials the socket and keeps using the url only for the request line
        socketPath: framework.socketPath,
        method: request.method,
        headers: request.headers,
        body: request.body ?? undefined,
        connections,
        pipelining,
        // one is autocannon in this process, as without the option: workers: 1 would move it to a thread
        workers: workers > 1 ? workers : undefined,
        duration: durationSeconds,
        timeout: 30
    });

    if (result.non2xx > 0 || !result.requests.average) {
        throw new Error(
            `${framework.label} answered ${result.non2xx} non-2xx out of ${result.requests.total}, ` +
                `so this round measured something other than the scenario`
        );
    }
    return result.requests.average;
}

function resolveRequest(scenario) {
    const request = scenario.request || {};
    let body = request.body ?? null;
    if (request.bodyRepeat && typeof request.bodyRepeat === "object") {
        body = String(request.bodyRepeat.char || "a").repeat(Number(request.bodyRepeat.count || 0));
    }
    return {
        method: request.method || "GET",
        path: request.path || scenario.path,
        headers: { ...(request.headers || {}) },
        body
    };
}

/**
 * Two servers, the load alternating between them, and the median of the per-round ratios.
 *
 * @param {string|null} baselineSrc the other revision's entry, or null for the working tree itself
 * @param {object} run scenarioName, request, rounds, durationSeconds, connections, pipelining, workers,
 *   nodeOptions
 * @returns {Promise<{median: number, ratios: number[]}>} ratios sorted
 */
async function measure(baselineSrc, run) {
    const { scenarioName, request, rounds, nodeOptions } = run;
    const arms = [
        { framework: BASELINE, src: baselineSrc },
        { framework: CANDIDATE, src: null }
    ];
    const started = [];

    try {
        // both servers stay up for the whole run, so neither pays a fresh warmup that the other
        // has already amortised
        for (const arm of arms) {
            const env = arm.src ? { FULMINE_SRC: arm.src, NODE_ENV: "production" } : { NODE_ENV: "production" };
            // the candidate is the arm that carries the change, so it is the one a node flag goes
            // to as well; the baseline stays the plain server it always was
            if (nodeOptions && arm.framework === CANDIDATE) {
                env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ? process.env.NODE_OPTIONS + " " : ""}${nodeOptions}`;
            }
            const handle = startScenarioServer(arm.framework, scenarioName, env);
            await waitForReady(handle.server, arm.framework, scenarioName);
            started.push(handle);
        }

        // Rounds nobody records. Whichever server is hit first is hit cold, and the difference is
        // not small: with no warmup at all the first baseline round came out 60% away from every
        // round that followed it, purely because it was the one that paid for warming up. One
        // round was not enough either, the machine was still ramping into the second.
        const WARMUP_ROUNDS = 2;
        for (let i = 0; i < WARMUP_ROUNDS; i++) {
            process.stdout.write(`warmup ${i + 1}/${WARMUP_ROUNDS} (not recorded)\n`);
            await load(BASELINE, request, run);
            await load(CANDIDATE, request, run);
        }

        const ratios = [];
        for (let round = 0; round < rounds; round++) {
            // alternate who goes first, so a warming or throttling trend does not always land on
            // the same arm
            const baselineFirst = round % 2 === 0;
            const first = baselineFirst ? BASELINE : CANDIDATE;
            const second = baselineFirst ? CANDIDATE : BASELINE;

            const firstReq = await load(first, request, run);
            const secondReq = await load(second, request, run);

            const baseline = baselineFirst ? firstReq : secondReq;
            const candidate = baselineFirst ? secondReq : firstReq;
            ratios.push(candidate / baseline);

            process.stdout.write(
                `round ${round + 1}: baseline ${Math.round(baseline)} req/s, ` +
                    `candidate ${Math.round(candidate)} req/s, ratio ${(candidate / baseline).toFixed(4)}\n`
            );
        }

        ratios.sort((a, b) => a - b);
        const median = ratios[Math.floor(ratios.length / 2)];
        process.stdout.write(
            `\nmedian candidate/baseline: ${median.toFixed(4)} (${((median - 1) * 100).toFixed(2)}%)\n` +
                `spread: ${ratios[0].toFixed(4)} .. ${ratios[ratios.length - 1].toFixed(4)}\n`
        );
        return { median, ratios };
    } finally {
        for (const handle of started) {
            await stopScenarioServer(handle.server, handle.stderrRef);
        }
    }
}

/**
 * What the change's median means next to the floor measured a minute before it.
 *
 * @param {{median: number}} change
 * @param {{ratios: number[]}} control
 * @returns {string}
 */
function verdict(change, control) {
    // how far from 1.0 the same code got against itself, whichever side: the machine's own swing
    const floor = Math.max(...control.ratios.map((ratio) => Math.abs(ratio - 1)));
    const distance = Math.abs(change.median - 1);
    const moved = `${((change.median - 1) * 100).toFixed(2)}%`;
    const swing = `${(floor * 100).toFixed(2)}% either way`;
    if (distance <= floor) {
        return `within the noise: ${moved}, and the same code moved ${swing} against itself. Not a result.`;
    }
    // nine rounds do not resolve one percent, see benchmark/README.md
    const small = distance < 0.03 ? " Under 3%: --rounds 15 before believing it." : "";
    return `moved ${moved}, more than the ${swing} the same code moved against itself.${small}`;
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const scenarioName = args.scenario || "hello-world";
    const rounds = Number(args.rounds || 7);
    const durationSeconds = Number(args.duration || 5);
    const against = args.null ? null : args.against;
    if (args["node-options"] === true) {
        throw new Error('give the flags to --node-options, as --node-options "--max-semi-space-size=32"');
    }
    const nodeOptions = args["node-options"] || null;
    // the path Bun and Deno take, for work on what the shim costs
    if (args.shim) {
        BASELINE.id = CANDIDATE.id = "fulmine-shim";
    }
    const sockets = args.socket !== undefined && args.socket !== "false";
    if (sockets) {
        useSocketPaths([BASELINE, CANDIDATE]);
    }

    if (!against && !args.null) {
        throw new Error("give a revision with --against <ref>, or --null to measure the noise floor");
    }

    const scenario = require(path.join(__dirname, "scenarios", `${scenarioName}.js`));
    const request = resolveRequest(scenario);
    // Fewer connections than run.js uses by default. That comparison wants both servers saturated;
    // this one wants the server to be the bottleneck rather than the scheduler, and piling on
    // connections here only widens what --null reports as the noise floor.
    const connections = Number(args.connections || 50);
    // Not 1, and it matters more than it looks. autocannon is one JS thread and tops out around
    // 20k requests a second on a laptop, which is below what either arm can serve, so without
    // pipelining both arms report the load generator's ceiling and every ratio comes back 1.00
    // whatever the change did. Measured on a change worth a fifth: 1.00 at pipelining 1, 1.17 at 10.
    // A scenario may refuse pipelining, in which case it is measured without and says why in its
    // own file. The command line still wins over both.
    const pipelining = Number(args.pipelining || (scenario.load && scenario.load.pipelining) || 10);

    // one by default, the right number depends on the cores of the machine: compare --null with each
    const workers = generatorThreads(args.workers, connections) ?? 1;

    let baselineSrc = null;
    if (against) {
        process.stdout.write(`Checking out ${against} beside the working tree\n`);
        baselineSrc = addWorktree(against);
    }

    const label = against ? `${against} (baseline) vs working tree (candidate)` : "working tree against itself";
    if (nodeOptions) {
        process.stdout.write(`candidate node options: ${nodeOptions}\n`);
    }
    process.stdout.write(
        `${scenario.name}: ${label}, ${rounds} rounds of ${durationSeconds}s at ${connections} connections, pipelining ${pipelining}` +
            `${workers > 1 ? `, ${workers} generator threads` : ""}${sockets ? ", over unix sockets" : ""}\n\n`
    );

    const run = { scenarioName, request, rounds, durationSeconds, connections, pipelining, workers, nodeOptions };
    try {
        if (against && !args["no-control"]) {
            process.stdout.write("control: working tree against itself, the noise floor of this sitting\n\n");
            const control = await measure(null, run);
            process.stdout.write(`\nchange: ${label}\n\n`);
            const change = await measure(baselineSrc, run);
            process.stdout.write(`\n${verdict(change, control)}\n`);
        } else {
            await measure(baselineSrc, run);
            if (args.null) {
                process.stdout.write(
                    "\nBoth arms ran the same code, so this is the noise floor. A real change has to " +
                        "move the median further than this to mean anything.\n"
                );
            }
        }
    } finally {
        if (against) {
            removeWorktree();
        }
    }
}

main().catch((error) => {
    process.stderr.write(`${error.stack || error.message}\n`);
    removeWorktree();
    process.exit(1);
});
