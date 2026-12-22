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

// A uWS-shaped request and response over node's own, for supertest and http.createServer(app).
// Not the fast path, app.listen() is, but about 1.5x Express on a hello world on Linux. Where the
// models disagree node's gives way: cork only runs its callback, a status is kept until the first
// byte of body

// the global Buffer is a getter, a call on every read
const { Buffer } = require("buffer");
const { IncomingMessage } = require("http");
const { HEADER_NAME_BUF, HEADER_VALUE_BUF } = require("./response-utils.js");
const { repairStringPrototype, NullObject } = require("./utils.js");

// HTTP/2 refuses these on a response, the connection is the session's
const CONNECTION_HEADERS = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade"]);

/** node:http2's compat request, loaded on the first request that is neither ours nor node:http's. @type {Function|undefined} */
let Http2ServerRequest;

/** Its response, loaded with it. @type {Function|undefined} */
let Http2ServerResponse;

/** Where that response keeps its trailers, null when this node keeps them elsewhere. @type {symbol|null|undefined} */
let kTrailers;

const END_STREAM = { endStream: true };

/** What µWS returns for an address nobody declared. */
const emptyAddress = new ArrayBuffer(0);

// The strings behind the Buffers writeHeaders hands over for the recurring names and values.
// Decoded on every response they gave node a new string to check, lowercase and hash each time
/** @type {Map<unknown, string>} */
const HEADER_TEXT = new Map();
for (const cache of [HEADER_NAME_BUF, HEADER_VALUE_BUF]) {
    for (const text in cache) {
        HEADER_TEXT.set(cache[text], text);
    }
}

/**
 * A header name or value as node's appendHeader takes it.
 *
 * @param {unknown} part
 * @returns {string}
 */
function headerText(part) {
    return typeof part === "string" ? part : (HEADER_TEXT.get(part) ?? String(part));
}

/**
 * An IP address as the four or sixteen bytes uWS hands over; unreadable comes back empty.
 *
 * @param {string|undefined} address
 * @returns {ArrayBuffer}
 */
function addressToBytes(address) {
    if (!address) {
        return new ArrayBuffer(0);
    }
    // ::ffff:127.0.0.1 as sixteen bytes and 127.0.0.1 as four, so req.ip reads back node's own form
    const mapped = address.startsWith("::ffff:") && address.includes(".");
    const dotted = mapped ? address.slice(7) : address;
    if (dotted.includes(".")) {
        const parts = dotted.split(".");
        if (parts.length !== 4) {
            return new ArrayBuffer(0);
        }
        const bytes = new Uint8Array(mapped ? 16 : 4);
        const offset = mapped ? 12 : 0;
        if (mapped) {
            bytes[10] = 0xff;
            bytes[11] = 0xff;
        }
        for (let i = 0; i < 4; i++) {
            const value = Number(parts[i]);
            if (!Number.isInteger(value) || value < 0 || value > 255) {
                return new ArrayBuffer(0);
            }
            bytes[offset + i] = value;
        }
        return bytes.buffer;
    }

    // IPv6, "::" expanded
    const [head, tail] = address.split("::");
    const headGroups = head ? head.split(":") : [];
    const tailGroups = tail ? tail.split(":") : [];
    const missing = 8 - headGroups.length - tailGroups.length;
    if (missing < 0 || (address.includes("::") === false && headGroups.length !== 8)) {
        return new ArrayBuffer(0);
    }
    const groups = address.includes("::")
        ? [...headGroups, ...new Array(missing).fill("0"), ...tailGroups]
        : headGroups;
    const view = new DataView(new ArrayBuffer(16));
    for (let i = 0; i < 8; i++) {
        const value = parseInt(groups[i] || "0", 16);
        if (Number.isNaN(value)) {
            return new ArrayBuffer(0);
        }
        view.setUint16(i * 2, value);
    }
    return view.buffer;
}

/**
 * A chunk as the ArrayBuffer uWS deals in, copied rather than viewed so nothing aliases node's.
 *
 * @param {ArrayBuffer|Buffer|string} chunk
 * @returns {ArrayBuffer}
 */
function toArrayBuffer(chunk) {
    if (chunk instanceof ArrayBuffer) {
        return chunk;
    }
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    return /** @type {ArrayBuffer} */ (buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength));
}

/**
 * A body chunk as node's write takes it: a string or a Buffer goes as it is, node encodes the one
 * once, with the head, and on Express does not copy the other either.
 *
 * @param {ArrayBuffer|Buffer|string} chunk
 * @returns {Buffer|string}
 */
function toNodeChunk(chunk) {
    return typeof chunk === "string" || Buffer.isBuffer(chunk) ? chunk : Buffer.from(toArrayBuffer(chunk));
}

/** @param {Buffer|string} chunk */
function byteLength(chunk) {
    return typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length;
}

/**
 * Whether node's HTTP/2 response is as node made it. Headers, trailers or methods a wrapper around the
 * app put on it are lost when the head does not go through it.
 *
 * @param {any} res
 * @returns {boolean}
 */
function isUntouched(res) {
    Http2ServerResponse ??= require("http2").Http2ServerResponse;
    const own = /** @type {Function} */ (Http2ServerResponse).prototype;
    if (
        res.writeHead !== own.writeHead ||
        res.end !== own.end ||
        res.write !== own.write ||
        res.setHeader !== own.setHeader ||
        res.appendHeader !== own.appendHeader ||
        !res.sendDate ||
        res.getHeaderNames().length !== 0
    ) {
        return false;
    }
    if (kTrailers === undefined) {
        kTrailers = Object.getOwnPropertySymbols(res).find((s) => s.description === "trailers") ?? null;
    }
    return kTrailers !== null && Object.keys(res[kTrailers]).length === 0;
}

/** uWS's HttpRequest over node's IncomingMessage. */
class NodeHttpRequest {
    /** @type {import("http").IncomingMessage} */
    _req;

    /** @type {string} */
    _path;

    /** undefined with no "?", "" with an empty query, as uWS answers. @type {string|undefined} */
    _query;

    /** Whether the request came over HTTP/2, where :authority stands in for Host. @type {boolean} */
    _h2;

    /** @param {import("http").IncomingMessage} req */
    constructor(req) {
        this._req = req;
        this._h2 = req.httpVersionMajor === 2;
        const url = req.url || "/";
        const question = url.indexOf("?");
        this._path = question === -1 ? url : url.slice(0, question);
        this._query = question === -1 ? undefined : url.slice(question + 1);
    }

    /**
     *
     */
    getUrl() {
        return this._path;
    }

    /**
     *
     */
    getQuery() {
        return this._query;
    }

    /**
     *
     */
    getCaseSensitiveMethod() {
        return this._req.method || "GET";
    }

    /**
     *
     */
    getMethod() {
        return (this._req.method || "GET").toLowerCase();
    }

    /**
     * Every header lowercased in arrival order, off rawHeaders since headers joined the repeats.
     * @param {(key: string, value: string) => void} cb
     */
    forEach(cb) {
        const raw = this._req.rawHeaders;
        if (this._h2) {
            this._forEachH2(raw, cb);
            return;
        }
        for (let i = 0; i < raw.length; i += 2) {
            cb(raw[i].toLowerCase(), raw[i + 1]);
        }
    }

    /**
     * HTTP/2's headers without the pseudo ones, :authority as Host when no Host came (RFC 9113 8.3.1).
     * @param {string[]} raw
     * @param {(key: string, value: string) => void} cb
     */
    _forEachH2(raw, cb) {
        const hasHost = this._req.headers.host !== undefined;
        for (let i = 0; i < raw.length; i += 2) {
            const name = raw[i];
            if (name.charCodeAt(0) !== 58 /* : */) {
                cb(name.toLowerCase(), raw[i + 1]);
            } else if (name === ":authority" && !hasHost) {
                cb("host", raw[i + 1]);
            }
        }
    }

    /** @param {string} name */
    getHeader(name) {
        let value = this._req.headers[name];
        if (value === undefined && this._h2 && name === "host") {
            value = this._req.headers[":authority"];
        }
        if (value === undefined) {
            return "";
        }
        return Array.isArray(value) ? value.join(", ") : value;
    }

    /** No native route exists on this path, so nothing asks. */
    getParameter() {
        return "";
    }
}

/**
 * uWS's HttpResponse over node's ServerResponse: the status and headers are held until node
 * writes the head with the first byte of body.
 */
class NodeHttpResponse {
    /** @type {import("http").IncomingMessage} */
    _nodeReq;

    /** @type {import("http").ServerResponse} */
    _nodeRes;

    /** How many body bytes went out, what uWS's getWriteOffset answers. @type {number} */
    _offset = 0;

    /** @type {((offset: number) => boolean)|null} */
    _onWritable = null;

    /** @type {boolean} */
    _aborted = false;

    /** Whether the drain listener is on, added by the first onWritable. @type {boolean} */
    _drainListening = false;

    /** A second onData replaces the handler, as uWS does. @type {((chunk: ArrayBuffer, isLast: boolean) => void)|null} */
    _onData = null;

    /** The chunk held back until the next one or the end says whether it is the last. @type {ArrayBuffer|null} */
    _onDataPending = null;

    /** @type {boolean} */
    _onDataListening = false;

    /**
     * @param {import("http").IncomingMessage} req
     * @param {import("http").ServerResponse} res
     */
    constructor(req, res) {
        this._nodeReq = req;
        this._nodeRes = res;
    }

    /**
     * Only runs the callback: node's cork would change nothing on the wire.
     *
     * @param {() => void} cb
     */
    cork(cb) {
        cb();
    }

    /** @param {string|Buffer} line "200 OK", as uWS takes it */
    writeStatus(line) {
        const status = typeof line === "string" ? line : line.toString("latin1");
        const space = status.indexOf(" ");
        this._nodeRes.statusCode = parseInt(space === -1 ? status : status.slice(0, space), 10);
        if (space !== -1) {
            this._nodeRes.statusMessage = status.slice(space + 1);
        }
        return this;
    }

    /**
     * A header line per call as uWS writes it: two calls for Set-Cookie are two cookies.
     *
     * @param {string} key
     * @param {string|number} value
     */
    writeHeader(key, value) {
        if (!this._nodeRes.headersSent) {
            // writeHeaders hands the recurring names and values over as Buffers
            this._nodeRes.appendHeader(headerText(key), headerText(value));
        }
        return this;
    }

    /** @param {ArrayBuffer|Buffer|string} chunk @returns {boolean} false when the socket is full */
    write(chunk) {
        const data = toNodeChunk(chunk);
        this._offset += byteLength(data);
        return this._nodeRes.write(data);
    }

    /** @param {ArrayBuffer|Buffer|string} [body] */
    end(body) {
        if (this._aborted) {
            return this;
        }
        if (body === undefined || body === null || body === "") {
            this._nodeRes.end();
            return this;
        }
        const data = toNodeChunk(body);
        this._offset += byteLength(data);
        this._nodeRes.end(data);
        return this;
    }

    /**
     * A response with a length and no body, a HEAD or a bodiless status.
     *
     * @param {string|number} [length]
     */
    endWithoutBody(length) {
        if (this._aborted) {
            return this;
        }
        if (length !== undefined && !this._nodeRes.headersSent) {
            this._nodeRes.setHeader("Content-Length", String(length));
        }
        this._nodeRes.end();
        return this;
    }

    /**
     * Writes a chunk of a response whose length is known: uWS's [ok, done] pair.
     *
     * @param {ArrayBuffer|Buffer|string} chunk
     * @param {number} totalSize
     * @returns {[boolean, boolean]}
     */
    tryEnd(chunk, totalSize) {
        if (this._aborted) {
            return [false, true];
        }
        if (!this._nodeRes.headersSent && !this._nodeRes.hasHeader("Content-Length")) {
            this._nodeRes.setHeader("Content-Length", String(totalSize));
        }
        const data = toNodeChunk(chunk);
        const ok = this._nodeRes.write(data);
        this._offset += byteLength(data);
        const done = this._offset >= totalSize;
        if (done) {
            this._nodeRes.end();
        }
        return [ok, done];
    }

    /** How many bytes of the body have gone out. */
    getWriteOffset() {
        return this._offset;
    }

    /**
     * Called when there is room to write again; node's drain ignores the handler's answer.
     *
     * @param {(offset: number) => boolean} handler
     */
    onWritable(handler) {
        this._onWritable = handler;
        // on first use rather than per response: only a write that met backpressure asks
        if (!this._drainListening) {
            this._drainListening = true;
            this._nodeRes.on("drain", () => {
                const writable = this._onWritable;
                if (writable) {
                    this._onWritable = null;
                    writable(this._offset);
                }
            });
        }
        return this;
    }

    /**
     * Called when the connection goes before the response is finished.
     *
     * @param {() => void} handler
     */
    onAborted(handler) {
        this._nodeRes.on("close", () => {
            if (!this._nodeRes.writableFinished) {
                this._aborted = true;
                handler();
            }
        });
        return this;
    }

    /**
     * The body as uWS delivers it, an ArrayBuffer and a last-chunk flag. A second call replaces
     * the handler, as uWS does and the body parsers rely on.
     * @param {(chunk: ArrayBuffer, isLast: boolean) => void} handler
     */
    onData(handler) {
        this._onData = handler;
        if (this._onDataListening) {
            return this;
        }
        this._onDataListening = true;
        this._nodeReq.on("data", (chunk) => {
            // collectBody took the body over
            if (this._onData === null) {
                return;
            }
            if (this._onDataPending !== null) {
                this._onData?.(this._onDataPending, false);
            }
            this._onDataPending = toArrayBuffer(chunk);
        });
        this._nodeReq.on("end", () => {
            // uWS marks the last chunk, so the one in hand is held back until the end
            this._onData?.(this._onDataPending ?? new ArrayBuffer(0), true);
            this._onDataPending = null;
        });
        return this;
    }

    /**
     * The whole body in one callback, as uWS's collectBody: null once it passes maxSize. A body in
     * one chunk goes over as node delivered it and a longer one is joined once, where onData copied
     * every chunk out to an ArrayBuffer and the parser copied it again.
     *
     * @param {number} maxSize
     * @param {(body: Buffer|null) => void} handler
     */
    collectBody(maxSize, handler) {
        const req = this._nodeReq;
        // a chunk onData held back, not knowing yet whether it was the last
        const held = this._onDataPending;
        // the body is this handler's alone, as on uWS: the Request's own subscription stops here
        this._onData = null;
        this._onDataPending = null;
        /** @type {Buffer[]} */
        const chunks = [];
        let size = 0;
        let refused = false;
        const onChunk = (/** @type {Buffer} */ chunk) => {
            size += chunk.length;
            if (size > maxSize) {
                refused = true;
                req.removeListener("data", onChunk);
                req.removeListener("end", onEnd);
                chunks.length = 0;
                // the rest is read and dropped, as uWS does past the limit
                req.resume();
                handler(null);
                return;
            }
            chunks.push(chunk);
        };
        const onEnd = () => {
            handler(chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size));
        };
        if (held !== null) {
            onChunk(Buffer.from(held));
            if (refused) {
                return this;
            }
        }
        req.on("data", onChunk);
        req.on("end", onEnd);
        return this;
    }

    /** Stops reading the body, which is how backpressure reaches the client. */
    pause() {
        this._nodeReq.pause();
        return this;
    }

    /** Starts reading the body again. */
    resume() {
        this._nodeReq.resume();
        return this;
    }

    /** Drops the connection without finishing a response. */
    close() {
        this._aborted = true;
        this._nodeRes.destroy();
        return this;
    }

    /**
     *
     */
    getRemoteAddress() {
        return addressToBytes(this._nodeReq.socket?.remoteAddress);
    }

    /**
     *
     */
    getRemoteAddressAsText() {
        return Buffer.from(this._nodeReq.socket?.remoteAddress || "");
    }

    /** Always empty: node's server does not read the PROXY protocol. */
    getProxiedRemoteAddress() {
        return emptyAddress;
    }

    /** The client port, or 0 when the socket has already gone. */
    getRemotePort() {
        return this._nodeReq.socket?.remotePort ?? 0;
    }
}

/**
 * The same over node:http2, which has no reason phrase nor connection headers. The head goes to the
 * stream in one respond(): node's response stores every header first and then waits for trailers this
 * project never sends, 9% to 14% of the instructions. Its end() is still called, for state and events.
 */
class NodeHttp2Response extends NodeHttpResponse {
    /** The head by lowercase name, null once it is out. @type {Record<string, any>|null} */
    _head = new NullObject();

    /**
     * @param {string|Buffer} line only the code is read, node:http2 warns on a reason phrase
     * @override
     */
    writeStatus(line) {
        this._nodeRes.statusCode = parseInt(typeof line === "string" ? line : line.toString("latin1"), 10);
        return this;
    }

    /**
     * @param {string} key
     * @param {string|number} value
     * @override
     */
    writeHeader(key, value) {
        const head = this._head;
        const name = headerText(key).toLowerCase();
        if (head === null || CONNECTION_HEADERS.has(name)) {
            return this;
        }
        const text = headerText(value);
        const before = head[name];
        if (before === undefined) {
            head[name] = text;
        } else if (Array.isArray(before)) {
            before.push(text);
        } else {
            head[name] = [before, text];
        }
        return this;
    }

    /**
     * Sends the head, once.
     *
     * @param {number|undefined} length the length of the body, written when the app wrote none
     * @param {boolean} last whether nothing follows
     * @returns {boolean} whether it went to the stream, false when node's response has it to send
     */
    _sendHead(length, last) {
        const head = this._head;
        const res = /** @type {any} */ (this._nodeRes);
        this._head = null;
        if (head === null || res.headersSent) {
            return false;
        }
        const status = res.statusCode;
        // the length node:http works out for a body ended in one go and node:http2 does not
        if (length !== undefined && head["content-length"] === undefined && status !== 204 && status !== 304) {
            head["content-length"] = String(length);
        }
        const stream = res.stream;
        if (!stream.destroyed && !stream.closed && isUntouched(res)) {
            head[":status"] = status;
            stream.respond(head, last ? END_STREAM : undefined);
            return true;
        }
        for (const name in head) {
            // one length only, two are an error
            if (name === "content-length") {
                res.setHeader(name, head[name]);
            } else {
                res.appendHeader(name, head[name]);
            }
        }
        return false;
    }

    /**
     * @param {ArrayBuffer|Buffer|string} chunk
     * @returns {boolean} false when the stream is full
     * @override
     */
    write(chunk) {
        this._sendHead(undefined, false);
        return super.write(chunk);
    }

    /**
     * @param {ArrayBuffer|Buffer|string} [body]
     * @override
     */
    end(body) {
        if (this._aborted) {
            return this;
        }
        const res = /** @type {any} */ (this._nodeRes);
        if (body === undefined || body === null || body === "") {
            this._sendHead(0, true);
            res.end();
            return this;
        }
        const data = toNodeChunk(body);
        const length = byteLength(data);
        this._offset += length;
        if (!this._sendHead(length, false)) {
            res.end(data);
            return this;
        }
        // with the end, so the last frame carries both. respond() has ended it for a HEAD or a 205
        if (!res.stream.writableEnded) {
            res.stream.end(data);
        }
        res.end();
        return this;
    }

    /**
     * @param {string|number} [length]
     * @override
     */
    endWithoutBody(length) {
        if (this._aborted) {
            return this;
        }
        if (length !== undefined && this._head !== null) {
            this._head["content-length"] = String(length);
        }
        this._sendHead(undefined, true);
        this._nodeRes.end();
        return this;
    }

    /**
     * @param {ArrayBuffer|Buffer|string} chunk
     * @param {number} totalSize
     * @returns {[boolean, boolean]}
     * @override
     */
    tryEnd(chunk, totalSize) {
        if (!this._aborted) {
            this._sendHead(totalSize, false);
        }
        return super.tryEnd(chunk, totalSize);
    }
}

/**
 * Whether this is node's own request rather than this project's.
 * @param {unknown} req
 */
function isNodeRequest(req) {
    if (req instanceof IncomingMessage) {
        return true;
    }
    // only node:http2's compat request has a stream, ours and the plain test objects do not
    if (req === null || typeof req !== "object" || /** @type {any} */ (req).stream === undefined) {
        return false;
    }
    Http2ServerRequest ??= require("http2").Http2ServerRequest;
    return req instanceof /** @type {any} */ (Http2ServerRequest);
}

/**
 * Serves a request that arrived through node's HTTP server with the given router or app.
 *
 * @param {import("./router.js")} router the router or application serving this request
 * @param {import("http").IncomingMessage} nodeReq
 * @param {import("http").ServerResponse} nodeRes
 * @param {(err?: unknown) => void} [next] called when nothing in the router answered
 */
function serveNodeRequest(router, nodeReq, nodeRes, next) {
    // createServer(app) never calls listen(), the first request does what it would have
    repairStringPrototype();
    const shimRes = /** @type {import("uWebSockets.js").HttpResponse} */ (
        /** @type {unknown} */ (
            nodeReq.httpVersionMajor === 2
                ? new NodeHttp2Response(nodeReq, nodeRes)
                : new NodeHttpResponse(nodeReq, nodeRes)
        )
    );
    const shimReq = /** @type {import("uWebSockets.js").HttpRequest} */ (
        /** @type {unknown} */ (new NodeHttpRequest(nodeReq))
    );
    const request = router.handleRequest(shimRes, shimReq);
    const response = request.res;

    // http.createServer(app), with nobody to hand an unmatched request to: the walk the uWS
    // handler takes, no promise pair, the same epilogue on a microtask, and as there an abort
    // listener only for a response the synchronous part left open
    if (next === undefined) {
        router._routeRequestDirect(request, response);
        request._settleBody();
        if (!response.finished) {
            router._armAbort(shimRes, response);
        }
        return;
    }
    router._armAbort(shimRes, response);
    const routed = router._routeRequest(request, response);
    request._settleBody();
    return routed.then((matched) => {
        // the same rule as nativeDone in router-utils.js
        if (matched || response.aborted || (response.headersSent && !request._error)) {
            return;
        }
        if (next) {
            return next(request._error);
        }
        router._endUnmatched(request, response);
    });
}

module.exports = {
    NodeHttpRequest,
    NodeHttpResponse,
    NodeHttp2Response,
    isNodeRequest,
    serveNodeRequest,
    addressToBytes
};
