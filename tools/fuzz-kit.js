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

// What the fuzzers of one request at a time share: the seeded generator, a client that reads the bytes
// itself, and the loop that runs the programs, tries again the ones that disagree and prints them small.

"use strict";

const crypto = require("crypto");
const fs = require("fs");
const net = require("net");
const zlib = require("zlib");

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

const GAPS = ["sync", "sync", "tick", "immediate", "timer"];

/** @param {string} gap @returns {Promise<void>|null} null to go on in the same turn */
function pass(gap) {
    if (gap === "sync") return null;
    return new Promise((resolve) => {
        if (gap === "tick") process.nextTick(resolve);
        else if (gap === "immediate") setImmediate(resolve);
        else setTimeout(resolve, 1);
    });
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

/**
 * Sends a request, and after its answer a GET /after down the same connection: an answer that never
 * ends, or that leaves bytes behind, shows there.
 *
 * @param {number} port
 * @param {{method: string, url: string, headers?: string, body?: {data: string, chunked?: boolean, cut?: boolean}|null, slow?: boolean}} request
 *   the headers as lines, each with its CRLF, and the body in latin1. cut sends it in two packets, and a
 *   slow client waits before it reads
 * @returns {Promise<{answer: any, then: string}>} then is "ok" when the second one was answered
 */
function ask(port, request) {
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
            const parsed = parseAnswer(bytes, answer ? "GET" : request.method);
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

        let head = `${request.method} ${request.url} HTTP/1.1\r\nHost: x\r\n${request.headers ?? ""}`;
        let body = "";
        if (request.body) {
            const { data, chunked } = request.body;
            if (chunked) {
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
        if (request.body?.cut && body) {
            const half = body.length >> 1;
            socket.write(head + body.slice(0, half), "latin1");
            setTimeout(() => !over && socket.write(body.slice(half), "latin1", written), 4);
        } else {
            socket.write(head + body, "latin1", written);
        }
        if (request.slow) {
            socket.pause();
            setTimeout(() => socket.resume(), 60);
        }
    });
}

const INFLATE = { gzip: zlib.gunzipSync, br: zlib.brotliDecompressSync, deflate: zlib.inflateSync };

/** The body in one line, as the application wrote it whatever the compressor of that arm made of it. */
function bodyLine(answer) {
    let bytes = answer.body;
    if (answer.encoding) {
        try {
            bytes = INFLATE[answer.encoding](bytes);
        } catch (err) {
            return `${answer.encoding} that does not inflate: ${err.code}`;
        }
    }
    const hash = crypto.createHash("sha1").update(bytes).digest("hex").slice(0, 8);
    return `${bytes.length} bytes, ${JSON.stringify(bytes.toString("latin1", 0, 120))}, ${hash}`;
}

/**
 * The first thing two arms disagree on, in the order that says most.
 *
 * @param {{answer: any, then: string, log: string}} expected
 * @param {{answer: any, then: string, log: string}} got
 * @returns {{what: string, express: string, fulmine: string}|null}
 */
function difference(expected, got) {
    const parts = [
        ["the connection", (arm) => arm.then],
        ["status", (arm) => arm.answer?.status],
        ["headers", (arm) => arm.answer?.shown],
        ["body", (arm) => arm.answer && bodyLine(arm.answer)],
        ["events", (arm) => arm.log]
    ];
    for (const [what, read] of parts) {
        const express = String(read(expected));
        const ours = String(read(got));
        if (express !== ours) return { what, express, fulmine: ours };
    }
    return null;
}

/**
 * Waits until no log grows any more: the events come after the bytes.
 *
 * @param {(string[]|undefined)[]} logs
 * @param {boolean} listeners whether something logs "close". Without, only a while is waited
 */
async function settled(logs, listeners) {
    let before = -1;
    for (let i = 0; i < 30; i++) {
        const now = logs.reduce((sum, log) => sum + (log?.length ?? 0), 0);
        const closed = logs.every((log) => log === undefined || log.includes("close"));
        if (now === before && ((listeners && closed) || (!listeners && i > 3))) return;
        before = now;
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
}

/**
 * The loop of a fuzzer, and the end of its process: 1 when something was found.
 *
 * @param {object} tool
 * @param {(rng: () => number) => any} tool.draw a program, plain data
 * @param {(plan: any) => Promise<{what: string, express: string, fulmine: string}|null>} tool.compare
 * @param {(plan: any, attempt: (change: (plan: any) => void) => Promise<boolean>) => Promise<void>} tool.shrink
 *   attempt keeps a change only if the arms still disagree
 * @param {(plan: any) => string} tool.source the program as the code it stands for
 */
async function runPrograms({ draw, compare, shrink, source }) {
    const argv = process.argv.slice(2);
    const flag = (name, fallback) => {
        const at = argv.indexOf("--" + name);
        return at === -1 ? fallback : Number(argv[at + 1]);
    };
    const rounds = flag("rounds", 1000);
    const baseSeed = flag("seed", (Date.now() ^ (process.pid << 16)) >>> 0);
    const keepGoing = argv.includes("--keep-going");
    const trace = argv.includes("--trace");
    console.log(`${rounds} programs from seed ${baseSeed}`);

    let round = 0;
    // it would end the run, and it is a finding by itself
    process.on("uncaughtException", (err) => {
        console.log(`\n=== uncaught near round ${round}, seed ${(baseSeed + round) >>> 0}\n${err.stack}`);
        process.exit(1);
    });

    /** @type {{seed: number, finding: {what: string, express: string, fulmine: string}}[]} */
    const failed = [];
    const worker = async () => {
        while (round < rounds && (keepGoing || failed.length === 0)) {
            const seed = (baseSeed + round++) >>> 0;
            // sync: µWS can end the process, and the last ones printed were running
            if (trace) fs.writeSync(1, `seed ${seed}\n`);
            const finding = await compare(draw(mulberry32(seed)));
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
        const plan = draw(mulberry32(seed));
        if ((await compare(plan)) === null) {
            console.log(`\nseed ${seed} disagreed once and not again, on ${first.what}`);
            console.log(`  express: ${first.express}\n  fulmine: ${first.fulmine}`);
            continue;
        }
        found++;
        await shrink(plan, async (change) => {
            const candidate = structuredClone(plan);
            change(candidate);
            if (JSON.stringify(candidate) === JSON.stringify(plan)) return false;
            if ((await compare(candidate)) === null) return false;
            // in place, the caller reads the plan while it shrinks it
            for (const key of Object.keys(plan)) delete plan[key];
            Object.assign(plan, candidate);
            return true;
        });
        const finding = (await compare(plan)) ?? first;
        console.log(`\n=== ${finding.what} differs, seed ${seed} (replay: --seed ${seed} --rounds 1)`);
        console.log(`  express: ${finding.express}\n  fulmine: ${finding.fulmine}\n`);
        console.log(source(plan));
    }

    console.log(`\n${round} programs, ${found} findings`);
    process.exit(found ? 1 : 0);
}

module.exports = { GAPS, pass, ask, difference, settled, runPrograms };
