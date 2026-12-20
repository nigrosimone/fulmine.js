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

"use strict";

// the global Buffer is a getter, a call on every read
const { Buffer } = require("buffer");
const { canBeOptimizedWithParams, decodeParam, internalized, NullObject } = require("./utils.js");
const { regExParam } = require("./router-utils.js");

// the handshake's names as bytes, uWS reads a Buffer name without converting it (see request.js)
const SEC_WEBSOCKET_KEY = Buffer.from("sec-websocket-key");
const SEC_WEBSOCKET_PROTOCOL = Buffer.from("sec-websocket-protocol");
const SEC_WEBSOCKET_EXTENSIONS = Buffer.from("sec-websocket-extensions");

/** @typedef {import("./router.js")} Router */
/** @typedef {import("./application.js").Application} Application */
/** @typedef {import("./request.js")} Request */
/** @typedef {import("./response.js")} Response */
/** @typedef {import("./router-utils.js").WsRoute} WsRoute */
/** @typedef {import("uWebSockets.js").HttpRequest} UwsRequest */
/** @typedef {import("uWebSockets.js").HttpResponse} UwsResponse */
/** @typedef {import("uWebSockets.js").us_socket_context_t} UwsContext */

// Handlers of a behavior object: all get the socket, except upgrade. Everything else in it is a uWS setting
// (maxPayloadLength, idleTimeout, compression, ...) and rides through untouched.
const BEHAVIOR_HANDLERS = ["open", "message", "dropped", "drain", "close", "ping", "pong", "subscription", "upgrade"];

/**
 * Joins a mount path and a route path the way the router does, without the empty-string edges
 * that would leave a double slash.
 *
 * @param {string} prefix
 * @param {string} path
 * @returns {string}
 */
function joinPaths(prefix, path) {
    if (!prefix || prefix === "/") {
        return path;
    }
    if (!path || path === "/") {
        return prefix;
    }
    return prefix + path;
}

/**
 * Every entry of one per-router list reachable from this router, with the mount path it sits
 * under: null once a mount was a shape µWS cannot match. Shared by app.ws() and app.uws(), the two
 * registrations µWS serves by itself and which therefore have no fallback.
 *
 * @template T
 * @param {Router} router
 * @param {"_wsRoutes"|"_uwsRoutes"} field the list on each router
 * @param {string|null} prefix the mount path so far
 * @param {{entry: T, prefix: string|null}[]} out
 * @param {Set<Router>} seen the routers on the way down: a router in its own tree is a cycle, one
 * mounted twice is not
 */
function collectMounted(router, field, prefix, out, seen) {
    if (seen.has(router)) {
        return;
    }
    seen.add(router);

    for (const entry of /** @type {T[]|null} */ (router[field]) ?? []) {
        out.push({ entry, prefix });
    }

    for (const route of router._routes) {
        if (!route.use) {
            continue;
        }
        for (const callback of route.callbacks) {
            // a mounted Router, or a callable sub-app, which is a function carrying routes
            if (callback && callback._routes) {
                const mount =
                    prefix === null || typeof route.path !== "string" || !canBeOptimizedWithParams(route.path)
                        ? null
                        : joinPaths(prefix, route.path);
                collectMounted(callback, field, mount, out, seen);
            }
        }
    }
    seen.delete(router);
}

/**
 * Every websocket route reachable from this router with the mount paths applied. A websocket
 * has no fallback, so an unmountable one is refused out loud.
 *
 * @param {Router} router
 * @returns {WsRoute[]}
 */
function collectRoutes(router) {
    /** @type {{entry: WsRoute, prefix: string|null}[]} */
    const found = [];
    collectMounted(router, "_wsRoutes", "", found, new Set());
    return found.map(({ entry, prefix }) => {
        if (prefix === null) {
            throw new Error(
                `websocket route "${entry.path}" sits under a mount µWS cannot match. ` +
                    "Mount the router on a literal path, or on one whose parameters are whole segments."
            );
        }
        const path = joinPaths(prefix, entry.path);
        if (!canBeOptimizedWithParams(path)) {
            throw new Error(
                `websocket path "${path}" is not one µWS can match. Use a literal path, or ` +
                    "parameters that are a whole segment, as in /room/:id."
            );
        }
        return { path, behavior: entry.behavior, owner: entry.owner };
    });
}

/**
 * Tells the app's "error" listeners. Only if there are any: node's emit throws an error nobody
 * hears, and here that would take the process down for a refused upgrade.
 *
 * @param {Router} app
 * @param {unknown} err
 */
function reportUpgradeError(app, err) {
    if (app.listenerCount("error") > 0) {
        app.emit("error", err);
    }
}

/**
 * The uWS upgrade handler for one route: builds this project's request and response, offers them
 * to the application's own `upgrade` hook, and completes the handshake unless that hook answered.
 *
 * @param {Router} app the router whose request and response classes serve this route
 * @param {string} path the composed path, whose parameters are read back by index
 * @param {Record<string, unknown>} behavior what the caller registered
 * @returns {(res: UwsResponse, req: UwsRequest, context: UwsContext) => void}
 */
function makeUpgradeHandler(app, path, behavior) {
    // the parameter names in the order µWS numbers them, by the name rule a route reads
    const paramNames = [...path.matchAll(regExParam)].map((match) => internalized(match[1]));
    // a function, checked by checkBehavior where it was registered
    const userUpgrade = /** @type {((req: Request, res: Response) => void|Promise<void>)|undefined} */ (
        behavior.upgrade
    );

    return (res, req, context) => {
        // read off the uWS request before anything can await: it is neutered on return, and the
        // handshake needs these three even when the upgrade is decided asynchronously
        const key = req.getHeader(SEC_WEBSOCKET_KEY);
        const protocol = req.getHeader(SEC_WEBSOCKET_PROTOCOL);
        const extensions = req.getHeader(SEC_WEBSOCKET_EXTENSIONS);

        const request = new app._request(req, res, app);
        // an upgrade carries no body, this only keeps a stray one drained as before
        request._settleBody();
        if (paramNames.length) {
            const params = new NullObject();
            try {
                for (let i = 0; i < paramNames.length; i++) {
                    params[paramNames[i]] = decodeParam(/** @type {string} */ (req.getParameter(i)));
                }
            } catch {
                // a broken escape is the client's: a 400 as express answers it, not a thrown URIError
                res.cork(() => {
                    res.writeStatus("400 Bad Request").end();
                });
                return;
            }
            request.params = params;
        }

        let aborted = false;

        /** Completes the handshake, unless the hook answered or the client already left. */
        const accept = () => {
            if (aborted || request.res?.finished) {
                return;
            }
            // the socket outlives the response, so what only the response can answer is read
            // while it is still alive: reading it later would be a use after free
            request._detachFromResponse();
            res.cork(() => {
                res.upgrade({ req: request }, key, protocol, extensions, context);
            });
        };

        if (!userUpgrade) {
            accept();
            return;
        }

        const response = new app._response(res, request, app);
        request.res = response;

        let decision;
        try {
            decision = userUpgrade(request, response);
        } catch (err) {
            // an upgrade that throws refuses the socket, and says so the way an unhandled route
            // would rather than leaving the client hanging on a half-open handshake
            if (!response.finished) {
                res.cork(() => {
                    response.status(500).end();
                });
            }
            reportUpgradeError(app, err);
            return;
        }

        if (!decision || typeof decision.then !== "function") {
            accept();
            return;
        }

        // an async hook outlives this callback, so uWS has to be told who to call if the client
        // leaves first. Registered now, inside the handler, the only place uWS accepts it
        res.onAborted(() => {
            aborted = true;
            // and on the response too, so a hook that is still awaiting can see the client left
            // rather than working on towards a handshake nobody is waiting for
            response.aborted = true;
        });
        // whatever the hook writes now lands outside the cork uWS holds for this callback, so the
        // response opens its own, exactly as a route handler answering late does
        response._corkNeeded = true;
        decision.then(accept, (err) => {
            if (!aborted && !response.finished) {
                res.cork(() => {
                    response.status(500).end();
                });
            }
            reportUpgradeError(app, err);
        });
    };
}

/**
 * Hands every websocket route to uWS. Called from listen(), before the catch-all: uWS routes an
 * upgrade to the websocket route even when a catch-all covers the same path.
 *
 * @param {Application} app
 */
function registerWebSocketRoutes(app) {
    for (const route of collectRoutes(app)) {
        const uwsBehavior = { ...route.behavior };
        delete uwsBehavior.upgrade;
        // bound to the owner's classes, so a mounted sub-app's request layer is the one its own
        // handlers expect
        uwsBehavior.upgrade = makeUpgradeHandler(route.owner ?? app, route.path, route.behavior);
        app.uwsApp.ws(route.path, uwsBehavior);
    }
}

/**
 * Whatever a caller passed as a behavior, checked where it is written rather than where it is
 * used: a handler under a misspelled name would otherwise never run and never say why.
 *
 * @param {string} path
 * @param {unknown} behavior whatever was passed as one, which is what is being checked
 */
function checkBehavior(path, behavior) {
    if (typeof path !== "string") {
        throw new TypeError("app.ws() requires a path string");
    }
    if (!behavior || typeof behavior !== "object") {
        throw new TypeError("app.ws() requires a behavior object, as µWS takes");
    }
    if (!canBeOptimizedWithParams(path)) {
        throw new Error(
            `websocket path "${path}" is not one µWS can match. Use a literal path, or ` +
                "parameters that are a whole segment, as in /room/:id."
        );
    }
    const handlers = /** @type {Record<string, unknown>} */ (behavior);
    for (const name of BEHAVIOR_HANDLERS) {
        const handler = handlers[name];
        if (handler !== undefined && typeof handler !== "function") {
            throw new TypeError(`app.ws() behavior.${name} must be a function`);
        }
    }
}

module.exports = { registerWebSocketRoutes, checkBehavior, collectMounted, joinPaths };
