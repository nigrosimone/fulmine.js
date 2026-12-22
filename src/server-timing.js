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

// express.serverTiming(): Server-Timing with how the request was routed ("native" or "router") and
// what it was made to build (`work`, see src/work.js). The duration ends where the header goes out.
//
//     Server-Timing: route;desc="native", hdr;desc="not copied", total;dur=0.42

"use strict";

const { work, names } = require("./work.js");
const { applyWriteHead } = require("./utils.js");

/** @typedef {import("./response.js")} Response */
/**
 * What the hooks below take: writeHead's arguments in node's two shapes, see applyWriteHead, and
 * the callback write() and end() may carry in place of the encoding.
 * @typedef {Parameters<Response["writeHead"]>} WriteHeadArgs
 * @typedef {(err?: Error|null) => void} WriteCallback
 */

/**
 * A duration in milliseconds, as Server-Timing writes them: two decimals.
 *
 * @param {bigint} nanoseconds
 * @returns {string}
 */
function millis(nanoseconds) {
    return (Number(nanoseconds) / 1e6).toFixed(2);
}

/**
 * Escapes a description for the quoted-string it goes in.
 * @param {string} text
 * @returns {string}
 */
function describe(text) {
    return `"${String(text).replace(/["\\]/g, "")}"`;
}

/**
 * Measures the request and answers with Server-Timing.
 *
 * @param {object} [options]
 * @param {boolean} [options.routing] whether to report how the request was routed. Default true.
 * @param {boolean} [options.work] whether to report what the request was made to build. Default
 *   true. Nothing is written for a request that built none of it, which is the usual one.
 * @param {boolean} [options.total] whether to report the time up to the head. Default true.
 * @param {string} [options.name] what the total is called. Default "total".
 * @returns {(req: any, res: any, next: (err?: unknown) => void) => void} the middleware. The pair is
 *   loose because the two methods below are added to the response here
 */
function serverTiming(options) {
    const opts = options || {};
    const routing = opts.routing !== false;
    const wantsWork = opts.work !== false;
    const wantsTotal = opts.total !== false;
    const totalName = opts.name || "total";

    return function serverTiming(req, res, next) {
        const started = process.hrtime.bigint();
        /** @type {string[]} */
        const marks = [];

        // the methods are declared and then assigned: V8 allocates `res.end = function` in the old
        // space, and the request it closes over stays until a full collection
        /**
         * Adds a mark of the caller's own: the query, the upstream call, the render. The duration
         * is optional, a mark with only a description is a legal entry.
         *
         * @param {string} name a token: letters, digits, dash and underscore
         * @param {number} [duration] milliseconds
         * @param {string} [description]
         * @returns {Response} the response, so calls chain
         * @this {any}
         */
        function timing(name, duration, description) {
            let mark = String(name).replace(/[^\w-]/g, "");
            if (typeof duration === "number") {
                mark += `;dur=${duration.toFixed(2)}`;
            }
            if (description) {
                mark += `;desc=${describe(description)}`;
            }
            marks.push(mark);
            return this;
        }
        res.timing = timing;

        /**
         * Times a piece of work under a name. The value comes back, and a promise is timed to
         * where it settles.
         *
         * @param {string} name
         * @param {() => any} work
         * @returns {any} whatever the work returned
         */
        function time(name, work) {
            const from = process.hrtime.bigint();
            const done = () => res.timing(name, Number(process.hrtime.bigint() - from) / 1e6);
            let value;
            try {
                value = work();
            } catch (err) {
                done();
                throw err;
            }
            if (value && typeof value.then === "function") {
                return value.then(
                    /** @param {unknown} resolved */ (resolved) => {
                        done();
                        return resolved;
                    },
                    /** @param {unknown} err */ (err) => {
                        done();
                        throw err;
                    }
                );
            }
            done();
            return value;
        }
        res.time = time;

        const _write = res.write;
        const _end = res.end;
        let written = false;

        /** Writes the header, once, just before the head goes out with the first byte of body. */
        const stamp = () => {
            if (written || res.headersSent) {
                return;
            }
            written = true;
            const entries = [];
            if (routing) {
                // the same verdict npx fulmine profile prints for this route
                const native = req.route?._native;
                entries.push(`route;desc=${describe(native ? "native" : "router")}`);
                if (native) {
                    entries.push(`hdr;desc=${describe(native.skipHeaders ? "not copied" : "copied")}`);
                    if (native.skipQuery) {
                        entries.push(`query;desc=${describe("not parsed")}`);
                    }
                }
            }
            if (wantsWork) {
                // what this request made the framework build, which the route verdict cannot say:
                // a native route still folds the headers if a middleware reads them. Read at the
                // head, so it covers the chain and not the body, the same boundary as the total.
                const listed = names(work(req, res));
                if (listed.length !== 0) {
                    entries.push(`work;desc=${describe(listed.join(", "))}`);
                }
            }
            entries.push(...marks);
            if (wantsTotal) {
                entries.push(`${totalName};dur=${millis(process.hrtime.bigint() - started)}`);
            }
            if (entries.length !== 0) {
                res.append("Server-Timing", entries.join(", "));
            }
        };

        const _writeHead = res.writeHead;
        // writeHead settles the head, so a handler that calls it is stamped there, with the headers
        // it carries applied first, as on-headers orders it
        /**
         * @param {WriteHeadArgs[0]} statusCode
         * @param {WriteHeadArgs[1]} [statusMessage]
         * @param {WriteHeadArgs[2]} [headers]
         * @this {any}
         */
        function writeHead(statusCode, statusMessage, headers) {
            const reason = applyWriteHead(this, statusMessage, headers);
            stamp();
            return _writeHead.call(this, statusCode, reason);
        }
        res.writeHead = writeHead;
        /**
         * @param {any} chunk
         * @param {BufferEncoding|WriteCallback} [encoding]
         * @param {WriteCallback} [callback]
         * @this {any}
         */
        function write(chunk, encoding, callback) {
            stamp();
            return _write.call(this, chunk, encoding, callback);
        }
        res.write = write;
        /**
         * @param {any} [chunk]
         * @param {BufferEncoding|WriteCallback} [encoding]
         * @param {WriteCallback} [callback]
         * @this {any}
         */
        function end(chunk, encoding, callback) {
            stamp();
            return _end.call(this, chunk, encoding, callback);
        }
        res.end = end;

        next();
    };
}

module.exports = serverTiming;
