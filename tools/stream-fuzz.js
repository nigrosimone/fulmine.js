/*
Copyright 2026 Nigro Simone

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
*/

// req and res used as node streams: write, cork, flushHeaders, pipe and end in any order and at any
// distance in time, over a body read in any way. The other fuzzers draw applications, and their
// handlers answer in one or two known ways. Raw sockets, and a second request down the same
// connection: an answer that never ends, or that leaves bytes behind, shows there. The events of
// the response and the callbacks are compared too.
//
//   node tools/stream-fuzz.js [--rounds 1000] [--seed 12345 --rounds 1] [--keep-going] [--shim]

"use strict";

const http = require("http");
const net = require("net");
const path = require("path");
const { Readable, pipeline } = require("stream");

const realExpress = require("express");
const npmCompression = require("compression");
const fulmine = require(path.join(__dirname, "..", "src", "index.js"));

// how long an answer may take before it counts as one that never ends
const HANG = 3000;
// findings shrunk and printed with --keep-going
const SHOWN = 12;
// programs in flight together: most of a program is waiting
const TOGETHER = 12;

/** @param {number} seed @returns {() => number} the same sequence for the same seed */
function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const CHUNKS = {
    empty: "",
    small: "abc",
    unicode: "caff\u00e8 \u20ac",
    // over the 4 KB that go to uWS without waiting for the end of the turn
    large: "l".repeat(6000),
    // more than a socket takes at once from a client that does not read
    huge: "h".repeat(6 * 1024 * 1024)
};

const READS = ["none", "resume", "data", "iterate", "late", "pause", "readable", "echo", "pipeline"];
const GAPS = ["sync", "sync", "tick", "immediate", "timer"];

/** One request and what the handler does with it, all of it plain data so it can be shrunk. */
function drawPlan(rng) {
    const pick = (list) => list[Math.floor(rng() * list.length)];
    const chance = (p) => rng() < p;

    const method = pick(["GET", "GET", "GET", "HEAD", "POST", "POST"]);
    const slow = chance(0.03);
    const chunk = () => (slow && chance(0.6) ? "huge" : pick(["small", "small", "large", "unicode", "empty"]));

    const plan = {
        method,
        status: chance(0.25) ? pick([201, 204, 205, 304, 404]) : 200,
        body: method === "POST" ? { size: pick([0, 5, 5000, 70000]), chunked: chance(0.4), cut: chance(0.5) } : null,
        read: method === "POST" ? pick(READS) : "none",
        // without listeners the response finishes down a shorter path
        listeners: chance(0.8),
        compression: chance(0.15),
        // a client that reads nothing for a while
        slow,
        before: pick(GAPS),
        length: false,
        steps: /** @type {{op: string, chunk: string, gap: string}[]} */ ([]),
        last: pick(["end", "end", "endData", "endBuffer", "endCallback", "endTwice", "pipe", "pipelineOut"]),
        lastChunk: chunk()
    };
    let headOut = false;
    for (let i = Math.floor(rng() * 5); i > 0; i--) {
        let op = pick([
            "write",
            "write",
            "buffer",
            "latin1",
            "callback",
            "flushHeaders",
            "cork",
            "corked",
            "writeHead"
        ]);
        // a head written twice throws on both, and says nothing
        if (op === "writeHead" && headOut) op = "write";
        if (op !== "cork") headOut = true;
        plan.steps.push({ op, chunk: chunk(), gap: pick(GAPS) });
    }
    if (plan.read === "echo" || plan.read === "pipeline") {
        plan.last = "none";
    } else {
        // compression takes the length away, and what is left of it is not the same on the two arms
        plan.length = !plan.compression && chance(0.3);
    }
    return plan;
}

/** What the program writes, for the Content-Length it declares. */
function bytesOf(plan) {
    let bytes = 0;
    for (const step of plan.steps) {
        if (step.op === "latin1") bytes += Buffer.byteLength(CHUNKS[step.chunk], "latin1");
        else if (["write", "buffer", "callback", "corked"].includes(step.op))
            bytes += Buffer.byteLength(CHUNKS[step.chunk]);
    }
    if (plan.last !== "end" && plan.last !== "none") bytes += Buffer.byteLength(CHUNKS[plan.lastChunk]);
    return bytes;
}

/** @param {string} gap @returns {Promise<void>|null} null to go on in the same turn */
function pass(gap) {
    if (gap === "sync") return null;
    return new Promise((resolve) => {
        if (gap === "tick") process.nextTick(resolve);
        else if (gap === "immediate") setImmediate(resolve);
        else setTimeout(resolve, 1);
    });
}

/** Reads the request body the way the plan says, and answers with its size, or -1 when nobody read it. */
async function readBody(how, req) {
    let size = 0;
    switch (how) {
        case "resume":
            req.resume();
            return -1;
        case "data":
            return new Promise((resolve) => {
                req.on("data", (chunk) => (size += chunk.length));
                req.on("end", () => resolve(size));
            });
        case "late":
            await new Promise((resolve) => setTimeout(resolve, 3));
            for await (const chunk of req) size += chunk.length;
            return size;
        case "iterate":
            for await (const chunk of req) size += chunk.length;
            return size;
        case "pause":
            return new Promise((resolve) => {
                req.on("data", (chunk) => {
                    size += chunk.length;
                    req.pause();
                    setImmediate(() => req.resume());
                });
                req.on("end", () => resolve(size));
            });
        case "readable":
            return new Promise((resolve) => {
                req.on("readable", () => {
                    let chunk;
                    while ((chunk = req.read()) !== null) size += chunk.length;
                });
                req.on("end", () => resolve(size));
            });
        default:
            return -1;
    }
}

/**
 * Runs the plan on one request.
 *
 * @param {any} plan
 * @param {any} req
 * @param {any} res
 * @param {string[]} log what happened, in the words the two arms are compared on
 */
async function play(plan, req, res, log) {
    if (plan.listeners) {
        res.on("finish", () => log.push("finish"));
        res.on("close", () => log.push("close"));
        res.on("error", (err) => log.push("error " + (err.code || err.message)));
    }
    // our compression has the whole answer done inside end(), npm's gets there later
    const state = (after) =>
        log.push(
            `${after}: headersSent ${res.headersSent}` +
                (plan.compression ? "" : `, writableEnded ${res.writableEnded}`)
        );
    // the npm package calls no callback of write() and end(), ours does
    const called = (what) => {
        if (!plan.compression) log.push(what);
    };
    const last = CHUNKS[plan.lastChunk];
    const source = () => Readable.from(last === "" ? [] : [Buffer.from(last)]);
    const piped = (err) => log.push("pipeline " + (err ? err.code : "done"));

    try {
        res.statusCode = plan.status;
        res.setHeader("Content-Type", "text/plain");
        res.setHeader("X-Set", "1");
        if (plan.length) res.setHeader("Content-Length", String(bytesOf(plan)));

        let wait = pass(plan.before);
        if (wait) await wait;
        const size = await (plan.read === "none" ? -1 : readBody(plan.read, req));
        if (size >= 0) log.push(`read ${size}, complete ${req.complete}, readableEnded ${req.readableEnded}`);

        for (const [i, step] of plan.steps.entries()) {
            const chunk = CHUNKS[step.chunk];
            if (step.op === "write") res.write(chunk);
            else if (step.op === "buffer") res.write(Buffer.from(chunk));
            else if (step.op === "latin1") res.write(chunk, "latin1");
            else if (step.op === "callback") res.write(chunk, () => called(`written ${i}`));
            else if (step.op === "flushHeaders") res.flushHeaders();
            else if (step.op === "writeHead") res.writeHead(plan.status, { "X-Head": "2" });
            else {
                res.cork();
                if (step.op === "corked") {
                    res.write(chunk);
                    res.uncork();
                } else {
                    // as node's documentation writes it. One uncork() for each cork(): one too many and
                    // node's own response never ends
                    process.nextTick(() => res.uncork());
                }
            }
            state(`${i} ${step.op}`);
            wait = pass(step.gap);
            if (wait) await wait;
        }

        if (plan.read === "echo") req.pipe(res);
        else if (plan.read === "pipeline") pipeline(req, res, piped);
        else if (plan.last === "end") res.end();
        else if (plan.last === "endData") res.end(last);
        else if (plan.last === "endBuffer") res.end(Buffer.from(last));
        else if (plan.last === "endCallback") res.end(last, () => called("ended"));
        else if (plan.last === "pipe") source().pipe(res);
        else if (plan.last === "pipelineOut") pipeline(source(), res, piped);
        else {
            res.end(last);
            res.end(() => called("ended again"));
        }
        state("last");
    } catch (err) {
        log.push("threw " + (err.code || err.message));
        if (!res.writableEnded) res.end();
    }
}

/** An arm: the application, listening, and what the programs logged on it. */
async function listen(factory, compression, plans, throughNode) {
    /** @type {Map<string, string[]>} */
    const logs = new Map();
    const app = factory();
    app.set("etag", false);
    const run = (req, res) => {
        /** @type {string[]} */
        const log = [];
        logs.set(req.params.id, log);
        play(plans.get(req.params.id), req, res, log);
    };
    app.get("/after", (req, res) => res.type("txt").send("after"));
    app.all("/plain/:id", run);
    app.all("/compressed/:id", compression({ threshold: 0 }), run);

    if (throughNode) {
        const server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, () => resolve(undefined)));
        return { port: server.address().port, logs };
    }
    await new Promise((resolve) => app.listen(0, resolve));
    return { port: app.address().port, logs };
}

// what differs by design, tests/helpers.js has the reasons. date and the connection's own are node's
const IGNORED = new Set(["x-powered-by", "content-length", "transfer-encoding", "date", "keep-alive", "connection"]);

/**
 * One answer off the bytes read so far, or how many bytes it takes to go on: a body of megabytes
 * read again at every packet held the loop for seconds, and answers looked like hangs.
 *
 * @param {Buffer} bytes
 * @param {string} method
 * @returns {any}
 */
function parseAnswer(bytes, method) {
    const headEnd = bytes.indexOf("\r\n\r\n");
    if (headEnd === -1) return { needs: bytes.length + 1 };
    const [statusLine, ...lines] = bytes.toString("latin1", 0, headEnd).split("\r\n");
    const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(statusLine)?.[1]);
    if (!status) return { garbage: statusLine.slice(0, 40) };

    /** @type {Record<string, string>} */
    const headers = {};
    for (const line of lines) {
        const colon = line.indexOf(":");
        const name = line.slice(0, colon).toLowerCase();
        headers[name] = (name in headers ? headers[name] + ", " : "") + line.slice(colon + 1).trim();
    }
    const shown = Object.keys(headers)
        .filter((name) => !IGNORED.has(name))
        .sort()
        .map((name) => `${name}: ${headers[name]}`)
        .join(" | ");
    let at = headEnd + 4;
    const answer = (body, endless) => ({
        status,
        shown,
        body,
        endless,
        rest: bytes.subarray(at),
        encoding: headers["content-encoding"]
    });

    if (method === "HEAD" || status === 204 || status === 304) return answer(Buffer.alloc(0), false);
    if (/chunked/i.test(headers["transfer-encoding"] ?? "")) {
        const pieces = [];
        for (;;) {
            const lineEnd = bytes.indexOf("\r\n", at);
            if (lineEnd === -1) return { needs: bytes.length + 1 };
            const size = parseInt(bytes.toString("latin1", at, lineEnd), 16);
            if (Number.isNaN(size)) return { garbage: "chunk size " + bytes.toString("latin1", at, lineEnd) };
            if (bytes.length < lineEnd + 2 + size + 2) return { needs: lineEnd + 2 + size + 2 };
            pieces.push(bytes.subarray(lineEnd + 2, lineEnd + 2 + size));
            at = lineEnd + 2 + size + 2;
            if (size === 0) return answer(Buffer.concat(pieces), false);
        }
    }
    if ("content-length" in headers) {
        const size = Number(headers["content-length"]);
        if (bytes.length < at + size) return { needs: at + size };
        at += size;
        return answer(bytes.subarray(at - size, at), false);
    }
    // no framing: the body goes on until the connection is closed
    return answer(Buffer.alloc(0), true);
}

/** The body as the application wrote it, whatever the compressor of that arm made of it. */
function decoded(answer) {
    if (!answer.encoding) return answer.body;
    try {
        return require("zlib").gunzipSync(answer.body);
    } catch (err) {
        return Buffer.from("does not inflate: " + err.code);
    }
}

/**
 * Sends the plan's request, and after its answer another one down the same connection.
 *
 * @param {number} port
 * @param {string} id
 * @param {any} plan
 * @returns {Promise<{answer: any, then: string}>}
 */
function ask(port, id, plan) {
    return new Promise((resolve) => {
        const socket = net.connect(port, "127.0.0.1");
        /** @type {Buffer[]} */
        let received = [];
        let size = 0;
        let needs = 0;
        let answer = null;
        let asked = false;
        let sent = false;
        let over = false;

        const finish = (then) => {
            if (over) return;
            over = true;
            clearTimeout(timer);
            // a reset, or some thousand programs leave the machine with no port to connect from
            socket.resetAndDestroy();
            resolve({ answer, then });
        };
        const timer = setTimeout(() => finish(answer ? "the next request is not answered" : "no answer"), HANG);

        // only once the whole body is written: before that the bytes would be part of it
        const askAgain = () => {
            if (answer === null || !sent || asked || over) return;
            asked = true;
            socket.write("GET /after HTTP/1.1\r\nHost: x\r\n\r\n");
        };
        const read = () => {
            const bytes = received.length === 1 ? received[0] : Buffer.concat(received);
            received = [bytes];
            const parsed = parseAnswer(bytes, answer ? "GET" : plan.method);
            needs = parsed.needs ?? 0;
            if (needs) return;
            if (parsed.garbage) return finish("bytes that are no answer: " + parsed.garbage);
            if (answer !== null) {
                return finish(
                    parsed.status === 200 && parsed.body.toString() === "after" ? "ok" : `a ${parsed.status}`
                );
            }
            answer = parsed;
            received = [parsed.rest];
            size = parsed.rest.length;
            if (parsed.endless) return;
            // what is left over is there before the next request, or comes right after
            if (parsed.rest.length) read();
            askAgain();
        };
        socket.on("data", (data) => {
            received.push(data);
            size += data.length;
            if (size >= needs) read();
        });
        socket.on("error", () => finish(answer ? "reset after the answer" : "reset"));
        socket.on("close", () => finish(answer ? "closed after the answer" : "closed"));

        let head = `${plan.method} /${plan.compression ? "compressed" : "plain"}/${id} HTTP/1.1\r\nHost: x\r\n`;
        if (plan.compression) head += "Accept-Encoding: gzip\r\n";
        let body = "";
        if (plan.body) {
            const data = "b".repeat(plan.body.size);
            if (plan.body.chunked) {
                head += "Transfer-Encoding: chunked\r\n";
                body = (data ? `${data.length.toString(16)}\r\n${data}\r\n` : "") + "0\r\n\r\n";
            } else {
                head += `Content-Length: ${data.length}\r\n`;
                body = data;
            }
        }
        head += "\r\n";

        const written = () => {
            sent = true;
            askAgain();
        };
        if (plan.body?.cut && body) {
            const half = body.length >> 1;
            socket.write(head + body.slice(0, half));
            setTimeout(() => !over && socket.write(body.slice(half), written), 4);
        } else {
            socket.write(head + body, written);
        }
        if (plan.slow) {
            socket.pause();
            setTimeout(() => socket.resume(), 60);
        }
    });
}

/** Waits until neither log grows any more: the events come after the bytes. */
async function settled(first, second, listeners) {
    let before = -1;
    for (let i = 0; i < 30; i++) {
        const now = (first?.length ?? 0) + (second?.length ?? 0);
        const closed = (log) => log === undefined || log.includes("close");
        // with no listener nothing says it is over, and only the callbacks are waited for
        if (now === before && ((closed(first) && closed(second)) || (!listeners && i > 3))) return;
        before = now;
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
}

let nextId = 0;

/**
 * The plan on both arms, and what they disagree on, null when nothing.
 *
 * @returns {Promise<{what: string, express: string, fulmine: string}|null>}
 */
async function compare(plan, plans, arms) {
    const id = String(nextId++);
    plans.set(id, plan);
    const [expected, got] = await Promise.all(arms.map((arm) => ask(arm.port, id, plan)));
    const [expectedLog, gotLog] = arms.map((arm) => arm.logs.get(id));
    await settled(expectedLog, gotLog, plan.listeners);
    for (const arm of arms) arm.logs.delete(id);
    plans.delete(id);

    const differs = (what, express, ours) =>
        express === ours ? null : { what, express: String(express), fulmine: String(ours) };
    // node's order of finish, close and the callbacks is not ours, see tools/README.md
    const events = (log) => (log ?? ["the handler did not run"]).slice().sort().join("; ");
    const body = (answer) => {
        if (!answer) return "none";
        const bytes = decoded(answer);
        return `${bytes.length} bytes, ${JSON.stringify(bytes.toString("latin1", 0, 40))}, ${require("crypto").createHash("sha1").update(bytes).digest("hex").slice(0, 8)}`;
    };
    return (
        differs("the connection", expected.then, got.then) ??
        differs("status", expected.answer?.status, got.answer?.status) ??
        differs("headers", expected.answer?.shown, got.answer?.shown) ??
        differs("body", body(expected.answer), body(got.answer)) ??
        differs("events", events(expectedLog), events(gotLog))
    );
}

/** The plan with fewer steps and simpler parts, for as long as the two arms still disagree. */
async function shrink(plan, plans, arms) {
    let current = plan;
    const attempt = async (change) => {
        const candidate = structuredClone(current);
        change(candidate);
        if (JSON.stringify(candidate) === JSON.stringify(current)) return false;
        if ((await compare(candidate, plans, arms)) === null) return false;
        current = candidate;
        return true;
    };
    for (let again = true; again;) {
        again = false;
        for (let i = current.steps.length - 1; i >= 0; i--) {
            if (await attempt((p) => p.steps.splice(i, 1))) again = true;
        }
    }
    await attempt((p) => (p.compression = false));
    await attempt((p) => (p.length = false));
    await attempt((p) => (p.slow = false));
    await attempt((p) => (p.status = 200));
    await attempt((p) => (p.before = "sync"));
    if (current.read !== "echo" && current.read !== "pipeline") {
        await attempt((p) => Object.assign(p, { method: "GET", body: null, read: "none" }));
        await attempt((p) => (p.last = "end"));
    }
    await attempt((p) => p.steps.forEach((step) => (step.gap = "sync")));
    return current;
}

/** The plan as the handler it stands for. */
function planToSource(plan) {
    const gap = { sync: "", tick: "  // then a tick", immediate: "  // then setImmediate", timer: "  // then a timer" };
    const text = (chunk) =>
        chunk === "large" || chunk === "huge" ? chunk.toUpperCase() : JSON.stringify(CHUNKS[chunk]);
    const last = text(plan.lastChunk);
    const lines = [];
    if (plan.status !== 200) lines.push(`res.statusCode = ${plan.status};`);
    if (plan.length) lines.push(`res.setHeader("Content-Length", "${bytesOf(plan)}");`);
    if (plan.before !== "sync") lines.push(`await ${plan.before};`);
    if (!["none", "echo", "pipeline"].includes(plan.read)) lines.push(`// the body is read first: ${plan.read}`);
    for (const step of plan.steps) {
        const call = {
            write: `res.write(${text(step.chunk)});`,
            buffer: `res.write(Buffer.from(${text(step.chunk)}));`,
            latin1: `res.write(${text(step.chunk)}, "latin1");`,
            callback: `res.write(${text(step.chunk)}, callback);`,
            flushHeaders: "res.flushHeaders();",
            writeHead: `res.writeHead(${plan.status}, { "X-Head": "2" });`,
            corked: `res.cork(); res.write(${text(step.chunk)}); res.uncork();`,
            cork: "res.cork(); process.nextTick(() => res.uncork());"
        }[step.op];
        lines.push(call + gap[step.gap]);
    }
    lines.push(
        {
            none: plan.read === "echo" ? "req.pipe(res);" : "pipeline(req, res, callback);",
            end: "res.end();",
            endData: `res.end(${last});`,
            endBuffer: `res.end(Buffer.from(${last}));`,
            endCallback: `res.end(${last}, callback);`,
            endTwice: `res.end(${last}); res.end(callback);`,
            pipe: `Readable.from([Buffer.from(${last})]).pipe(res);`,
            pipelineOut: `pipeline(Readable.from([Buffer.from(${last})]), res, callback);`
        }[plan.last]
    );
    const notes = [plan.method];
    if (plan.body) {
        notes.push(
            `a body of ${plan.body.size}${plan.body.chunked ? ", chunked" : ""}${plan.body.cut ? ", in two packets" : ""}`
        );
    }
    if (plan.slow) notes.push("a client that waits before reading");
    if (!plan.listeners) notes.push("no listener on the response");
    return (
        `// ${notes.join(", ")}\n` +
        `app.all("/"${plan.compression ? ", compression({ threshold: 0 })" : ""}, async (req, res) => {\n    ` +
        lines.join("\n    ") +
        "\n});"
    );
}

async function main() {
    const argv = process.argv.slice(2);
    const flag = (name, fallback) => {
        const at = argv.indexOf("--" + name);
        return at === -1 ? fallback : Number(argv[at + 1]);
    };
    const rounds = flag("rounds", 1000);
    const baseSeed = flag("seed", (Date.now() ^ (process.pid << 16)) >>> 0);
    const keepGoing = argv.includes("--keep-going");

    console.log(`${rounds} programs from seed ${baseSeed}`);

    /** @type {Map<string, any>} */
    const plans = new Map();
    const arms = [
        await listen(realExpress, npmCompression, plans, true),
        await listen(fulmine, fulmine.compression, plans, argv.includes("--shim"))
    ];

    // an exception nobody caught would end the run with it, and it is a finding by itself
    let round = 0;
    process.on("uncaughtException", (err) => {
        console.log(`\n=== uncaught near round ${round}, seed ${(baseSeed + round) >>> 0}\n${err.stack}`);
        process.exit(1);
    });

    /** @type {{seed: number, finding: {what: string, express: string, fulmine: string}}[]} */
    const failed = [];
    const worker = async () => {
        while (round < rounds && (keepGoing || failed.length === 0)) {
            const seed = (baseSeed + round++) >>> 0;
            const finding = await compare(drawPlan(mulberry32(seed)), plans, arms);
            if (finding !== null) failed.push({ seed, finding });
        }
    };
    await Promise.all(Array.from({ length: TOGETHER }, worker));

    // one at a time, with nothing else running: a difference only the load makes is not one
    let found = 0;
    for (const { seed, finding: first } of failed) {
        // a cause found many times is read once
        if (found === SHOWN) {
            console.log(`\n${failed.length} programs disagreed, the first ${SHOWN} are above`);
            break;
        }
        const plan = drawPlan(mulberry32(seed));
        if ((await compare(plan, plans, arms)) === null) {
            console.log(`\nseed ${seed} disagreed once and not again, on ${first.what}`);
            console.log(`  express: ${first.express}\n  fulmine: ${first.fulmine}`);
            continue;
        }
        found++;
        const small = await shrink(plan, plans, arms);
        const finding = (await compare(small, plans, arms)) ?? first;
        console.log(`\n=== ${finding.what} differs, seed ${seed} (replay: --seed ${seed} --rounds 1)`);
        console.log(`  express: ${finding.express}`);
        console.log(`  fulmine: ${finding.fulmine}\n`);
        console.log(planToSource(small));
    }

    console.log(`\n${round} programs, ${found} findings`);
    process.exit(found ? 1 : 0);
}

main();
