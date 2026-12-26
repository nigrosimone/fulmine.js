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

// µWebSockets.js loaded on first use, not at require: Angular's build imports server.ts in a
// worker thread and serves it through node's http, and on Windows the binary crashes the process
// when that thread exits (uNetworking/uWebSockets.js#668)

/** @type {any} */
let uWS;

// µWS is a native Node addon, Bun and Deno do not load it: there listen() serves through their
// node:http, as http.createServer(app) would
const otherRuntime = process.versions.bun ? "Bun" : process.versions.deno ? "Deno" : undefined;

/**
 * The published package carries µWS, see tools/vendor-uws.js. A checkout has it as a dev dependency.
 *
 * @returns {any}
 */
function requireUWS() {
    try {
        // @ts-expect-error a checkout does not have it
        return require("../vendor/uWebSockets.js/index.js");
    } catch (error) {
        // the copy that is there and does not load says why by itself
        if (/** @type {NodeJS.ErrnoException} */ (error).code !== "MODULE_NOT_FOUND") throw error;
        return require("uWebSockets.js");
    }
}

/**
 * The µWS module. H3App, DeclarativeResponse and _cfg exist at runtime but are missing from the
 * .d.ts the package ships, so it is handed back loosely typed.
 *
 * @returns {any}
 */
function loadUWS() {
    if (uWS === undefined) {
        if (otherRuntime) {
            throw new Error(
                `fulmine.js: µWebSockets.js does not load on ${otherRuntime}, so WebSockets, TLS through ` +
                    `express({ uwsOptions }), app.uws() and app.uwsApp need Node. Plain HTTP works, through ${otherRuntime}'s node:http.`
            );
        }
        // µWS takes 4 KB of headers and node 16: it reads this once, when it is loaded
        process.env.UWS_HTTP_MAX_HEADERS_SIZE ??= String(require("http").maxHeaderSize);
        uWS = requireUWS();
        try {
            // disable Uwebsockets header
            uWS._cfg("999999990007");
        } catch (error) {
            // older uWS builds do not expose _cfg; there is nothing to fall back to
        }
    }
    return uWS;
}

module.exports = { loadUWS, otherRuntime };
