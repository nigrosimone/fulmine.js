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

const { pathsCanOverlap, regexpGroupKeys, UNREAD_PARAMS } = require("./utils.js");
const { getPatternMeta, EMPTY_REGEX } = require("./path-regex.js");
const Response = require("./response.js");
const Request = require("./request.js");
const { METHODS } = require("http");
const { tracing } = require("./tracing.js");
const { callbackUsage } = require("./usage.js");
const { bodyAbortedError } = require("./body-parser.js");
const { isAsciiTarget } = require("./request-utils.js");

// The types of the routing files: nothing runs here, the type checker and the editor read them.

/** @typedef {import("./walk.js")} Walk */
/** @typedef {import("./router.js")} Router */

/**
 * One entry of a router's table as createRoute builds it, loose: the optimizer hangs more fields
 * on it after registration.
 * @typedef {any} RouteEntry
 */

/**
 * The constants every request to a literal registration shares, see nativePreset.
 * @typedef {object} NativePreset
 * @property {string} path
 * @property {string} method
 * @property {boolean} endsWithSlash
 * @property {string} opPath
 * @property {boolean} isOptions
 * @property {boolean} isHead
 * @property {boolean} skipHeaders taken back by a middleware added after listen, see _skipPresets
 * @property {boolean} skipQuery the same, for the query
 */

/**
 * Where a granted header skip lives: the preset for a literal registration, a holder of its own
 * for a parameterised one, see holderWith in optimizer.js.
 * @typedef {object} SkipHolder
 * @property {boolean} skipHeaders
 * @property {boolean} skipQuery
 * @property {string|null} method
 * @property {boolean} isOptions
 * @property {boolean} isHead
 */

/**
 * An earlier registration a mount is guarded by, see guardsInside.
 * @typedef {{path: string, use: boolean, method: string, all: boolean, params: boolean}} MountGuard
 */

/**
 * What a layer's matcher answers, path-to-regexp's match() as router 2 calls it.
 * @typedef {{path: string, params: Record<string, unknown>}|false} LayerMatch
 */

/**
 * What Layer#match answers, as router 2.3: the values of this match, nothing kept on the layer.
 * @typedef {{params: Record<string, unknown>, path: string, keys: string[], pattern: unknown}|false} LayerResult
 */

/**
 * A websocket registration, kept until listen() hands it to µWS.
 * @typedef {{path: string, behavior: Record<string, unknown>, owner: Router}} WsRoute
 */

// whether a registered path could be asked for in another case, see _optimizeRoute
const HAS_LETTER = /[a-zA-Z]/;

/**
 * Whether an earlier route would have answered this path had case not mattered: a folded string
 * for a literal, an insensitive pattern for a path with parameters. The string is compared
 * character by character, not through toLowerCase: saying no must allocate nothing on this path.
 *
 * @param {(string|RegExp)[]} guards
 * @param {string} path the path as it arrived
 * @returns {boolean}
 */
function anyGuardHits(guards, path) {
    for (let i = 0; i < guards.length; i++) {
        const guard = guards[i];
        if (typeof guard !== "string") {
            if (guard.test(path)) {
                return true;
            }
            continue;
        }
        // a registered path also answers with one trailing slash under the default routing, so
        // "/X1/" is a case variant of "/x1" as much as "/X1". Erring wide costs nothing, a hit only
        // hands the request to the generic router
        const slashed = path.length === guard.length + 1 && path.charCodeAt(guard.length) === 0x2f;
        if (guard.length !== path.length && !slashed) {
            continue;
        }
        let same = true;
        for (let j = 0; j < guard.length; j++) {
            let code = path.charCodeAt(j);
            // A to Z only, express's fold
            if (code >= 65 && code <= 90) {
                code += 32;
            }
            if (code !== guard.charCodeAt(j)) {
                same = false;
                break;
            }
        }
        if (same) {
            return true;
        }
    }
    return false;
}

// every method the declarative compiler can emit: a patched one disables compilation
/** @type {Record<string, string>} */
const resCodes = {},
    resDecMethods = /** @type {const} */ ([
        "set",
        "setHeader",
        "header",
        "send",
        "end",
        "append",
        "status",
        "json",
        "sendStatus"
    ]);
for (const method of resDecMethods) {
    resCodes[method] = Response.prototype[method].toString();
}

// what Response.prototype holds before any application touches it
const ownResponse = new Map(
    Object.getOwnPropertyNames(Response.prototype).map((name) => [
        name,
        Object.getOwnPropertyDescriptor(Response.prototype, name)
    ])
);

// Set to true on a replacement method by the library that wrote it: the method reads nothing of the
// request that usage.js refuses, the conditional pair aside, which the skip branch keeps
const READS_NO_REQUEST = Symbol.for("fulmine.readsNoRequest");

/**
 * Whether the property is a function that declares READS_NO_REQUEST.
 *
 * @param {object} level
 * @param {string} name
 * @returns {boolean}
 */
function declaredSafe(level, name) {
    const value = Object.getOwnPropertyDescriptor(level, name)?.value;
    return typeof value === "function" && value[READS_NO_REQUEST] === true;
}

/**
 * Whether a method of this response prototype is not ours: it may read the request in ways
 * usage.js never saw, so the header and query skips cannot be granted. Only a replaced name
 * counts. An added one is reached by a handler that names it, and usage.js refuses that handler
 * already, so `app.response.ok = ...` costs the skip of the routes calling it, not of every route.
 *
 * @param {object} proto an application's response prototype
 * @returns {boolean}
 */
function responsePatched(proto) {
    for (let level = proto; level !== null && level !== Response.prototype; level = Object.getPrototypeOf(level)) {
        for (const name of Object.getOwnPropertyNames(level)) {
            if (name !== "constructor" && name in Response.prototype && !declaredSafe(level, name)) {
                return true;
            }
        }
    }
    const inherited = Object.getPrototypeOf(Response.prototype);
    for (const name of Object.getOwnPropertyNames(Response.prototype)) {
        const now = Object.getOwnPropertyDescriptor(Response.prototype, name);
        const was = ownResponse.get(name);
        const replaced = was
            ? now?.value !== was.value || now?.get !== was.get || now?.set !== was.set
            : name in inherited;
        if (replaced && !declaredSafe(Response.prototype, name)) {
            return true;
        }
    }
    // a deleted method falls through to the base class, which is not what usage.js knows either
    for (const name of ownResponse.keys()) {
        if (!Object.prototype.hasOwnProperty.call(Response.prototype, name)) {
            return true;
        }
    }
    return false;
}

// a route's own layer in route.stack answers "/" alone, the trailing slash allowed, as router 2's does
const ROUTE_STACK_PATH = /^\/\/?$/;

/**
 * A layer as router 2.3 makes it, for app.router.stack, router.stack and route.stack: its fields
 * and methods, for the route listers that read matchers and the code that runs a layer by hand.
 */
class Layer {
    /** the path of this route when rawPath is a list, what match() answers as pattern */
    #pattern;

    /**
     * @param {Function} handle
     * @param {string} name
     * @param {unknown} rawPath the path as written, a list flattened
     * @param {unknown} pattern the piece of it this layer matches
     * @param {boolean} slash a use with no path, which matches every path
     * @param {(path: string) => LayerMatch} matcher
     */
    constructor(handle, name, rawPath, pattern, slash, matcher) {
        this.handle = handle;
        this.name = name;
        this.rawPath = rawPath;
        this.slash = slash;
        this.matchers = [matcher];
        this.#pattern = pattern;
    }

    /**
     * What the layer matches of the path, or false, as router 2.3 answers it.
     *
     * @param {string|null|undefined} path
     * @returns {LayerResult}
     */
    match(path) {
        if (path == null) {
            return false;
        }
        if (this.slash) {
            return { params: {}, path: "", keys: [], pattern: this.rawPath };
        }
        const match = this.matchers[0](path);
        if (!match) {
            return false;
        }
        return { params: match.params, path: match.path, keys: Object.keys(match.params), pattern: this.#pattern };
    }

    /**
     * Runs an error handler, as router 2 does: a rejected promise goes to next().
     *
     * @param {unknown} error
     * @param {any} req
     * @param {any} res
     * @param {(err?: unknown) => void} next
     */
    handleError(error, req, res, next) {
        const fn = this.handle;
        if (fn.length !== 4) {
            return next(error);
        }
        try {
            settle(fn(error, req, res, next), next);
        } catch (err) {
            next(err);
        }
    }

    /**
     * Runs a request handler, as router 2 does.
     *
     * @param {any} req
     * @param {any} res
     * @param {(err?: unknown) => void} next
     */
    handleRequest(req, res, next) {
        const fn = this.handle;
        if (fn.length > 3) {
            return next();
        }
        try {
            settle(fn(req, res, next), next);
        } catch (err) {
            next(err);
        }
    }
}

/**
 * A handler's promise that rejects goes to next(), as router 2 sends it.
 *
 * @param {unknown} ret what the handler returned
 * @param {(err?: unknown) => void} next
 */
function settle(ret, next) {
    if (
        ret !== null &&
        (typeof ret === "object" || typeof ret === "function") &&
        typeof (/** @type {any} */ (ret).then) === "function"
    ) {
        /** @type {any} */ (ret).then(null, (/** @type {unknown} */ error) =>
            next(error || new Error("Rejected promise"))
        );
    }
}

/**
 * A layer's rawPath: the path as written, a list flattened, a pathless use "/".
 *
 * @param {RouteEntry} route
 * @returns {unknown}
 */
function writtenPath(route) {
    const written = route.exposed.path;
    return Array.isArray(written) ? written.flat(Infinity) : route.rawPath;
}

/**
 * The layer Express makes for one mounted handler, with the name a caller matches on.
 *
 * @param {RouteEntry} route
 * @param {Function & {_routes?: RouteEntry[], _isApplication?: boolean}} callback a handler or a
 *   mounted router
 * @returns {Layer}
 */
function layerFor(route, callback) {
    // express names its own handles "app" and "router"
    const name = Array.isArray(callback._routes)
        ? callback._isApplication
            ? "app"
            : "router"
        : callback.name || "<anonymous>";
    const layer = /** @type {Layer & {route: undefined}} */ (
        new Layer(callback, name, writtenPath(route), route.rawPath, route.pattern === EMPTY_REGEX, matcherFor(route))
    );
    layer.route = undefined;
    route._layers.set(callback, layer);
    return layer;
}

/**
 * The layer Express makes for a route: a handle named `handle` running the route's handlers.
 *
 * @param {RouteEntry} route
 * @returns {Layer}
 */
function routeLayer(route) {
    /**
     * @param {Request} req
     * @param {Response} res
     * @param {(err?: unknown) => void} next
     */
    const handle = function handle(req, res, next) {
        let index = 0;
        /** @param {unknown} [err] */
        const step = (err) => {
            const callback = route.callbacks[index++];
            if (callback === undefined) {
                return next(err);
            }
            const isErrorHandler = callback.length === 4;
            if ((err === undefined || err === null) === isErrorHandler) {
                return step(err);
            }
            try {
                return isErrorHandler ? callback(err, req, res, step) : callback(req, res, step);
            } catch (thrown) {
                return step(thrown);
            }
        };
        step();
    };
    const layer = /** @type {Layer & {route: unknown}} */ (
        new Layer(handle, "handle", writtenPath(route), route.rawPath, false, matcherFor(route))
    );
    layer.route = route.exposed;
    return layer;
}

/**
 * A layer of route.stack, one per handler per verb.
 *
 * @param {Function} handle
 * @param {string|undefined} method
 * @returns {Layer & {method: string|undefined}}
 */
function routeStackLayer(handle, method) {
    const layer = /** @type {Layer & {method: string|undefined}} */ (
        new Layer(handle, handle.name || "<anonymous>", "/", "/", false, (path) =>
            ROUTE_STACK_PATH.test(String(path)) ? { path: String(path), params: Object.create(null) } : false
        )
    );
    layer.method = method;
    return layer;
}

/**
 * The matcher of a route's layer: what this router would match, with the params and, for a mount,
 * the part of the path it consumes. Colyseus asks match("/"), route listers call matchers[0].
 *
 * @param {RouteEntry} route
 * @returns {(path: string) => LayerMatch}
 */
function matcherFor(route) {
    // a pathless use: router 2's matcher takes "/" alone, match() answers every path through slash
    if (route.pattern === EMPTY_REGEX) {
        return (path) => (String(path) === "/" ? { path: "/", params: Object.create(null) } : false);
    }
    // an application's own RegExp is matched by router 2 itself, which answers params first
    const ownRegExp = typeof route.pattern !== "string" && getPatternMeta(route.pattern) === undefined;
    return (path) => {
        const req = /** @type {any} */ ({ _opPath: String(path) });
        const owner = route.owner;
        if (!owner._pathMatches(route, req)) {
            return false;
        }
        // path-to-regexp's params have no prototype, router 2's own RegExp matcher fills a plain object
        const params = ownRegExp ? {} : Object.create(null);
        if (typeof route.pattern !== "string") {
            Object.assign(params, owner._extractParams(route.pattern, req._opPath));
        }
        const matched = route.use ? req._opPath.slice(0, mountPrefixLength(route, req)) : req._opPath;
        return ownRegExp ? { params, path: matched } : { path: matched, params };
    };
}

/**
 * The native handler's resolve, this.resolve(matched) with the walk as receiver: the promise
 * _routeRequest allocates is for callers that await, and the uWS handler never did. The 404
 * epilogue stays on a microtask, so a middleware writing after next() still wins headersSent.
 * @this {Walk}
 * @param {RouteEntry|false} matched what the walk ended on, as the resolve receives it
 */
function nativeDone(matched) {
    if (this.settled) {
        return;
    }
    this.settled = true;
    if (!matched) {
        queueMicrotask(() => {
            const response = this.res;
            // a 404 after the head is left as it is, an error after it closes the connection, as
            // express's final handler does
            if (response.aborted || (response.headersSent && !this.req._error)) {
                return;
            }
            try {
                this.router._endUnmatched(this.req, response);
            } catch (err) {
                if (response.aborted || response.finished) {
                    logError(this.router, err);
                } else {
                    this.router._handleError(err, null, this.req, response);
                }
            }
        });
    }
}

/**
 * The native handler's reject: a 500 as express's final handler, deferred like the resolve.
 * @this {Walk}
 * @param {unknown} err
 */
function nativeFail(err) {
    if (this.settled) {
        return;
    }
    this.settled = true;
    queueMicrotask(() => {
        const response = this.res;
        if (response.aborted || response.finished) {
            logError(this.router, err);
        } else {
            this.router._handleError(err, null, this.req, response);
        }
    });
}

/**
 * How much of the path a mount takes: what its own pattern matched, on the same fixed-up path
 * _pathMatches tested. Counted per mount and not composed over the stack: a mount written as an
 * optional group composes into a pattern the path no longer satisfies.
 *
 * @param {RouteEntry} route
 * @param {Request} req
 * @returns {number}
 */
function mountPrefixLength(route, req) {
    // pathless, most middleware is
    if (route.pattern === EMPTY_REGEX) {
        return 0;
    }
    // a literal mount's constant, see createRoute
    if (route.mountLen !== undefined) {
        return route.mountLen;
    }
    if (typeof route.pattern === "string") {
        return route.pattern.length;
    }
    const path = req._opPath;
    const matched = route.pattern.exec(path === "" ? "/" : path);
    if (!matched) {
        return 0;
    }
    const taken = Math.min(matched[0].length, path.length);
    // path-to-regexp lets a mount take the slash that ends the path, `(?:\/$)?`, which only shows
    // when the piece already ends with one: /{:o} on "//" takes both and reads back as baseUrl
    // "/". An application's own RegExp matches as written
    if (
        taken + 1 === path.length &&
        path.charCodeAt(taken) === 0x2f &&
        path.charCodeAt(taken - 1) === 0x2f &&
        getPatternMeta(route.pattern) !== undefined
    ) {
        return taken + 1;
    }
    return taken;
}

/**
 * Writes the path the routes below a mount see, the root as "/" as express hands it over.
 *
 * @param {Request} req
 */
function setMountedPath(req) {
    req._opPath = req._consumed === 0 ? req._originalPath : req._originalPath.slice(req._consumed);
    req._opPathLower = null;
    req.url = req._opPath === "" ? "/" + req.urlQuery : req._opPath + req.urlQuery;
    req._path = req._opPath === "" ? "/" : req._opPath;
    req._lastUrl = req.url;
}

// req.path off the prototype, for an adopted plain request; enumerable as express's is
const PATH_PROPERTY = {
    .../** @type {PropertyDescriptor} */ (Object.getOwnPropertyDescriptor(Request.prototype, "path")),
    enumerable: true
};

// and req.params, which the routes write as _params
const PARAMS_PROPERTY = {
    .../** @type {PropertyDescriptor} */ (Object.getOwnPropertyDescriptor(Request.prototype, "params")),
    enumerable: true
};

// and the two the walk calls on a rewrite, which an adopted request has no prototype to find
const ABSORB_URL = Request.prototype._absorbUrlRewrite;
const ABSORB_METHOD = Request.prototype._absorbMethodRewrite;

const NO_PARAM_NAMES = /** @type {string[]} */ ([]);

/**
 * The parameter names a route captures with its own pattern, the set express runs param
 * callbacks for. A name inherited through mergeParams belongs to the mount's router: reading
 * req.params ran a callback for it too and turned a 200 into a 500. Kept per route.
 *
 * @param {RouteEntry} route
 * @returns {string[]}
 */
function ownParamNames(route) {
    let names = route._ownParamNames;
    if (names !== undefined) {
        return names;
    }
    if (route.optimizedParams) {
        names = route.optimizedParams;
    } else if (route.pattern instanceof RegExp) {
        const meta = getPatternMeta(route.pattern);
        // outputNames is what _extractParams writes; an application's RegExp has its groups
        names = meta ? meta.outputNames : regexpGroupKeys(route.pattern);
    } else {
        names = NO_PARAM_NAMES;
    }
    route._ownParamNames = names;
    return names;
}

/**
 * Whether this route's own router asks for the mounts' parameters: express asks each router in
 * turn, a plain router inside a mergeParams one does not read them.
 *
 * @param {RouteEntry} route
 * @param {Router} fallback the router dispatching, when the route names no owner
 * @returns {boolean}
 */
function mergesParams(route, fallback) {
    const owner = route.owner ?? fallback;
    return Boolean(owner?._settings?.mergeParams);
}

const LITERAL_START = /^[^:*{\\]*/;

/**
 * The text every match of a compiled path starts with: "/users" for "/users/:id" and "/users{/:id}".
 * Without its last slash, an optional part can leave it out.
 *
 * @param {string|RegExp} path as registered
 * @returns {string} "" for a RegExp and for a text not in ASCII, whose case a regex folds its own way
 */
function literalStart(path) {
    if (typeof path !== "string" || !isAsciiTarget(path)) {
        return "";
    }
    return /** @type {RegExpExecArray} */ (LITERAL_START.exec(path))[0].replace(/\/+$/, "");
}

const EMPTY_INDICES = /** @type {number[]} */ ([]);

/**
 * The generic scan's index: route positions by folded literal pattern, everything else ("/*"
 * included) in alwaysVisit.
 *
 * @param {RouteEntry[]} routes the router's own table
 * @param {boolean} caseFlag the frozen case-sensitivity flag
 * @returns {{map: Map<string, number[]>, alwaysVisit: number[]}}
 */
function buildLiteralIndex(routes, caseFlag) {
    const map = new Map();
    const alwaysVisit = [];
    for (let i = 0; i < routes.length; i++) {
        const pattern = routes[i].pattern;
        if (typeof pattern === "string" && pattern !== "/*") {
            const key = caseFlag ? pattern : routes[i].patternLower;
            const list = map.get(key);
            if (list === undefined) {
                map.set(key, [i]);
            } else {
                list.push(i);
            }
        } else {
            alwaysVisit.push(i);
        }
    }
    return { map, alwaysVisit };
}

/**
 * The position of the first value >= from in an ascending list, list.length when there is none.
 *
 * @param {number[]} list
 * @param {number} from
 * @returns {number}
 */
function firstAtLeast(list, from) {
    // a scan from the start, the common case, needs no search
    if (list.length === 0 || list[0] >= from) {
        return 0;
    }
    let low = 0;
    let high = list.length;
    while (low < high) {
        const mid = (low + high) >> 1;
        if (list[mid] < from) {
            low = mid + 1;
        } else {
            high = mid;
        }
    }
    return low;
}

/**
 * The route's own params merged with the mounts', outer first, own last. Numbered captures
 * shift rather than overwrite, as in express.
 *
 * @param {Record<string, any>} own what this route's own pattern captured
 * @param {Record<string, any>[]} stack the mounts, outermost first
 * @returns {Record<string, any>}
 */
function mergeParams(own, stack) {
    // a plain object, as express's Object.assign({}, parent): only unmerged params have a null prototype
    /** @type {Record<string, any>} */
    const merged = {};
    for (const params of stack) {
        Object.assign(merged, params);
    }
    if (own[0] !== undefined && merged[0] !== undefined) {
        let count = 0;
        while (merged[count] !== undefined) {
            count++;
        }
        let last = 0;
        while (own[last] !== undefined) {
            last++;
        }
        for (last--; last >= 0; last--) {
            own[last + count] = own[last];
            if (last < count) {
                delete own[last];
            }
        }
    }
    return Object.assign(merged, own);
}

/**
 * The scheme and authority of an absolute request target, "" for the ordinary kind: express
 * matches on the path and leaves req.url as it arrived.
 *
 * @param {string} url
 * @returns {string}
 */
function protohostOf(url) {
    if (url.length === 0 || url.charCodeAt(0) === 0x2f) {
        return "";
    }
    const searchIndex = url.indexOf("?");
    const pathLength = searchIndex === -1 ? url.length : searchIndex;
    const fqdnIndex = url.slice(0, pathLength).indexOf("://");
    if (fqdnIndex === -1) {
        return "";
    }
    const slash = url.indexOf("/", fqdnIndex + 3);
    return slash === -1 ? url : url.slice(0, slash);
}

/**
 * Fills in what dispatch reads on a plain object driven through `router.handle({ url, method })`,
 * as express's own tests do. req.url becomes an accessor: the router writes plain paths, a
 * reader sees the absolute URI, and the protohost stays out of the dispatch.
 *
 * @param {any} req the plain object a caller drove the router with, not one of our requests
 * @param {Router} router
 */
function adoptPlainRequest(req, router) {
    const arrived = typeof req.url === "string" ? req.url : "";
    const protohost = protohostOf(arrived);
    let raw = arrived.slice(protohost.length);
    if (protohost !== "") {
        Object.defineProperty(req, "url", {
            configurable: true,
            enumerable: true,
            get() {
                return protohost + raw;
            },
            set(value) {
                const written = String(value);
                raw = written.startsWith(protohost) ? written.slice(protohost.length) : written;
            }
        });
    }

    const queryIndex = raw.indexOf("?");
    const path = queryIndex === -1 ? raw : raw.slice(0, queryIndex);
    req.urlQuery = queryIndex === -1 ? "" : raw.slice(queryIndex);
    req._rawQuery = req.urlQuery.slice(1);
    req._path = path;
    Object.defineProperty(req, "path", PATH_PROPERTY);
    req._absorbUrlRewrite = ABSORB_URL;
    req._absorbMethodRewrite = ABSORB_METHOD;
    req.originalUrl = req.originalUrl ?? arrived;
    req._originalPath = path;
    req.endsWithSlash = path.charCodeAt(path.length - 1) === 0x2f;
    req._opPath = path;
    req._opPathLower = null;
    req._mayFailDecode = null;
    req._lastUrl = req.url;
    req._lastMethod = req.method;
    req._isOptions = req.method === "OPTIONS";
    req._isHead = req.method === "HEAD";
    req._params = req.params ?? UNREAD_PARAMS;
    Object.defineProperty(req, "params", PARAMS_PROPERTY);
    // null as in the Request constructor, the push sites materialise them
    req._stack = null;
    req._baseUrlLevels = null;
    req._consumed = 0;
    req._mountSlash = false;
    req._paramStack = null;
    req._matchedMethods = req._isOptions ? new Set() : null;
    req.routeCount = 1;
    req.app = req.app ?? router;
}

/**
 * express's logerror: the error about to be answered, whole as express 5.3 logs it so a cause or a
 * library's own fields show, quiet under `env: "test"`.
 *
 * @param {Router} router the router whose settings decide it
 * @param {any} err whatever was thrown, which need not be an Error
 * @returns {void}
 */
function logError(router, err) {
    if (err && router.get("env") !== "test") {
        console.error(err);
    }
}

/**
 * The uWS onAborted handler, bound to the response rather than a closure per request.
 * @this {Response}
 */
function onNativeAborted() {
    const response = this;
    const request = response.req;
    // node's wording, what body consumers match on
    /** @type {NodeJS.ErrnoException} */
    const err = new Error("aborted");
    err.code = "ECONNRESET";
    response.aborted = true;
    response.finished = true;
    // a parser still waiting for the body: it never arrived whole, and the error goes to its next()
    const parserNext = request._bodyClaimed;
    if (typeof parserNext === "function") {
        request._bodyClaimed = true;
        request.complete = false;
    }
    if (request.complete && (request.bodyRead || request.readableEnded)) {
        // read to its end, by a parser or off the stream: to node the request is over, not aborted
        request.destroy();
        response.destroy();
    } else {
        // node's order: 'aborted', the response destroyed ('close' once, a later write
        // ERR_STREAM_DESTROYED, no 'error'), then the request. The error only to a listener, a
        // destroy(err) without one takes down the process
        /** @type {{aborted?: boolean}} */ (request).aborted = true;
        request.emit("aborted");
        if (typeof parserNext === "function") {
            parserNext(bodyAbortedError(request));
        }
        response.destroy();
        request.destroy(request.listenerCount("error") > 0 ? err : undefined);
    }
    response.socket?.emit("error", err);
}

/**
 * The constants of a literal native registration, which the request constructor takes as given.
 *
 * @param {string} path the registered pattern
 * @param {string} method uppercase
 */
function nativePreset(path, method) {
    const endsWithSlash = path.charCodeAt(path.length - 1) === 0x2f;
    return {
        path,
        method,
        endsWithSlash,
        opPath: path,
        isOptions: method === "OPTIONS",
        isHead: method === "HEAD",
        // granted at registration, taken back by a middleware added after listen
        skipHeaders: false,
        skipQuery: false
    };
}

/**
 * What the error middleware under this router does, sub-apps included, as one usage.js mask: a
 * throw anywhere hands the request to it. 0 with none.
 *
 * @param {Router} router
 * @returns {number}
 */
function errorHandlersUsage(router) {
    let mask = 0;
    for (const route of router._routes) {
        for (const callback of route.callbacks) {
            // a callable sub-app is also a function, so the routes are looked for first
            if (callback && callback._routes) {
                mask |= errorHandlersUsage(callback);
            } else if (typeof callback === "function" && callback.length >= 4) {
                mask |= callbackUsage(callback);
            }
        }
    }
    return mask;
}

/**
 * @param {unknown[]} handlers what a registration was given, flattened
 * @param {string} [emptyMessage]
 */
function checkHandlers(handlers, emptyMessage = "argument handler is required") {
    if (handlers.length === 0) {
        throw new TypeError(emptyMessage);
    }
    for (const handler of handlers) {
        if (typeof handler !== "function") {
            throw new TypeError("argument handler must be a function");
        }
    }
}

// what a route's callback is, a number per hop instead of instanceof and length
const CALLBACK_PLAIN = 0;
const CALLBACK_ERROR = 1;
const CALLBACK_ROUTER = 2;

/**
 * Reports a parameter that will not decode, unless something is already being reported: express
 * keeps the first error (`layerError = layerError || match`). Overwriting replaced express.static's
 * Bad Request with the decode failure of a route further down that never ran. Found by the fuzzer.
 *
 * @param {Request} req
 * @param {RouteEntry} route
 * @param {unknown} err whatever decoding threw
 */
function raiseDecodeFailure(req, route, err) {
    if (req._error) {
        return;
    }
    raise(req, route, err);
}

/**
 * Puts an error in flight, with the route it came from: the error handlers before it are skipped.
 *
 * @param {Request} req
 * @param {RouteEntry} route
 * @param {unknown} err
 */
function raise(req, route, err) {
    req._error = err;
    req._errorKey = route.routeKey;
    req._errorGroup = route.group;
}

// the verbs the parsers read a body for unless "body methods" says otherwise
const BODY_METHODS = new Set(["POST", "PUT", "PATCH", "QUERY"]);

/**
 * Whether a body parser can be skipped for this request: it said nothing about a body (no
 * content-length, not even 0, no transfer-encoding) and the verb reads none. A hop costs 367us per
 * thousand requests against the 38 of the parser prologue it skips. Fusing consecutive layers was
 * counted over a real front and does not pay: the longest fusable run is one layer.
 *
 * @param {RouteEntry} route
 * @param {Request} req
 * @returns {boolean}
 */
function stepsOver(route, req) {
    if (route.bodyParserOnly !== true || req._hasBodyHeaders === true) {
        return false;
    }
    if (BODY_METHODS.has(req.method)) {
        return false;
    }
    // read once, as the parser does: per request it measured 17us per thousand, a third of the saving
    if (route.bodyMethods === undefined) {
        route.bodyMethods = req.app.get("body methods") ?? null;
    }
    if (route.bodyMethods !== null && route.bodyMethods.includes(req.method)) {
        return false;
    }
    // a tracer sees every layer express runs, and express runs the parser to find no body
    if (tracing()) {
        return false;
    }
    // the one mark the parser would have left, `"body" in req`, see body-parser.js
    if (!("body" in req)) {
        /** @type {{body?: unknown}} */ (req).body = undefined;
    }
    return true;
}

/**
 * Whether a route could answer this path: a literal only itself, a pattern what its regex says.
 *
 * @param {RouteEntry} route
 * @param {string} path
 * @returns {boolean}
 */
function couldAnswer(route, path) {
    if (route.pattern instanceof RegExp) {
        return route.pattern.test(path);
    }
    return route.pattern === path;
}

/**
 * Whether a layer written before a mount could answer a path inside it: `/a` and `/:p0/:p1/:p2`
 * share no text and both answer `/a/x/y`, and such a leaf must stay on the generic path since uWS
 * jumps straight to it. Only layers with more segments than the mount reach this. A wrong yes
 * costs a leaf its native registration and nothing else.
 *
 * @param {{path: string, use: boolean, method: string, all: boolean}} guard
 * @param {string} leafPath the leaf's absolute path, parameters and all
 * @param {RouteEntry} leaf
 * @returns {boolean}
 */
function shadowsLeaf(guard, leafPath, leaf) {
    if (!guard.all && guard.method !== leaf.method && !(guard.method === "HEAD" && leaf.method === "GET")) {
        return false;
    }
    return pathsCanOverlap(guard.path.toLowerCase(), leafPath.toLowerCase(), guard.use);
}

/**
 * Whether a HEAD of this leaf's path could enter a route of another verb written before the mount,
 * for its param() callbacks: Express exempts HEAD from the method check. The GET leaf keeps its
 * registration, only its HEAD twin goes to the generic walk. See headEnters in optimizer.js.
 *
 * @param {MountGuard} guard
 * @param {string} leafPath the leaf's absolute path, parameters and all
 * @returns {boolean}
 */
function headEntersGuard(guard, leafPath) {
    if (guard.all || guard.use || !guard.params || guard.method === "GET" || guard.method === "HEAD") {
        return false;
    }
    return pathsCanOverlap(guard.path.toLowerCase(), leafPath.toLowerCase(), false);
}

/**
 * The layers before a mount that answer some of what is inside it and not all of it, which neither
 * the chain nor uWS's specificity can say. Carried down the walk and asked about every leaf, see
 * shadowsLeaf.
 *
 * @param {Router} router the router the mount belongs to
 * @param {RouteEntry} mount
 * @param {string} pathPrefix what the mounts above this one consumed
 * @param {RouteEntry[]} chain the layers that always run before the mount, which need no guard
 * @param {MountGuard[]} inherited the guards from further out, since a mount two levels down is under
 *   everything written before either of them
 * @returns {MountGuard[]|null} null when a path cannot be read segment by segment, which leaves the mount
 *   to ordinary dispatch rather than guessing about it
 */
function guardsInside(router, mount, pathPrefix, chain, inherited) {
    let guards = inherited;
    for (const r of router._routes) {
        if (r.routeKey > mount.routeKey) {
            break;
        }
        if (r === mount || chain.includes(r)) {
            continue;
        }
        if (typeof r.path !== "string") {
            return null;
        }
        if (guards === inherited) {
            guards = [...inherited];
        }
        guards.push({
            path: pathPrefix + r.path,
            use: r.use === true,
            method: r.method,
            all: r.all === true,
            // whether its router has param() callbacks, which a HEAD runs on any matching verb
            params: r.paramCallbacks.size > 0
        });
    }
    return guards;
}

/**
 * Notes which application is current before a mounted one is entered, so that exact one comes
 * back, not the entered one's parent: those differ under a plain Router, and `.parent` skipped a
 * level (a 404 carried an ETag under etag false, found by the fuzzer). Only an application takes
 * it back, as express restores req.app only in Application#use. The route is kept alongside.
 *
 * @param {Walk} walk
 * @param {RouteEntry} route
 * @param {Request} req
 */
function rememberApp(walk, route, req) {
    if (walk.router._isApplication && route.callbacks[0]?._isApplication) {
        (req._appStack ??= []).push(route, req.app);
    }
}

/**
 * Puts back what rememberApp noted, if this is the route that noted it.
 *
 * @param {RouteEntry} route
 * @param {Request} req
 */
function restoreApp(route, req) {
    const stack = req._appStack;
    if (stack !== undefined && stack.length > 0 && stack[stack.length - 2] === route) {
        const app = stack.pop();
        stack.pop();
        useApp(req, app);
    }
}

/**
 * An application takes the request over, see rememberApp.
 * @param {Request} req
 * @param {Router & {request?: object, response?: object}} app typed as a router because the
 *   callers hold one
 */
function useApp(req, app) {
    req.app = /** @type {import("./application.js").Application} */ (app);
    if (req.res) {
        req.res.app = app;
    }
    // the app's own request and response layers, as express re-parents both on entering a sub-app
    if (app.request && Object.getPrototypeOf(req) !== app.request) {
        Object.setPrototypeOf(req, app.request);
    }
    if (app.response && req.res && Object.getPrototypeOf(req.res) !== app.response) {
        Object.setPrototypeOf(req.res, app.response);
    }
}

// every verb node knows, as the methods package hands Express, plus "all". Not GET: get() is
// declared in the class, it doubles as the settings reader
const methods = ["all", ...METHODS.filter((method) => method !== "GET").map((method) => method.toLowerCase())];
const supportedUwsMethods = new Set(["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS", "HEAD", "CONNECT", "TRACE"]);

// the same name rule patternToRegex reads, so a unicode name is found here too
const regExParam = /:([$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*)/gu;

// internals are _underscore, not #private: a callable router copies the properties onto a
// function, and a # field cannot be copied

// one intermediate prototype per class
const callablePrototypes = new WeakMap();

const CALLABLE_OWN = new Set(["apply", "call", "toString", "constructor"]);

/**
 * The prototype for a callable router or app: the class prototype with apply and call put back,
 * since a function's prototype set to it drops Function.prototype. Not bind: BIND is an HTTP verb,
 * app.bind registers a route as in Express.
 *
 * @param {object} classPrototype
 * @returns {object}
 */
function callablePrototypeFor(classPrototype) {
    let prototype = callablePrototypes.get(classPrototype);
    if (!prototype) {
        prototype = Object.create(classPrototype);
        for (const name of /** @type {const} */ (["apply", "call", "toString"])) {
            Object.defineProperty(prototype, name, {
                value: Function.prototype[name],
                writable: true,
                configurable: true,
                enumerable: false
            });
        }
        callablePrototypes.set(classPrototype, prototype);
    }
    liftClassMembers(prototype, classPrototype);
    return prototype;
}

// per callable prototype, what each member was in the class chain when it was last copied
const liftedMembers = new WeakMap();

/**
 * Copies the methods of the whole class chain onto the callable's prototype. Express has them on
 * the app or its direct prototype, and libraries that copy their own methods onto an app (Feathers)
 * look only there: they took app.get and app.set for missing and wrote over them. Synced on every
 * app or router created: a method replaced on express.application reaches new apps, one replaced
 * on this prototype itself (the CLI's listen stub) stays.
 *
 * @param {object} prototype
 * @param {object} classPrototype
 */
function liftClassMembers(prototype, classPrototype) {
    /** @type {Map<string|symbol, PropertyDescriptor>} */
    let last = liftedMembers.get(prototype);
    if (!last) {
        last = new Map();
        liftedMembers.set(prototype, last);
    }
    const seen = new Set();
    for (let source = classPrototype; source && source !== Object.prototype; source = Object.getPrototypeOf(source)) {
        for (const key of Reflect.ownKeys(source)) {
            if (seen.has(key) || (typeof key === "string" && CALLABLE_OWN.has(key))) {
                continue;
            }
            seen.add(key);
            const wanted = /** @type {PropertyDescriptor} */ (Object.getOwnPropertyDescriptor(source, key));
            const before = last.get(key);
            if (!before || before.value !== wanted.value || before.get !== wanted.get || before.set !== wanted.set) {
                Object.defineProperty(prototype, key, wanted);
                last.set(key, wanted);
            }
        }
    }
}

/**
 * Express's default error page, the stack in a pre. Escaped: a message can carry anything a
 * client sent, and the CSP is a second line, not the first.
 *
 * @param {any} err whatever was thrown, which need not be an Error
 * @returns {string}
 */
function generateErrorPageHtml(err) {
    const text = String(err?.stack ?? err)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;")
        .replace(/\n/g, "<br>")
        .replace(/ {2}/g, " &nbsp;");
    return (
        `<!DOCTYPE html>\n` +
        `<html lang="en">\n` +
        `<head>\n` +
        `<meta charset="utf-8">\n` +
        `<title>Error</title>\n` +
        `</head>\n` +
        `<body>\n` +
        `<pre>${text}</pre>\n` +
        `</body>\n` +
        `</html>\n`
    );
}

module.exports = {
    HAS_LETTER,
    anyGuardHits,
    resCodes,
    resDecMethods,
    responsePatched,
    Layer,
    layerFor,
    routeLayer,
    routeStackLayer,
    nativeDone,
    nativeFail,
    mountPrefixLength,
    setMountedPath,
    ownParamNames,
    mergesParams,
    EMPTY_INDICES,
    literalStart,
    buildLiteralIndex,
    firstAtLeast,
    mergeParams,
    adoptPlainRequest,
    logError,
    onNativeAborted,
    nativePreset,
    errorHandlersUsage,
    checkHandlers,
    CALLBACK_PLAIN,
    CALLBACK_ERROR,
    CALLBACK_ROUTER,
    raiseDecodeFailure,
    settle,
    raise,
    stepsOver,
    couldAnswer,
    shadowsLeaf,
    headEntersGuard,
    guardsInside,
    rememberApp,
    restoreApp,
    useApp,
    methods,
    supportedUwsMethods,
    regExParam,
    callablePrototypeFor,
    generateErrorPageHtml
};
