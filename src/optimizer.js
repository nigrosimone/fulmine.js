/*
Copyright 2024 dimden.dev
Copyright 2026 Nigro Simone

This file is derived from Ultimate Express and has been modified.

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

/** @typedef {import("./router.js")} Router */
/** @typedef {import("./router-utils.js").RouteEntry} RouteEntry */
/** @typedef {import("./application.js").Application} Application */
/** @typedef {import("uWebSockets.js").HttpRequest} UwsRequest */
/** @typedef {import("uWebSockets.js").HttpResponse} UwsResponse */

/**
 * The later route, and what every earlier one is compared against. A route with a parameter is
 * compared shape against shape, not text. The folded path is the one under insensitive routing;
 * uWS still matches bytes, another case takes the fallback.
 *
 * @typedef {{
 *   route: RouteEntry,
 *   withParams: boolean,
 *   caseSensitive: boolean,
 *   foldedPath: any,
 *   strict: boolean
 * }} Target
 */

/**
 * Where the table walk is: what the mounts it went through add to a path and to a chain, and the
 * routes written before them that answer only part of what is under them.
 *
 * @typedef {{
 *   pathPrefix: string,
 *   chainPrefix: RouteEntry[],
 *   outerGuards: import("./router-utils.js").MountGuard[]
 * }} Position
 */

/** @typedef {{skipHeaders: boolean, skipQuery: boolean}} Skips */

const {
    needsConversionToRegex,
    canBeOptimized,
    canBeOptimizedWithParams,
    pathsCanOverlap,
    uwsPrefersEarlier,
    internalized
} = require("./utils.js");
const { patternToRegex } = require("./path-regex.js");
const Walk = require("./walk.js");
const compileDeclarative = require("./declarative.js");
const { observed } = require("./tracing.js");
const { chainUsage } = require("./usage.js");
const { collectUwsRoutes, uwsRouteTakes } = require("./uws-route.js");
const {
    HAS_LETTER,
    anyGuardHits,
    resCodes,
    resDecMethods,
    responsePatched,
    nativeDone,
    nativeFail,
    nativePreset,
    errorHandlersUsage,
    couldAnswer,
    shadowsLeaf,
    headEntersGuard,
    guardsInside,
    supportedUwsMethods,
    regExParam
} = require("./router-utils.js");

// router.js requires this file while still being evaluated, so it hands its class over instead
/** @type {typeof import("./router.js")} */
let Router;

/**
 * @param {typeof import("./router.js")} cls
 */
function useRouterClass(cls) {
    Router = cls;
}

// what an earlier route means for the chain of a later one
const SKIPPED = 0; // never answers a path of it
const RUNS = 1; // answers every path of it, so it is in the chain
const UNDECIDABLE = 2; // answers some of them, which a chain cannot say
const HEAD_ENTERS = 3; // not in the chain, but the HEAD twin stays generic, see headEnters
const NEEDS_CASE_GUARD = 4; // µWS tells the two apart, unless the case differs

/**
 * The chain a request walks to reach this route, or false when it cannot be known ahead of time:
 * everything registered before it that could also match, in order.
 *
 * @param {Router} router
 * @param {RouteEntry} route
 * @param {RouteEntry[]} routes every route of this router, in registration order
 * @returns {RouteEntry[]|false} the chain, ending in the route itself
 */
function optimizeRoute(router, route, routes) {
    const caseSensitive = router._caseSensitive();
    const isText = typeof route.path === "string";
    /** @type {Target} */
    const target = {
        route,
        withParams: isText && route.path.includes(":"),
        caseSensitive,
        foldedPath: caseSensitive || !isText ? route.path : route.path.toLowerCase(),
        strict: (route.owner ?? router)._strictRouting()
    };
    const chain = [];
    /** @type {string[]|null} earlier literals a case variant could smuggle a request past */
    let caseGuards = null;
    let headGeneric = false;

    for (const earlier of routes) {
        if (earlier.routeKey > route.routeKey) {
            break;
        }
        if (earlier === route) {
            continue;
        }
        switch (judgeEarlier(earlier, target)) {
            case UNDECIDABLE:
                return false;
            case RUNS:
                chain.push(earlier);
                break;
            case HEAD_ENTERS:
                headGeneric = true;
                break;
            case NEEDS_CASE_GUARD:
                (caseGuards ??= []).push(earlier.path);
        }
    }
    chain.push(route);
    route._caseGuards = caseGuards;
    route._headGeneric = headGeneric;

    return chain;
}

/**
 * What one earlier route means for the target.
 *
 * @param {RouteEntry} earlier
 * @param {Target} target
 * @returns {number} one of the five above
 */
function judgeEarlier(earlier, target) {
    const { route } = target;
    const sameMethod = earlier.all || earlier.method === route.method;
    if (!sameMethod && !(earlier.method === "HEAD" && route.method === "GET")) {
        return judgeOtherMethod(earlier, target);
    }
    // a route that is not a mount answers the mount point, not the subtree, and in the chain
    // it ran for the whole of it: router.all("/:p1") answered /posts/a-b. See guardsInside
    if (route.use && !earlier.use && typeof route.path === "string" && couldAnswer(earlier, route.path)) {
        return UNDECIDABLE;
    }
    if (earlier.regexMount) {
        return judgeRegexMount(earlier, target);
    }
    return judgeByText(earlier, target);
}

/**
 * @param {RouteEntry} earlier
 * @returns {number} RUNS, unless there is a router in it, whose own routes the chain does not have
 */
function runsInChain(earlier) {
    return earlier.callbacks.some((/** @type {unknown} */ c) => c instanceof Router) ? UNDECIDABLE : RUNS;
}

/**
 * An earlier route of a method this one does not serve.
 *
 * @param {RouteEntry} earlier
 * @param {Target} target
 * @returns {number}
 */
function judgeOtherMethod(earlier, { route, caseSensitive, strict }) {
    // a mount's chain is computed once for every method under it, and an earlier route
    // of another method belongs only in some leaves' chains: left to ordinary dispatch
    if (route.use && typeof route.path === "string" && couldAnswer(earlier, route.path)) {
        return UNDECIDABLE;
    }
    // Express exempts HEAD from the method check: a HEAD enters a matching route of
    // any verb and its param() callbacks run, as the generic walk does. The chain
    // cannot say whether such a route matches, so the HEAD twin stays generic
    return route.method === "GET" && headEnters(earlier, route, caseSensitive, strict) ? HEAD_ENTERS : SKIPPED;
}

/**
 * A RegExp mount runs where its match starts the path and ends on a separator, decidable against
 * a literal path only.
 *
 * @param {RouteEntry} earlier
 * @param {Target} target
 * @returns {number}
 */
function judgeRegexMount(earlier, { route, withParams }) {
    const path = route.path;
    const matched = typeof path === "string" ? earlier.pattern.exec(path) : null;
    if (matched === null) {
        return withParams ? UNDECIDABLE : SKIPPED;
    }
    const prefix = matched[0];
    const runsAlways =
        !prefix.includes(":") &&
        path.startsWith(prefix) &&
        (path.length === prefix.length || path[prefix.length] === "/");
    return runsAlways ? runsInChain(earlier) : UNDECIDABLE;
}

/**
 * The earlier pattern against the text of the target's path, and against its shape when it has
 * parameters.
 *
 * @param {RouteEntry} earlier
 * @param {Target} target
 * @returns {number}
 */
function judgeByText(earlier, target) {
    const { route, withParams, caseSensitive, foldedPath, strict } = target;
    const { pattern } = earlier;
    if (typeof pattern === "string") {
        if (pattern === route.path || pattern === "/*" || (!caseSensitive && pattern.toLowerCase() === foldedPath)) {
            return runsInChain(earlier);
        }
    } else if (pattern instanceof RegExp && (!withParams || earlier.use)) {
        // a route with parameters is out of the text test: ":name" would let an earlier regex in
        if (pattern.test(route.path)) {
            return runsInChain(earlier);
        }
        // non-strict answers "/x/" too, and an earlier pattern matching only that answers part of
        // what this takes: app.all("/:p0/{:o1}/{:o2}") answered a GET /list/Mixed of the next route
        if (!strict && pattern.test(route.path + "/")) {
            return UNDECIDABLE;
        }
    }
    return withParams ? judgeByShape(earlier, target) : SKIPPED;
}

/**
 * An earlier route against a target with parameters, segment by segment.
 *
 * @param {RouteEntry} earlier
 * @param {Target} target
 * @returns {number}
 */
function judgeByShape(earlier, { route, caseSensitive, foldedPath }) {
    // an earlier route answering only some of this one's paths cannot go in the chain
    if (typeof earlier.path !== "string" || !canBeOptimizedWithParams(earlier.path)) {
        return UNDECIDABLE;
    }
    const earlierFolded = caseSensitive ? earlier.path : earlier.path.toLowerCase();
    if (!pathsCanOverlap(earlierFolded, foldedPath, earlier.use)) {
        return SKIPPED;
    }
    if (earlier.use) {
        return UNDECIDABLE;
    }
    // the same path lands on the same µWS registration, so the earlier route runs from the chain
    if (earlierFolded === foldedPath) {
        return runsInChain(earlier);
    }
    // otherwise they overlap only where µWS hands the request to the earlier registration
    if (
        !earlier.optimizedPath ||
        !uwsPrefersEarlier(earlier.path, route.path) ||
        (!caseSensitive && route.path !== foldedPath)
    ) {
        return UNDECIDABLE;
    }
    // in bytes: under insensitive routing "/POSTS" matches no "/posts" registration and lands
    // here, so the literal is remembered and such a request goes to the generic router
    return !caseSensitive && HAS_LETTER.test(earlier.path) ? NEEDS_CASE_GUARD : SKIPPED;
}

/**
 * Whether a HEAD of some path this GET route answers would enter the earlier route of another
 * verb for its param() callbacks: the router has callbacks and the paths can meet. A wrong yes
 * costs the HEAD twin its native registration and nothing else.
 *
 * @param {RouteEntry} r the earlier route, of another verb
 * @param {RouteEntry} route the GET route
 * @param {boolean} caseSensitive
 * @param {boolean} strictHere
 * @returns {boolean}
 */
function headEnters(r, route, caseSensitive, strictHere) {
    if (r.paramCallbacks.size === 0 || typeof route.path !== "string") {
        return false;
    }
    if (!route.path.includes(":")) {
        if (typeof r.pattern === "string") {
            return (
                r.pattern === "/*" ||
                (caseSensitive ? r.pattern === route.path : r.patternLower === route.path.toLowerCase())
            );
        }
        return r.pattern.test(route.path) || (!strictHere && r.pattern.test(route.path + "/"));
    }
    if (typeof r.path !== "string" || !canBeOptimizedWithParams(r.path)) {
        return true;
    }
    return pathsCanOverlap(
        caseSensitive ? r.path : r.path.toLowerCase(),
        caseSensitive ? route.path : route.path.toLowerCase(),
        r.use
    );
}

/**
 * The walk over the route table at listen(). Each route is either handed to µWS or keeps in
 * _whyGeneric the reason it was not.
 */
class TableWalk {
    /** @param {Router} root */
    constructor(root) {
        this.root = root;
        // the routers being walked into: one mounted inside its own tree stays generic, which
        // recurses as far as the path goes, as express does
        this.inside = new Set([root]);
        // app.uws() routes answer first, so a native registration µWS would prefer to one of them
        // on some path stays off the table, see src/uws-route.js
        this.uwsRoutes = collectUwsRoutes(root);
    }

    /**
     * @param {Router} router
     * @param {Position} position
     */
    walk(router, position) {
        for (const route of router._routes) {
            const reason = route.use
                ? this.enterMount(router, route, position)
                : this.registerLeaf(router, route, position);
            if (reason !== null) {
                route._whyGeneric = reason;
            }
        }
    }

    /**
     * Walks into a mounted router with its prefix. Only sole-router mounts; each level's
     * _optimizeRoute guards under its own case setting.
     *
     * @param {Router} router
     * @param {RouteEntry} route
     * @param {Position} position
     * @returns {string|null} why it stays generic
     */
    enterMount(router, route, { pathPrefix, chainPrefix, outerGuards }) {
        const mounted =
            route.callbacks.length === 1 && route.callbacks[0] instanceof Router ? route.callbacks[0] : null;
        if (mounted === null) {
            return "it is middleware rather than a single mounted router";
        }
        if (route.complex || !canBeOptimized(route.path) || route.path === "/*") {
            return "µWS cannot match this mount path on its own";
        }
        if (this.inside.has(mounted)) {
            return "the router is mounted inside its own tree";
        }
        const chain = router._optimizeRoute(route, router._routes);
        if (!chain) {
            return "something before it in the same router overlaps its paths";
        }
        const pathToMount = chain.slice(0, -1);
        const guards = guardsInside(router, route, pathPrefix, pathToMount, outerGuards);
        if (guards === null) {
            return "a path written before it cannot be read segment by segment";
        }
        route._walkedInto = true;
        const mount = {
            ...route,
            callbacks: [],
            callbackKinds: [],
            keepMount: true,
            // a mounted sub-app becomes req.app during its dispatch
            mountApp: mounted._isApplication ? mounted : undefined
        };
        this.inside.add(mounted);
        this.walk(mounted, {
            pathPrefix: pathPrefix + route.path,
            chainPrefix: [...chainPrefix, ...pathToMount, mount],
            outerGuards: guards
        });
        this.inside.delete(mounted);
        return null;
    }

    /**
     * Hands one route to µWS, when it can be reached by path alone.
     *
     * @param {Router} router
     * @param {RouteEntry} route
     * @param {Position} position
     * @returns {string|null} why it stays generic
     */
    registerLeaf(router, route, position) {
        const { pathPrefix, chainPrefix } = position;
        const reason = this.whyNotNative(router, route, position);
        if (reason !== null) {
            return reason;
        }
        const leafChain = router._optimizeRoute(route, router._routes);
        if (!leafChain) {
            return "something before it in the same router overlaps its paths";
        }
        if (route.method === "GET" && this.headEntersOuterGuard(route, position)) {
            route._headGeneric = true;
        }
        // an earlier parameter route in the same router would take this literal path
        const shadow = leafChain[leafChain.length - 2];
        if (
            shadow &&
            !shadow.use &&
            shadow.method === route.method &&
            shadow.path !== route.path &&
            shadow.pattern instanceof RegExp
        ) {
            return `the parameter route ${shadow.path} is written before it`;
        }
        // a pathless mount adds nothing to the path and everything to the chain
        const chain = chainPrefix.length > 0 ? [...chainPrefix, ...leafChain] : leafChain;
        if (pathPrefix) {
            this.registerUnderPrefix(route, chain, pathPrefix);
        } else {
            this.root._registerUwsRoute(route, chain);
        }
        return null;
    }

    /**
     * What keeps a route off µWS before its chain is looked at.
     *
     * @param {Router} router
     * @param {RouteEntry} route
     * @param {Position} position
     * @returns {string|null}
     */
    whyNotNative(router, route, { pathPrefix, outerGuards }) {
        if (!supportedUwsMethods.has(route.method)) {
            return `µWS does not serve ${route.method}`;
        }
        if (!canBeOptimized(route.path) && !canBeOptimizedWithParams(route.path)) {
            return "µWS cannot match this path on its own";
        }
        // Inside a mounted router, only when nothing after it could answer the same path,
        // literal routes included: uWS picks by specificity, Express by order, so a
        // `get("/a", next())` before `get("/:x")` answered 404. Fuzzer seed 221940161
        if (pathPrefix && router._isFollowedByAnOverlap(route, router._routes)) {
            return "a route after it in the same mounted router could answer the same paths";
        }
        if (typeof route.path !== "string") {
            return null;
        }
        const path = pathPrefix + route.path;
        if (this.uwsRoutes.length > 0) {
            const strict = (route.owner ?? router)._strictRouting();
            const taken = uwsRouteTakes(this.uwsRoutes, route.method, path, strict);
            if (taken) {
                return `app.uws("${taken.uwsMethod}", "${taken.path}") answers the same paths first`;
            }
        }
        // something written before the mount that could answer this path, which µWS
        // would never give its turn
        const guard = outerGuards.find((g) => shadowsLeaf(g, path, route));
        return guard ? `${guard.path} is written before the mount it is in and answers the same paths` : null;
    }

    /**
     * Whether a HEAD would enter a route of another verb written before the mount, see headEnters.
     *
     * @param {RouteEntry} route
     * @param {Position} position
     * @returns {boolean}
     */
    headEntersOuterGuard(route, { pathPrefix, outerGuards }) {
        return typeof route.path === "string" && outerGuards.some((g) => headEntersGuard(g, pathPrefix + route.path));
    }

    /**
     * Registers a copy of the route with its whole path, and gives the original what listen()
     * settled: the chain and the profile hold that one.
     *
     * @param {RouteEntry} route
     * @param {RouteEntry[]} chain
     * @param {string} pathPrefix
     */
    registerUnderPrefix(route, chain, pathPrefix) {
        const path = pathPrefix + route.path;
        const registered = { ...route, path, pattern: path, optimizedRouter: true };
        if (route._caseGuards) {
            // compared against the whole path µWS matched, prefix included
            registered._caseGuards = route._caseGuards.map((/** @type {string} */ p) => pathPrefix + p);
        }
        this.root._registerUwsRoute(registered, chain);
        route.optimizedParams = registered.optimizedParams;
        route.optimizedPath = registered.optimizedPath;
        route._native = registered._native;
    }
}

/**
 * Hands every route reachable by path alone to the native uWS router, walking into mounted
 * routers with their prefix. Runs once, at listen.
 *
 * @param {Router} root the application; a plain router has no uwsApp
 */
function compileOptimizedRoutes(root) {
    // off, every request walks the ordinary chain: `npm run fuzz -- --self` compares the two
    if (!root.uwsApp || root.get("native routes") === false) {
        return;
    }
    new TableWalk(root).walk(root, { pathPrefix: "", chainPrefix: [], outerGuards: [] });
}

// what a route that skips nothing is registered with, only read
const NO_SKIPS = { skipHeaders: false, skipQuery: false };

// the names µWS has for two of the methods, the others are the same in lowercase
const UWS_METHODS = /** @type {Record<string, string>} */ ({ ALL: "any", DELETE: "del" });

/**
 * Where a granted skip is remembered, so a middleware added after listen can take it back.
 *
 * @param {Router} router
 * @param {import("./router-utils.js").SkipHolder} holder
 */
function rememberSkips(router, holder) {
    (router._skipPresets ??= new Set()).add(holder);
}

/**
 * The constants of a literal registration, with the skips it was granted.
 *
 * @param {Router} router
 * @param {string} path
 * @param {string} method
 * @param {Skips} skips
 * @returns {import("./router-utils.js").NativePreset}
 */
function presetWith(router, path, method, skips) {
    const preset = nativePreset(path, method);
    if (skips.skipHeaders || skips.skipQuery) {
        preset.skipHeaders = skips.skipHeaders;
        preset.skipQuery = skips.skipQuery;
        rememberSkips(router, preset);
    }
    return preset;
}

/**
 * The same for a registration without a preset, a parameterised or "any" one.
 *
 * @param {Router} router
 * @param {string|null} method null for "any"
 * @param {Skips} skips
 * @returns {import("./router-utils.js").SkipHolder|undefined}
 */
function holderWith(router, method, { skipHeaders, skipQuery }) {
    if (!skipHeaders && !skipQuery && method === null) {
        return undefined;
    }
    const holder = { skipHeaders, skipQuery, method, isOptions: method === "OPTIONS", isHead: method === "HEAD" };
    if (skipHeaders || skipQuery) {
        rememberSkips(router, holder);
    }
    return holder;
}

/**
 * The function µWS calls for a registration. What is inside the returned one runs on every
 * native request; everything above it once, at listen().
 *
 * @param {Router} router
 * @param {RouteEntry} route
 * @param {(string|RegExp)[]|null} caseGuards
 * @param {RouteEntry[]} chain
 * @param {import("./router-utils.js").NativePreset|undefined} preset
 * @param {import("./router-utils.js").SkipHolder|undefined} skipHolder
 * @returns {(res: UwsResponse, req: UwsRequest) => unknown}
 */
function nativeHandler(router, route, caseGuards, chain, preset, skipHolder) {
    // Falling back resumes after the mount, not the leaf: an error handler declared before the
    // mount must not catch what the router threw
    const skipUntil = chain.find((r) => r.keepMount) ?? chain[chain.length - 1];
    const optimizedParams = route.optimizedParams;
    // no promise pair, nativeDone and nativeFail defer their epilogues to a microtask
    return (res, req) => {
        // a tracer sees the mounts as express runs them, and the chain has them flattened; node's
        // server channels are published on the generic path
        if (observed()) {
            return /** @type {Application} */ (router)._serveGeneric(res, req);
        }
        // an earlier literal in another case is that route's, which this chain lacks
        if (caseGuards !== null && anyGuardHits(caseGuards, req.getUrl())) {
            return /** @type {Application} */ (router)._serveGeneric(res, req);
        }
        const request = router.handleRequest(res, req, preset, skipHolder);
        const response = request.res;
        if (request._mustRefuse === true) {
            return router._refuseRequest(response);
        }
        if (optimizedParams) {
            // slicing them out of the path instead measured a wash. The index is one the
            // registered path declares, so the value is never undefined
            const values = new Array(optimizedParams.length);
            for (let i = 0; i < values.length; i++) {
                values[i] = /** @type {string} */ (req.getParameter(i));
            }
            request.optimizedParams = values;
        }
        const walk = new Walk(router, request, response, chain, true, skipUntil, nativeDone, nativeFail);
        try {
            walk.dispatch(0);
        } catch (err) {
            nativeFail.call(walk, err);
        } finally {
            // a body nobody collected streams into the request, registered before this returns
            request._settleBody();
            // after this line writes are outside uWS's own cork
            response._corkNeeded = true;
            // an abort can only arrive after this callback returns
            if (!response.finished) {
                router._armAbort(res, response);
            }
        }
    };
}

/**
 * Which copies the GET and the HEAD registration may leave out: GET and HEAD only, every callback
 * and every error handler passing usage.js, and no response method replaced, since usage.js reads
 * the handler and not the methods it calls. The etag setting is not a condition: the skip branch
 * reads the conditional pair by name anyway.
 *
 * @param {Router} router
 * @param {RouteEntry} route
 * @param {RouteEntry[]} getChain
 * @param {RouteEntry[]} headChain
 * @returns {{getSkips: Skips, headSkips: Skips}}
 */
function grantSkips(router, route, getChain, headChain) {
    if (route.method !== "GET" || responsePatched(responseProtoOf(router, route))) {
        return { getSkips: NO_SKIPS, headSkips: NO_SKIPS };
    }
    const onError = (router._errorUsage ??= errorHandlersUsage(router));
    // a terminal next() may only fall into the framework's own 404
    const owner = route.owner ?? router;
    const noLaterMatch = !owner._isFollowedByAnOverlap.call(owner, route, owner._routes);
    const getSkips = chainUsage(getChain, noLaterMatch, onError);
    const headSkips = headChain === getChain ? getSkips : chainUsage(headChain, noLaterMatch, onError);
    return { getSkips, headSkips };
}

/**
 * @param {Router} router
 * @param {RouteEntry} route
 * @returns {any} the response prototype the route really runs under, which sees a patched method
 */
function responseProtoOf(router, route) {
    return route.owner?.response ?? /** @type {Application} */ (router).response;
}

/**
 * Whether the handler may be compiled into a uWS response, before its source is read.
 *
 * @param {Router} router
 * @param {RouteEntry} route
 * @param {RouteEntry[]} optimizedPath
 * @param {(string|RegExp)[]|null} caseGuards
 * @returns {boolean}
 */
function mayCompile(router, route, optimizedPath, caseGuards) {
    const responseProto = responseProtoOf(router, route);
    return (
        optimizedPath.length === 1 && // no middleware in front
        route.callbacks.length === 1 &&
        typeof route.callbacks[0] === "function" &&
        route.paramCallbacks.size === 0 && // a param callback has to run
        // a parameter that cannot be decoded is a 400, which nothing runs to raise here
        (route.optimizedParams === undefined || router.get("declarative request values")) &&
        // no javascript runs, so no case guard could
        caseGuards === null &&
        !resDecMethods.some((method) => resCodes[method] !== responseProto[method].toString()) && // no patched methods
        router.get("declarative responses") &&
        // a response uWS writes runs no handler, so a tracer listening at listen() would miss it
        !observed()
    );
}

/**
 * Hands one route to µWS with the chain that runs in front of it: up to four registrations, the
 * path and its trailing-slash twin, and for a GET the HEAD of both.
 *
 * @param {Router} router
 * @param {RouteEntry} route
 * @param {RouteEntry[]} optimizedPath the routes to run, in order, ending with this one
 */
function registerUwsRoute(router, route, optimizedPath) {
    const method = UWS_METHODS[route.method] ?? route.method.toLowerCase();
    if (route.path.includes(":")) {
        route.optimizedParams = route.path.match(regExParam).map((/** @type {string} */ p) => internalized(p.slice(1)));
    }
    route.optimizedPath = optimizedPath;
    // see _optimizeRoute; matched insensitively, that is the folding the guard exists for
    const caseGuards = route._caseGuards
        ? route._caseGuards.map((/** @type {string} */ p) =>
              needsConversionToRegex(p) ? patternToRegex(p, false, false) : p.toLowerCase()
          )
        : null;
    // a HEAD route in a GET route's chain is for the head registration only
    const withoutHead =
        route.method === "GET" ? optimizedPath.filter((r) => r.all || r.method !== "HEAD") : optimizedPath;
    const getChain = withoutHead.length === optimizedPath.length ? optimizedPath : withoutHead;
    const { getSkips, headSkips } = grantSkips(router, route, getChain, optimizedPath);

    // a literal registration knows path and method, "any" and a parameterised one stay dynamic
    const canPreset = !route.optimizedParams && method !== "any";
    // one handler per registration: a preset is of one path and one method
    /** @param {string} path */
    const getHandler = (path) => {
        const preset = canPreset ? presetWith(router, path, route.method, getSkips) : undefined;
        const holder = preset ?? holderWith(router, method === "any" ? null : route.method, getSkips);
        return nativeHandler(router, route, caseGuards, getChain, preset, holder);
    };
    /** @param {string} path */
    const headHandler = (path) => {
        const preset = canPreset ? presetWith(router, path, "HEAD", headSkips) : undefined;
        const holder = preset ?? holderWith(router, "HEAD", headSkips);
        return nativeHandler(router, route, caseGuards, optimizedPath, preset, holder);
    };

    const compilable = mayCompile(router, route, optimizedPath, caseGuards);
    const compiled = compilable ? compileDeclarative(route.callbacks[0], router) : false;
    // a compiled response reads the parameters by name, a handler by index
    const uwsPath = compilable ? route.path : route.path.replace(regExParam, ":x");

    // what listen() settled, for `npx fulmine profile`
    route._native = {
        path: uwsPath,
        declarative: compiled !== false,
        skipHeaders: getSkips.skipHeaders === true,
        skipQuery: getSkips.skipQuery === true,
        ahead: optimizedPath.length - 1,
        guards: caseGuards ? caseGuards.length : 0
    };

    const { uwsApp } = router;
    const withHead = method === "get" && !route._headGeneric;
    const fn = compiled || getHandler(route.path);
    uwsApp[method](uwsPath, fn);
    // the route's own router decides: a { strict: true } router on a non-strict app does not answer /things/
    if (!(route.owner ?? router)._strictRouting() && !route.path.endsWith("/")) {
        // without a preset the handler has no path in it and the twin shares it
        uwsApp[method](uwsPath + "/", compiled || !canPreset ? fn : getHandler(route.path + "/"));
        if (withHead) {
            uwsApp.head(uwsPath + "/", headHandler(route.path + "/"));
        }
    }
    if (withHead) {
        uwsApp.head(uwsPath, headHandler(route.path));
    }
}

module.exports = { useRouterClass, optimizeRoute, compileOptimizedRoutes, registerUwsRoute };
