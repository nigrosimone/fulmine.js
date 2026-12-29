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
const path = require("path");
const { Readable, pipeline } = require("stream");

const { GAPS, pass, ask, difference, settled, runPrograms } = require("./fuzz-kit.js");
const realExpress = require("express");
const npmCompression = require("compression");
const fulmine = require(path.join(__dirname, "..", "src", "index.js"));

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

let nextId = 0;

/**
 * The plan on both arms, and what they disagree on, null when nothing.
 *
 * @returns {Promise<{what: string, express: string, fulmine: string}|null>}
 */
async function compare(plan, plans, arms) {
    const id = String(nextId++);
    plans.set(id, plan);
    const request = {
        method: plan.method,
        url: `/${plan.compression ? "compressed" : "plain"}/${id}`,
        headers: plan.compression ? "Accept-Encoding: gzip\r\n" : "",
        body: plan.body && { ...plan.body, data: "b".repeat(plan.body.size) },
        slow: plan.slow
    };
    const answers = await Promise.all(arms.map((arm) => ask(arm.port, request)));
    const logs = arms.map((arm) => arm.logs.get(id));
    await settled(logs, plan.listeners);
    for (const arm of arms) arm.logs.delete(id);
    plans.delete(id);

    // node's order of finish, close and the callbacks is not ours, see tools/README.md
    const events = (log) => (log ?? ["the handler did not run"]).slice().sort().join("; ");
    const [expected, got] = answers.map((answer, i) => ({ ...answer, log: events(logs[i]) }));
    return difference(expected, got);
}

/** Fewer steps and simpler parts, for as long as the two arms still disagree. */
async function shrink(plan, attempt) {
    for (let again = true; again;) {
        again = false;
        for (let i = plan.steps.length - 1; i >= 0; i--) {
            if (await attempt((p) => p.steps.splice(i, 1))) again = true;
        }
    }
    await attempt((p) => (p.compression = false));
    await attempt((p) => (p.length = false));
    await attempt((p) => (p.slow = false));
    await attempt((p) => (p.status = 200));
    await attempt((p) => (p.before = "sync"));
    if (plan.read !== "echo" && plan.read !== "pipeline") {
        await attempt((p) => Object.assign(p, { method: "GET", body: null, read: "none" }));
        await attempt((p) => (p.last = "end"));
    }
    await attempt((p) => p.steps.forEach((step) => (step.gap = "sync")));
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
    /** @type {Map<string, any>} */
    const plans = new Map();
    const arms = [
        await listen(realExpress, npmCompression, plans, true),
        await listen(fulmine, fulmine.compression, plans, process.argv.includes("--shim"))
    ];
    await runPrograms({ draw: drawPlan, compare: (plan) => compare(plan, plans, arms), shrink, source: planToSource });
}

main();
