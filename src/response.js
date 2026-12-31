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

// the global Buffer is a getter, a call on every read
const { Buffer } = require("buffer");
const cookie = require("cookie");
const vary = require("vary");
const encodeUrl = require("encodeurl");
const contentDisposition = require("content-disposition");
const {
    normalizeType,
    stringify,
    UP_PATH_REGEXP,
    decode,
    containsDotFile,
    isPreconditionFailure,
    isRangeFresh,
    lookupType,
    escapeHtml,
    validateHeaderName,
    validateHeaderValue,
    headerIsWritable,
    withUtf8Charset,
    asStatError,
    httpError,
    headersSentError,
    checkedStatus,
    applyWriteHead,
    contentTypeFor,
    contentTypeSet,
    statTag,
    mtimeOf,
    cachedStat,
    NullObject
} = require("./utils.js");
const { isAbsolute } = require("path");
const fs = require("fs");
const Path = require("path");
const statuses = require("statuses");
const { sign } = require("cookie-signature");
const ms = require("ms");
const Socket = require("./socket.js");
const { LazyWritable } = require("./lazy-writable.js");
const {
    kOutHeaders,
    kShapeMode,
    VALIDATED_HEADER_NAMES,
    headerKey,
    HEADER_NAME_BUF,
    HEADER_VALUE_BUF,
    statusLineBytes,
    statusText,
    invalidChunkError
} = require("./response-utils.js");

// How much a chunked response may gather before it goes to uWS: 33 KB in 500 pieces measured
// 16.2ms one piece at a time, 0.79ms in 4 KB blocks, 0.43ms in 8 KB, 0.45ms in 16 KB
const COALESCE_LIMIT = 16 * 1024;

// A chunk from here up goes straight through: merging costs a copy, and 33 KB in eight pieces
// got 28% dearer gathered, in sixty-six pieces 3.4x cheaper
const COALESCE_BELOW = 4 * 1024;

const HIGH_WATERMARK = 128 * 1024;
// the exact string json() writes, so send() can skip recomputing the charset on it
const JSON_UTF8 = "application/json; charset=utf-8";

// the seeded Keep-Alive, a constant so setHeader can tell it from one the application set
const SEEDED_KEEP_ALIVE = "timeout=10";
// the seeded connection and keep-alive as one value, every response writes them in one call:
// 572ns to 438 per head with a content-type, on node 26
const SEEDED_PAIR = "keep-alive\r\nkeep-alive: " + SEEDED_KEEP_ALIVE;
const SEEDED_PAIR_BUF = Buffer.from(SEEDED_PAIR);
// the seeded pair and a common content-type in one value, one writeHeader instead of two
/** @type {Record<string, Buffer>} */
const SEEDED_PAIR_AND_TYPE_BUF = /** @type {any} */ ({ __proto__: null });
for (const type of ["text/html; charset=utf-8", "text/plain; charset=utf-8", JSON_UTF8, "application/octet-stream"]) {
    SEEDED_PAIR_AND_TYPE_BUF[type] = Buffer.from(SEEDED_PAIR + "\r\ncontent-type: " + type);
}
// res.type()'s argument to the Content-Type it stored, bounded as the header name caches
/** @type {Map<string, string>} */
const TYPE_VALUES = new Map();
// send's ceiling for maxAge, one year
const MAX_MAXAGE = 60 * 60 * 24 * 365 * 1000;

// what send takes as a range request, checked on the header's text before parsing
const BYTES_RANGE = /^ *bytes=/;
// and how it is parsed, overlapping ranges made one
const RANGE_OPTIONS = { combine: true };

// node's test for a Transfer-Encoding that means chunked framing
const CHUNKED_VALUE = /(?:^|\W)chunked(?:$|\W)/i;

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isText(value) {
    return typeof value === "string";
}

/**
 * A number, a boolean or null: setHeader keeps it as it was given, node's way, and writeHeaders makes
 * the text. No check is needed, that text is always a valid header.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
function isPlainValue(value) {
    const type = typeof value;
    return type === "number" || type === "boolean" || type === "bigint" || value === null;
}

/**
 * What a body written in pieces needs, made on the first piece or chunked header: on the response
 * each field is 8 bytes on every request, and most send once.
 */
class ResponseStream {
    /** @type {((err?: Error|null) => void)|null} */
    pendingCallback = null;

    /**
     * An end() that arrived while uWS still held a chunk, run once that chunk is through. Not
     * waited for on 'drain': node emits it only after a write() that said false, and a piece
     * under the high-water mark never says it, so a stream ending on a small piece a slow client
     * had not taken yet was never closed (compression-file under load, 2026-09-21).
     * @type {(() => void)|null}
     */
    deferredEnd = null;

    /**
     * Chunks written but not yet handed to uWS: a write costs uWS everything buffered behind it, so
     * many small pieces cost quadratically, 500 writes of 66 bytes measured 13ms against 0.4ms in
     * blocks. Null until the first chunked write.
     * @type {Buffer[]|null}
     */
    queued = null;

    /** The bytes in queued. */
    queuedBytes = 0;

    /** Whether a flush is booked for the end of this turn. */
    flushBooked = false;

    /** Whether uWS was handed a chunk, which is what makes it write Transfer-Encoding. */
    wrote = false;

    /** Whether cork() was called: what it holds is written by end(). */
    corked = false;

    /** Whether write() reached the declared length, so uWS is done and end() has still to come. */
    lengthReached = false;

    /**
     * Whether the application set Transfer-Encoding: chunked itself. The body then goes out
     * through uWS's write(), which frames it and writes the header, and no Content-Length is
     * added beside it, as express 5.3 and node do. See writeHeaders and _finish.
     */
    userChunked = false;
}

module.exports = class Response extends LazyWritable {
    /** @type {Socket|null} */
    #socket = null;

    /** Whether end() has run, so a second one is a no-op. */
    #ended = false;

    /** Null until a body goes out in pieces, see ResponseStream. @type {ResponseStream|null} */
    #stream = null;

    /** Whether the status line and the headers have reached uWS, which only a body write does. */
    #headOut = false;

    /**
     * The status as writeHead settled it, the one the wire gets: a status set later never reaches
     * the client, as in node.
     * @type {number}
     */
    #status = 200;

    /** @type {string|undefined} */
    #statusText = undefined;

    /** @type {Response["headers"]|null} */
    #outHeaders = null;

    /** @type {InstanceType<typeof import("./request.js")>} */
    req;

    /**
     * The EventEmitter half stays eager, the constructor writes its two listeners straight into
     * this map. Same five keys in node's own order, so the hidden class is every other stream's.
     * @type {Record<string, Function|undefined>}
     */
    _events = {
        close: undefined,
        error: undefined,
        prefinish: undefined,
        finish: undefined,
        drain: undefined
    };

    /** @type {number} */
    _eventsCount = 0;

    /** Tombstone removed listeners, as node's streams do: a delete flipped _events to dictionary mode. */
    [kShapeMode] = true;

    /** on-finished stores its state here, declared so the store is not a shape change. @type {any} */
    __onFinished = null;

    /** @type {import("uWebSockets.js").HttpResponse} */
    _res;

    /** @type {boolean} */
    headersSent = false;

    /**
     * Whether the wire carries a body, decided from the method that arrived as node does:
     * method-override rewriting req.method later changes what the router matches, not the wire.
     * @type {boolean}
     */
    _hasBody;

    /** @type {import("./application.js").Application} */
    app;

    /** What res.locals answers, made on first read: most requests never touch it. @type {Record<string, any>|null} */
    _locals = null;

    /** Whether end() ran through, or the response was torn down. @type {boolean} */
    finished = false;

    /** @type {boolean} */
    aborted = false;

    /** @type {number} */
    statusCode = 200;

    /** @type {string|undefined} */
    statusText = undefined;

    /** Whether the body goes out chunked, false once a Content-Length is known, see writeHeaders. @type {boolean} */
    chunkedTransfer = true;

    /** The Content-Length handed to uWS, see writeHeaders. @type {number} */
    totalSize = 0;

    /** Whether a chunk is still in uWS's hands, so the next write waits for the drain. @type {boolean} */
    writingChunk = false;

    /** The headers set so far, by lowercase name. @type {Record<string, any>} */
    headers;

    /** A slot for whatever a middleware puts on res.body, never read here. @type {unknown} */
    body = undefined;

    /** False while the uWS route handler is in its synchronous window, where uWS corks itself. @type {boolean} */
    _corkNeeded = false;

    /**
     * The app's pending list that close() drains, intrusive and doubly linked, see
     * Application#handleRequest. Declared here: linked after construction, the three were a
     * shape change on every response. The list itself, not a flag: in a sub-app the prototype is
     * the sub-app's, and a holder read from it left the root's list with a finished head.
     * @type {{head: Response|null}|null}
     */
    _pendingList = null;

    /** @type {Response|null} */
    _pendingPrev = null;

    /** @type {Response|null} */
    _pendingNext = null;

    /** @returns {Record<string, any>} */
    get locals() {
        return (this._locals ??= new NullObject());
    }

    set locals(value) {
        this._locals = value;
    }

    /**
     * Built for every request, right after its Request.
     *
     * @param {import("uWebSockets.js").HttpResponse} res the uWS response
     * @param {InstanceType<typeof import("./request.js")>} req the Request, already built
     * @param {import("./application.js").Application} app the application this request arrived at
     */
    constructor(res, req, app) {
        super();
        this.req = req;
        this._res = res;
        this._hasBody = req._isHead !== true;
        this.app = app;
        const hot = app._hot();
        // timeout=10 is uWS's idle timeout. On the node shim node writes its own pair; "connection
        // headers" off advertises neither, as Express always does
        this.headers =
            res._nodeRes || hot.connectionHeadersOff
                ? {}
                : {
                      connection: "keep-alive",
                      "keep-alive": SEEDED_KEEP_ALIVE
                  };
        // node writes its pair unless the header was removed, which still keeps the connection alive
        if (hot.connectionHeadersOff && res._nodeRes) {
            res._nodeRes.removeHeader("connection");
        }
        // the client asked to close and uWS closes: a declarative response, written once, cannot say so
        if (req._connectionClose) {
            this.headers.connection = "close";
        }
        if (hot.xPoweredBy) {
            this.headers["x-powered-by"] = "Fulmine";
        }
        // shared methods, not arrows: two closures and a once() were four allocations per request.
        // Written into _events directly, which arrives shaped with these keys undefined: the two
        // on() calls were 6% of a hello-world. Only on a fresh response, anything else uses on()
        const self = this;
        const events = self._events;
        if (
            self._eventsCount === 0 &&
            events !== undefined &&
            events.error === undefined &&
            events.close === undefined
        ) {
            events.error = this._onAbortError;
            events.close = this._onCloseCleanup;
            self._eventsCount = 2;
        } else {
            this.on("error", this._onAbortError);
            this.on("close", this._onCloseCleanup);
        }
    }

    /** @param {Error} err */
    _onAbortError(err) {
        if (this.finished) {
            return;
        }
        this._res.cork(() => {
            this._res.close();
            this.finished = true;
            this.#socket?.emit("close");
        });
        // no 'close' is emitted here, so the pending list is unlinked by hand: a server never
        // closed kept every aborted response
        this._unlinkPending();
    }

    /**
     * Drops the connection, as node destroys the socket: a download whose source died must leave
     * the client a reset, not a truncated body (LibreChat: `stream.on("error", () => res.destroy())`).
     * A finished or aborted response only tears the stream down, touching an aborted uWS response
     * is a use after free. aborted is set here too: a synchronous route has no abort handler to do it.
     *
     * @override
     * @param {Error} [error] whatever the caller is destroying the response with
     * @returns {this}
     */
    destroy(error) {
        if (this.finished !== true && this.aborted !== true) {
            this.finished = true;
            this.aborted = true;
            this._res.close();
        }
        return super.destroy(error);
    }

    /** Idempotent: end() emits 'close' by hand and a later destroy() makes Writable emit it again. */
    _onCloseCleanup() {
        this.#ended = true;
        this._unlinkPending();
    }

    /** Takes this response out of the app's pending list that close() drains. */
    _unlinkPending() {
        const pending = this._pendingList;
        if (pending === null) {
            return;
        }
        this._pendingList = null;
        const prev = this._pendingPrev;
        const next = this._pendingNext;
        if (prev) {
            prev._pendingNext = next;
        } else if (pending.head === this) {
            pending.head = next;
        }
        if (next) {
            next._pendingPrev = prev;
        }
        this._pendingPrev = null;
        this._pendingNext = null;
    }

    /**
     * Where node keeps an OutgoingMessage's headers, which only node's own header path reads
     * (cookie-session). A proxy built on the first look, it was two closures per response before.
     * A setter too, node assigns to this slot on a reset.
     */
    get [kOutHeaders]() {
        if (!this.#outHeaders) {
            this.#outHeaders = new Proxy(this.headers, {
                // node keys the slot by lowercased name, and stores [name, value]
                set: (obj, prop, value) => {
                    this.set(/** @type {string} */ (prop), value[1]);
                    return true;
                },
                get: (obj, prop) => {
                    return obj[/** @type {string} */ (prop)];
                }
            });
        }
        return this.#outHeaders;
    }

    /** @param {Response["headers"]|null} value */
    set [kOutHeaders](value) {
        this.#outHeaders = value;
    }

    /**
     * A socket-shaped object for middleware that reaches for one, null once the response is over
     * as in node.
     * @returns {Socket|null}
     */
    get socket() {
        if (this.#ended) return null;
        return this._socketShim();
    }

    /**
     * The stand-in itself, built on first ask: the request's `socket` is the same object and stays
     * after the response is over, so it comes through here.
     *
     * @returns {Socket}
     */
    _socketShim() {
        if (!this.#socket) {
            this.#socket = new Socket(this);
        }
        return this.#socket;
    }

    /**
     * Whether that socket was ever built, for src/work.js, readable after the response is over.
     * @returns {boolean}
     */
    get _socketBuilt() {
        return this.#socket !== null;
    }

    /**
     * Hands everything queued to uWS as one write, with the backpressure a single write had.
     *
     * @param {((err?: Error|null) => void)|null} callback the stream's, when there is one waiting
     */
    #flushQueued(callback) {
        const stream = this.#stream;
        if (stream === null || stream.queued === null || stream.queuedBytes === 0) {
            if (callback) callback(null);
            return;
        }
        const body = stream.queued.length === 1 ? stream.queued[0] : Buffer.concat(stream.queued, stream.queuedBytes);
        stream.queued = null;
        stream.queuedBytes = 0;

        stream.wrote = true;
        const ok = this._res.write(body);
        if (ok) {
            this.writingChunk = false;
            if (callback) callback(null);
            else this.emit("drain");
        } else if (callback) {
            stream.pendingCallback = callback;
            this._res.onWritable(() => {
                if (this.aborted || this.finished) return true;
                const cb = stream.pendingCallback;
                stream.pendingCallback = null;
                this.writingChunk = false;
                if (cb) cb(null);
                this.#afterPending();
                return true;
            });
        } else {
            // nothing is waiting on this one: uWS drains it and the next write finds out
            this.writingChunk = false;
        }
    }

    /**
     * After a held chunk went through and the stream's callback ran: the callback may have pushed
     * the next buffered piece into uWS's hands, so the waiting end() runs only when nothing is.
     */
    #afterPending() {
        const stream = this.#stream;
        if (stream !== null && stream.deferredEnd !== null && !this.writingChunk) {
            const end = stream.deferredEnd;
            stream.deferredEnd = null;
            end();
        }
    }

    /**
     * The booked flush. Static, so a response that never writes in pieces allocates no closure.
     *
     * @param {any} res loose: the class named inside its own body reads as two `this` types
     */
    static #flushOnTick(res) {
        const stream = res.#stream;
        stream.flushBooked = false;
        if (res.aborted || res.finished || stream.queuedBytes === 0) return;
        res._res.cork(() => res.#flushQueued(null));
    }

    /**
     * node's write(). A status it refuses throws before the stream takes the chunk, or the stream
     * stays in the middle of a write and the answer to the error never leaves. Through writeHead, so
     * what hooks it has run, as in node.
     *
     * @override
     * @param {any} chunk
     * @param {any} [encoding]
     * @param {any} [callback]
     * @returns {boolean}
     */
    write(chunk, encoding, callback) {
        if (!this.headersSent) {
            const status = this.statusCode | 0;
            // corked, the chunk gets to _write later, but the head is settled now as in node
            const held =
                this.#stream !== null &&
                this.#stream.corked &&
                (typeof chunk === "string" || chunk instanceof Uint8Array);
            if (status < 100 || status > 999 || held) {
                this.writeHead(this.statusCode);
            }
        }
        return super.write(chunk, encoding, callback);
    }

    /**
     * Writable's, and a flag for end(): most responses have no stream state to ask.
     *
     * @override
     */
    cork() {
        (this.#stream ??= new ResponseStream()).corked = true;
        super.cork();
    }

    /**
     * Writable's sink: the head if not out yet, then the chunk to uWS through the queue for a
     * chunked response or tryEnd with a Content-Length. Backpressure defers the callback.
     *
     * @override
     * @param {any} chunk whatever a Writable was handed
     * @param {BufferEncoding} encoding
     * @param {(err?: Error|null) => void} callback
     */
    _write(chunk, encoding, callback) {
        if (this.aborted) {
            /** @type {NodeJS.ErrnoException} */
            const err = new Error("Request aborted");
            err.code = "ECONNABORTED";
            this.destroy(err);
            return;
        }
        if (this.finished) {
            // past the declared length nothing is sent: node would, and the next answer starts with it
            if (this.#awaitsEnd) {
                callback(null);
                return;
            }
            const err = new Error("Response already finished");
            this.destroy(err);
            return;
        }

        this.writingChunk = true;
        // uWS corks itself for the synchronous window of its route handler, see _corkNeeded
        if (this._corkNeeded) {
            this._res.cork(() => this.#writeChunk(chunk, callback));
        } else {
            this.#writeChunk(chunk, callback);
        }
    }

    /**
     * The corked tail of _write: the head if not out yet, then the chunk.
     *
     * @param {any} chunk
     * @param {(err?: Error|null) => void} callback
     */
    #writeChunk(chunk, callback) {
        if (!this.#headOut) {
            if (!this.headersSent) {
                this.writeHead(this.statusCode);
            }
            // a plain 200 is uWS's own head, so it is not written at all
            if (this.#status !== 200 || this.#statusText !== undefined) {
                this._res.writeStatus(statusLineBytes(this.#status, this.#statusText));
            }
            this.writeHeaders(typeof chunk === "string");
        }

        // node throws away what is written where no body goes: a HEAD, 204, 304. Sent, those bytes were
        // read by the client as the start of the next answer
        if (!this._hasBody || this.#status === 204 || this.#status === 304 || this.#status < 200) {
            this.writingChunk = false;
            callback(null);
            return;
        }

        if (!Buffer.isBuffer(chunk) && !(chunk instanceof ArrayBuffer)) {
            chunk = Buffer.from(chunk);
        }

        if (this.chunkedTransfer) {
            // gathered and handed over at the end of this turn, or once big enough: an SSE feed
            // writing once per turn still leaves on its own turn
            const stream = (this.#stream ??= new ResponseStream());
            (stream.queued ??= []).push(/** @type {Buffer} */ (chunk));
            stream.queuedBytes += /** @type {Buffer} */ (chunk).byteLength;
            if (stream.queuedBytes >= COALESCE_LIMIT || /** @type {Buffer} */ (chunk).byteLength >= COALESCE_BELOW) {
                this.#flushQueued(callback);
            } else {
                if (!stream.flushBooked) {
                    stream.flushBooked = true;
                    process.nextTick(Response.#flushOnTick, this);
                }
                this.writingChunk = false;
                callback(null);
            }
        } else if (/** @type {Buffer} */ (chunk).byteLength === 0 && this.totalSize > 0) {
            // uWS reports an empty tryEnd as done, and the end() that follows (express-session's
            // last byte) was dropped: nothing to send, so nothing to ask uWS
            this.writingChunk = false;
            callback(null);
        } else {
            const lastOffset = this._res.getWriteOffset();
            const [ok, done] = this._res.tryEnd(chunk, this.totalSize);
            if (done) {
                this.#reachLength();
                this.writingChunk = false;
                callback(null);
            } else if (!ok) {
                this._res.ab = chunk;
                this._res.abOffset = lastOffset;
                let handlerUsed = false;
                this._res.onWritable((offset) => {
                    if (this.finished || handlerUsed) return true;
                    const [ok, done] = this._res.tryEnd(
                        this._res.ab.slice(offset - this._res.abOffset),
                        this.totalSize
                    );
                    if (done) {
                        this.#reachLength();
                    }
                    if (ok) {
                        this.writingChunk = false;
                        handlerUsed = true;
                        callback(null);
                        this.#afterPending();
                    }
                    return ok;
                });
            } else {
                this.writingChunk = false;
                callback(null);
            }
        }
    }

    /**
     * The declared length is out and uWS is done with the response. The stream itself ends with the
     * application's end(), as in node: 'finish' came before it, or never with a slow client. Off the
     * pending list already, or an application that never calls end() keeps the response there.
     */
    #reachLength() {
        (this.#stream ??= new ResponseStream()).lengthReached = true;
        this.finished = true;
        this.#socket?.emit("close");
        this._unlinkPending();
    }

    /** Whether the bytes are all out and end() was not called yet. */
    get #awaitsEnd() {
        return this.#stream !== null && this.#stream.lengthReached;
    }

    /**
     * Sets the status and optionally the headers, the way node does: the head is settled here,
     * headersSent reads true, a later set throws. Every header goes through setHeader, not set:
     * this is node's method, so a content-type keeps its value with no charset appended, which is
     * what @astrojs/node and @sveltejs/adapter-node expect of their pages.
     *
     * @param {number} statusCode
     * @param {string|import("http").OutgoingHttpHeaders|import("http").OutgoingHttpHeader[]} [statusMessage] the
     *   reason phrase, or the headers
     * @param {import("http").OutgoingHttpHeaders|import("http").OutgoingHttpHeader[]} [headers]
     * @returns {this}
     */
    writeHead(statusCode, statusMessage, headers) {
        if (this.headersSent) {
            throw headersSentError("write");
        }
        const status = checkedStatus(statusCode);
        this.statusCode = status;
        let reason;
        try {
            reason = applyWriteHead(this, statusMessage, headers);
        } catch (err) {
            // node keeps the phrase settled before the headers threw: a 500 after that goes out "500 OK"
            if (!this.statusText) {
                this.statusText = typeof statusMessage === "string" ? statusMessage : statuses.message[status];
            }
            throw err;
        }
        if (reason !== undefined) {
            this.statusText = reason;
        }
        this.#status = status;
        this.#statusText = this.statusText;
        this.headersSent = true;
        return this;
    }

    /**
     * Writes every header set so far to uWS, the point of no return. Content-Length is kept on
     * totalSize instead: uWS takes the length through tryEnd or endWithoutBody.
     *
     * From the third line on the head goes in one writeHeader, joined in the first value, as uWS
     * writes `name: value\r\n` without reading it. Per head on node 26: helmet's set 3953ns to 1327,
     * five lines 1013 to 531. One or two lines keep a call each, the join costs what it saves (issue #11),
     * except the seeded pair with a common content-type, see SEEDED_PAIR_AND_TYPE_BUF.
     *
     * @param {boolean} utf8 unused, kept because node's equivalent takes it and the two callers
     *   differ on what they know about the body
     */
    writeHeaders(utf8) {
        // node leaves Keep-Alive out once the connection is closing, whoever set Connection
        const headers = this.headers;
        const res = this._res;
        const connection = headers["connection"];
        // length first: the value is nearly always "keep-alive", which paid a lowercase per response
        const closing =
            typeof connection === "string" &&
            connection.length === "close".length &&
            connection.toLowerCase() === "close";
        // the node shim writes a line with node's appendHeader, that refuses the CRLF of a join
        const joins = res._nodeRes === undefined;
        // lines not written yet: the first two apart, from the third on in joined
        let lines = 0;
        let pair = false;
        let firstName = "";
        let firstValue = "";
        let secondName = "";
        let secondValue = "";
        let joined = "";
        // for..in over an object a few responses delete from (204, 304, 205, a 304 file,
        // removeHeader), rare enough to keep the shape, unlike the request side
        for (const header in headers) {
            if (closing && header === "keep-alive") {
                continue;
            }
            /** @type {any} */
            let value = headers[header];
            if (header === "content-length") {
                this.chunkedTransfer = false;
                this.totalSize = parseInt(value);
                continue;
            }
            if (header === "transfer-encoding" && typeof value === "string" && joins && CHUNKED_VALUE.test(value)) {
                // not written: uWS writes its own on the write() path, two came out before. Node's
                // own response, behind the shim, frames by the header itself
                (this.#stream ??= new ResponseStream()).userChunked = true;
                continue;
            }
            // only text is joined, the rest crosses alone. A string first, nearly every value is one
            let joinable = joins;
            /** @type {any[]|null} */
            let list = null;
            if (typeof value !== "string") {
                if (Array.isArray(value)) {
                    list = value;
                    joinable = joins && list.every(isText);
                } else if (isPlainValue(value)) {
                    value = String(value);
                } else {
                    joinable = false;
                }
            }
            if (!joinable) {
                // the lines before this one go first, so the order on the wire holds
                if (lines !== 0) {
                    Response.#writeLines(res, lines, pair, firstName, firstValue, secondName, secondValue, joined);
                    lines = 0;
                    pair = false;
                }
                // the recurring names and values cross as cached Buffers, see HEADER_NAME_BUF
                const name = HEADER_NAME_BUF[header] || header;
                if (list !== null) {
                    for (const val of list) {
                        res.writeHeader(name, HEADER_VALUE_BUF[val] || val);
                    }
                } else {
                    res.writeHeader(name, HEADER_VALUE_BUF[value] || value);
                }
                continue;
            }
            const count = list === null ? 1 : list.length;
            for (let i = 0; i < count; i++) {
                const text = list === null ? value : list[i];
                if (
                    lines === 1 &&
                    !pair &&
                    header === "keep-alive" &&
                    text === SEEDED_KEEP_ALIVE &&
                    firstName === "connection" &&
                    firstValue === "keep-alive"
                ) {
                    // the seeded pair, one line from here on
                    pair = true;
                    continue;
                }
                if (lines === 0) {
                    firstName = header;
                    firstValue = text;
                } else if (lines === 1) {
                    secondName = header;
                    secondValue = text;
                } else if (lines === 2) {
                    joined =
                        (pair ? SEEDED_PAIR : firstValue) +
                        "\r\n" +
                        secondName +
                        ": " +
                        secondValue +
                        "\r\n" +
                        header +
                        ": " +
                        text;
                } else {
                    joined += "\r\n" + header + ": " + text;
                }
                lines++;
            }
        }
        if (lines !== 0) {
            Response.#writeLines(res, lines, pair, firstName, firstValue, secondName, secondValue, joined);
        }
        this.headersSent = true;
        this.#headOut = true;
    }

    /**
     * Writes the lines of writeHeaders: one or two a call each, three or more in one call.
     *
     * @param {import("uWebSockets.js").HttpResponse} res
     * @param {number} lines how many, the seeded pair counted as one
     * @param {boolean} pair whether the first line is the seeded pair
     * @param {string} firstName
     * @param {string} firstValue
     * @param {string} secondName
     * @param {string} secondValue
     * @param {string} joined the first value with the other lines after it
     */
    static #writeLines(res, lines, pair, firstName, firstValue, secondName, secondValue, joined) {
        const name = HEADER_NAME_BUF[firstName] || firstName;
        if (lines > 2) {
            res.writeHeader(name, joined);
            return;
        }
        if (lines === 2 && pair && secondName === "content-type") {
            const both = SEEDED_PAIR_AND_TYPE_BUF[secondValue];
            if (both !== undefined) {
                res.writeHeader(name, both);
                return;
            }
        }
        res.writeHeader(name, pair ? SEEDED_PAIR_BUF : HEADER_VALUE_BUF[firstValue] || firstValue);
        if (lines === 2) {
            res.writeHeader(HEADER_NAME_BUF[secondName] || secondName, HEADER_VALUE_BUF[secondValue] || secondValue);
        }
    }

    /**
     * node's, called before a body when writeHead never was. Guarded here: the compression module
     * calls it on the strength of node's _header, which this response does not keep.
     */
    _implicitHeader() {
        if (!this.headersSent) {
            this.writeHead(this.statusCode);
        }
    }

    /**
     * Sets the status code.
     * @param {number} code an integer from 100 to 999
     * @returns {this} the response, for chaining
     * @throws {TypeError} if the code is not an integer, "200" included
     * @throws {RangeError} if it is an integer outside the range
     */
    status(code) {
        // Express 5's two refusals and its messages: a TypeError for the type, a RangeError for the number
        if (!Number.isInteger(code)) {
            throw new TypeError(`Invalid status code: ${JSON.stringify(code)}. Status code must be an integer.`);
        }
        if (code < 100 || code > 999) {
            throw new RangeError(
                `Invalid status code: ${JSON.stringify(code)}. Status code must be greater than 99 and less than 1000.`
            );
        }
        this.statusCode = code;
        return this;
    }

    /**
     * Sets the status and sends its standard message as the body, so 404 answers "Not Found".
     * @param {number} code
     * @returns {this}
     */
    sendStatus(code) {
        return this.status(code).type("txt").send(statusText(code));
    }

    /**
     * @override
     * @param {string|Buffer|Uint8Array|null|(() => void)} [data] the last body piece, or the callback in
     *   node's one-argument shape
     * @param {BufferEncoding|(() => void)} [encoding] how a string body is encoded, or the callback in
     *   node's two-argument shape
     * @param {() => void} [cb]
     * @returns {this}
     */
    end(data, encoding, cb) {
        if (typeof data === "function") {
            cb = data;
            data = undefined;
            encoding = undefined;
        } else if (typeof encoding === "function") {
            cb = encoding;
            encoding = undefined;
        }
        if (typeof cb !== "function") {
            cb = undefined;
        }
        // node refuses a chunk that is not a string, a Buffer or a Uint8Array, and writes it only
        // `if (chunk)`, so end(0) sends nothing. typeof first, a string body is nearly every body
        if (typeof data !== "string" && data !== undefined) {
            if (!(data instanceof Uint8Array)) {
                if (data) {
                    throw invalidChunkError(data);
                }
                data = undefined;
            } else if (data.byteLength === 0) {
                // no body, as "": a chunk of no bytes makes uWS write no framing
                data = undefined;
            }
        }
        // uWS takes a string as utf-8 only: res.end(data, "binary") is how old code sends an image
        if (typeof data === "string" && encoding !== undefined && encoding !== "utf8" && encoding !== "utf-8") {
            data = Buffer.from(data, /** @type {BufferEncoding} */ (encoding));
        }

        // node's end() uncorks. The application's uncork() comes a tick later, too late for what was held
        if (this.#stream !== null && this.#stream.corked) {
            this.#stream.corked = false;
            while (this.writableCorked > 0) {
                this.uncork();
            }
        }

        if (this.writingChunk) {
            const stream = (this.#stream ??= new ResponseStream());
            if (stream.deferredEnd === null) {
                const deferredEnd = () => Response.prototype.end.call(this, data, cb);
                stream.deferredEnd = deferredEnd;
            } else if (cb) {
                // a second end() adds its callback and nothing else, it took the place of the first
                // and the last piece was lost
                this.once("finish", cb);
            }
            return this;
        }
        if (this.finished) {
            if (this.#awaitsEnd) {
                /** @type {ResponseStream} */ (this.#stream).lengthReached = false;
                super.end(cb);
            } else if (cb && !this.aborted) {
                queueMicrotask(cb);
            }
            return this;
        }
        // after a write() with a Content-Length the last piece is a write() too: uWS's end() counts only
        // its own bytes, the response stayed open and uWS ended the process. Not this.write(): a middleware
        // that replaced it, as compression, drops what comes after its end()
        if (data && this.#headOut && !this.chunkedTransfer && this._hasBody) {
            Response.prototype.write.call(this, data);
            Response.prototype.end.call(this, undefined, cb);
            return this;
        }
        // as node's end() calls _implicitHeader
        if (!this.headersSent) {
            this.writeHead(this.statusCode);
        }
        // uWS corks itself for the synchronous window of its route handler, see _corkNeeded
        // by now a function was moved to cb, which the editor's config cannot see
        const chunk = /** @type {string|Uint8Array|null|undefined} */ (data);
        if (this._corkNeeded) {
            this._res.cork(() => this._finish(chunk, cb));
        } else {
            this._finish(chunk, cb);
        }
        return this;
    }

    /**
     * The corked tail of end(): status, headers, body and the finish events.
     *
     * @param {string|Buffer|Uint8Array|null|undefined} data the last body piece
     * @param {(() => void)|undefined} cb
     */
    _finish(data, cb) {
        // a socket someone reached for keeps the peer's port, µWS has it no more once this ends
        if (this.#socket !== null) {
            this.#socket._keepPeer();
        }
        // read before the head is written below: whether a flushHeaders() or a res.write() had
        // already committed the framing
        const headWasAlreadyOut = this.#headOut;
        if (!this.#headOut) {
            // freshness is decided in send() and sendFile(), as in Express, not here: node's end()
            // knows nothing of conditional requests. "unknown" for a code without a message, as
            // node writes it; a plain 200 is not written at all, uWS emits the same head itself
            if (this.#status !== 200 || this.#statusText !== undefined) {
                this._res.writeStatus(statusLineBytes(this.#status, this.#statusText));
            }
            this.writeHeaders(true);
        }
        // read only where it is used, without a body
        const contentLength = data ? undefined : this.headers["content-length"];
        // The client said the connection ends here: uWS closes by itself for a bare "close", not
        // for "keep-alive, close", see saysClose. Only with a length: endWithoutBody reads its
        // first argument as the length, and closing without one wrote a 2^63 Content-Length on a 204
        const closeConnection = this.req._connectionClose === true;
        // after writeHeaders, which notices the application's own chunked header
        const userChunked = this.#stream !== null && this.#stream.userChunked;
        // 204, 304 and 1xx carry no body whatever the caller passed, as node decides it too
        if (this.#status === 204 || this.#status === 304 || this.#status < 200) {
            this._res.endWithoutBody();
        } else if (!data && contentLength) {
            this._res.endWithoutBody(contentLength.toString(), closeConnection);
        } else if ((headWasAlreadyOut && this.chunkedTransfer) || (userChunked && this._hasBody && data)) {
            // the queue first, then the last piece as a chunk: the head already went out without a
            // length, or the application asked for chunked framing, and uWS's end() would append one.
            // An empty body under that header takes end() below: uWS frames nothing without a write()
            this.#flushQueued(null);
            if (this._hasBody && data) {
                this._res.write(data);
                this._res.endWithoutBody();
            } else if (this._hasBody && (this.#stream === null || !this.#stream.wrote)) {
                // flushHeaders() or write("") and nothing after: with no chunk uWS framed nothing, and the
                // client waited for the connection to close. This end() writes a length of 0
                this._res.end("", closeConnection);
            } else {
                this._res.endWithoutBody();
            }
        } else {
            if (!this._hasBody) {
                if (userChunked) {
                    // a HEAD under the application's chunked framing carries no length, as node.
                    // No arguments: given a close flag alone, uWS writes a 2^63 length
                    this._res.endWithoutBody();
                } else {
                    // the length the application declared wins, when it is one, as node
                    const declared = Number(this.headers["content-length"]);
                    const usable = Number.isSafeInteger(declared) && declared >= 0;
                    const length = usable ? declared : Buffer.byteLength(data ?? "");
                    if (!usable) {
                        this.headers["content-length"] = String(length);
                    }
                    this._res.endWithoutBody(length, closeConnection);
                }
            } else {
                // null is the empty body: uWS never ends a response given end(null)
                this._res.end(data ?? "", closeConnection);
            }
        }

        this.finished = true;
        this.#socket?.emit("close");
        // only the constructor's two listeners: no finish to emit, and close is a direct call, as
        // node's emit() reads every emitter's _events through one megamorphic load
        const events = this._events;
        if (this._eventsCount === 2 && events.close === this._onCloseCleanup && events.finish === undefined) {
            this._onCloseCleanup();
        } else {
            this.emit("finish");
            this.emit("close");
        }
        cb &&
            queueMicrotask(() => {
                this.#ended = true;
                cb();
            });
    }

    /**
     * Sends the body, with a Content-Type when none was set and an ETag when the setting asks.
     * A number is a value to serialise, never a status: that is `sendStatus()`.
     *
     * @param {string|number|boolean|object|null} [body] a Buffer or a Uint8Array is sent as bytes,
     *   any other object is serialised
     * @returns {this}
     */
    send(body) {
        // send() with nothing passed: no content-type, no ETag, and no refusal of a head already
        // out, which express answers after a res.write()
        if (body === undefined) {
            if (!this.headersSent) {
                // freshness and the bodiless statuses, as every express send goes through
                if (this.req.fresh) {
                    this.status(304);
                }
                if (this.statusCode === 204 || this.statusCode === 304) {
                    delete this.headers["content-type"];
                    delete this.headers["content-length"];
                    delete this.headers["transfer-encoding"];
                }
            } else if (this.req.fresh || this.statusCode === 204 || this.statusCode === 304) {
                // express strips the content headers through removeHeader, which node refuses
                // once the head is out; a fresh request is made a 304 first and lands here too
                throw headersSentError("remove");
            } else if (this.statusCode === 205) {
                throw headersSentError("set");
            }
            return this.end("");
        }
        if (this.headersSent) {
            throw headersSentError("set");
        }
        // a Uint8Array is bytes to send, not an object to serialise. Only Uint8Array, as node's
        // write accepts: a DataView comes out of express as an empty body
        if (body instanceof Uint8Array && !Buffer.isBuffer(body)) {
            body = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
        }
        const isBuffer = Buffer.isBuffer(body);
        // null becomes "" without the content-type a string gets, and without the charset on one
        // the application set: express 5.3 writes the charset in the string case of its switch only
        let skipContentType = false;
        if (body === null) {
            body = "";
            skipContentType = true;
        } else if (typeof body === "object" && !isBuffer) {
            return this.json(body);
        } else if (typeof body === "number") {
            return this.json(body);
        } else if (typeof body === "boolean") {
            return this.json(body);
        } else if (!isBuffer && typeof body !== "string") {
            // a symbol, a bigint or a function: what node's byteLength or from() throws is the
            // answer. A string never gets here, measuring it twice cost 157us per thousand requests
            const unsendable = /** @type {any} */ (body);
            const generateETag = !this.headers["etag"] && typeof this.app._hot().etagFn === "function";
            if (!generateETag && unsendable.length < 1000) {
                Buffer.byteLength(unsendable, "utf8");
            }
            Buffer.from(unsendable, "utf8");
        }
        if (typeof body === "string" && !isBuffer) {
            const contentType = this.headers["content-type"];
            if (!contentType || typeof contentType !== "string") {
                // a type that is not text is replaced too, as Express does
                if (!skipContentType) {
                    this.headers["content-type"] = "text/html; charset=utf-8";
                }
            } else if (!skipContentType && contentType !== JSON_UTF8) {
                // the charset is replaced, the body goes out as utf-8. json()'s literal is already it
                this.headers["content-type"] = withUtf8Charset(contentType);
            }
        } else {
            if (!this.headers["content-type"]) {
                this.headers["content-type"] = "application/octet-stream";
            }
        }
        const byteLength = isBuffer
            ? /** @type {Buffer} */ (body).length
            : Buffer.byteLength(/** @type {string} */ (body));
        // set before end(), as express does: an end wrapper, an on-headers hook and a finish
        // listener read it. res.end() alone puts none in the headers, as in node
        if (this.headers["transfer-encoding"] === undefined) {
            this.headers["content-length"] = String(byteLength);
        }
        // the ETag is send()'s, not end()'s: res.end() and res.redirect() carry none, as in node.
        // Set before end() reads req.fresh. An empty body still gets one (send("") and send(null)
        // did not, testing truthiness), and every method, see issue #10
        const hot = this.app._hot();
        const etagFn = hot.etagFn;
        if (
            etagFn &&
            !this.headers["etag"] &&
            !this.req.noEtag &&
            (hot.etagMethods === null || hot.etagMethods.has(this.req.method))
        ) {
            // an application's own function is called as express calls it, the built-in one is
            // handed the length measured above
            const etag =
                etagFn.ofSent !== undefined
                    ? etagFn.ofSent(/** @type {string|Buffer} */ (body), byteLength)
                    : etagFn(/** @type {string|Buffer} */ (body));
            // an application's own etag function may decline
            if (etag) {
                this.headers["etag"] = etag;
            }
        }
        // after the ETag: freshness compares If-None-Match against it
        if (this.req.fresh) {
            this.status(304);
        }
        // 204 and 304 carry no body and no header describing one; a 205 says so with a length
        if (this.statusCode === 204 || this.statusCode === 304) {
            delete this.headers["content-type"];
            delete this.headers["content-length"];
            delete this.headers["transfer-encoding"];
            body = "";
        } else if (this.statusCode === 205) {
            this.headers["content-length"] = "0";
            delete this.headers["transfer-encoding"];
            body = "";
        }
        // by req.method as express's send does, so a GET a middleware made a HEAD answers its
        // length and no body; end() alone decides by the wire, see _hasBody. No length beside a
        // Transfer-Encoding the application set, as express 5.3
        if (this.req.method === "HEAD") {
            if (this.statusCode !== 204 && this.statusCode !== 304 && !this.headers["transfer-encoding"]) {
                this.headers["content-length"] = String(Buffer.byteLength(/** @type {string|Buffer} */ (body)));
            }
            return this.end();
        }
        return this.end(/** @type {string|Buffer} */ (body));
    }

    /**
     * Streams a file, with the Content-Type of its extension and conditional and range requests
     * answered. The path is absolute unless `options.root` is given. Options: `root`, `maxAge`,
     * `lastModified`, `headers`, `dotfiles`, `acceptRanges`, `cacheControl`, `immutable`, `etag`.
     *
     * @param {string} path
     * @param {import("./options").SendFileOptions|((err?: Error) => void)} [options] or the callback in
     *   its place
     * @param {(err?: Error) => void} [callback] called once sent, or with the error
     */
    sendFile(path, options = new NullObject(), callback) {
        if (!path) {
            throw new TypeError("path argument is required to res.sendFile");
        }
        if (typeof path !== "string") {
            throw new TypeError("path must be a string to res.sendFile");
        }
        if (typeof options === "function") {
            callback = options;
            options = new NullObject();
        }
        if (!options) options = new NullObject();
        // Express's completion handler: a callback hears everything, without one an error goes to
        // the router's next (past the rest of the route) and a directory to a plain next()
        const next = this.req._leaveRoute ?? this.req.next;
        const done = /** @type {(err?: NodeJS.ErrnoException) => void} */ (
            (err) => {
                if (callback) return callback(err);
                if (err && err.code === "EISDIR") return next();
                if (err && err.code !== "ECONNABORTED" && err.syscall !== "write") next(err);
            }
        );
        // default options, normalised as send does: max-age is a non-negative integer of seconds,
        // 0.5, -1 and Infinity are invalid. Number() around ms() too, which answers undefined for
        // a string it cannot read, and Number.isNaN(undefined) is false
        const maxAge = Number(
            typeof options.maxAge === "string"
                ? ms(/** @type {import("ms").StringValue} */ (options.maxAge))
                : options.maxAge
        );
        options.maxAge = Number.isNaN(maxAge) ? 0 : Math.min(Math.max(0, maxAge), MAX_MAXAGE);
        if (typeof options.lastModified === "undefined") {
            options.lastModified = true;
        }
        if (typeof options.cacheControl === "undefined") {
            options.cacheControl = true;
        }
        if (typeof options.acceptRanges === "undefined") {
            options.acceptRanges = true;
        }
        // the app's setting wins over the option, as Express wires send; express.static is the
        // opposite and says so with _ownEtag
        if (!options._ownEtag) {
            options.etag = this.app.get("etag") !== false;
        }

        // path checks
        if (!options.root && !isAbsolute(path)) {
            // thrown, as Express throws it: the calling code is wrong, not the request
            throw new TypeError("path must be absolute or specify root to res.sendFile");
        }
        if (!options.skipEncodePath) {
            path = encodeURI(path);
        }
        const decoded = decode(path);
        if (decoded === -1) {
            return done(httpError(400));
        }
        path = decoded;
        if (~path.indexOf("\0")) {
            return done(httpError(400));
        }
        // send's two branches: with a root an in-root ".." collapses first and only a path still
        // escaping is refused, without a root any ".." is refused on the raw path
        let parts, fullpath;
        if (options._fullpath !== undefined && options._ownDotfiles && !path.includes("..")) {
            // express.static's file, checked there: the normalised path and its parts would not be read
            fullpath = options._fullpath;
        } else if (options.root) {
            path = Path.normalize("." + Path.sep + path);
            if (UP_PATH_REGEXP.test(path)) {
                return done(httpError(403));
            }
            parts = path.split(Path.sep);
            if (options._fullpath !== undefined) {
                // express.static's file, joined to the root there: with no ".." left it is this same path
                fullpath = options._fullpath;
            } else {
                fullpath = Path.resolve(Path.join(options.root, path));
                if (!fullpath.startsWith(Path.resolve(options.root))) {
                    return done(httpError(403));
                }
            }
        } else {
            if (UP_PATH_REGEXP.test(path)) {
                return done(httpError(403));
            }
            parts = Path.normalize(path).split(Path.sep);
            fullpath = path;
        }

        // dotfile checks, which express.static did itself
        // the parts are always set when express.static did not check the dotfiles itself
        if (!options._ownDotfiles && containsDotFile(/** @type {string[]} */ (parts))) {
            switch (options.dotfiles) {
                case "allow":
                    break;
                case "deny":
                    return done(httpError(403));
                case "ignore_files": {
                    const all = /** @type {string[]} */ (parts);
                    if (all[all.length - 1].startsWith(".")) {
                        return done(httpError(404));
                    }
                    break;
                }
                case "ignore":
                default:
                    return done(httpError(404));
            }
        }

        let stat = options._stat;
        if (!stat) {
            try {
                stat = /** @type {import("fs").Stats} */ (cachedStat(fullpath, this.app._settings["stat cache ms"]));
            } catch (err) {
                // the fs error with send's status on it: ENOENT is a 404, unreadable is a 500
                return done(asStatError(/** @type {import("./utils.js").HttpError} */ (err)));
            }
            if (stat.isDirectory()) {
                // an EISDIR with no status, as Express reports a directory; done() makes it a next()
                /** @type {NodeJS.ErrnoException} */
                const err = new Error("EISDIR, read");
                err.code = "EISDIR";
                return done(err);
            }
        }

        // headers
        if (!this.headers["content-type"]) {
            // by extension, memoised: mime.lookup took it from the path the same way, octet-stream when unknown
            this.type(lookupType(Path.extname(fullpath)));
        }
        if (options.cacheControl) {
            this.headers["cache-control"] =
                `public, max-age=${Math.floor(options.maxAge / 1000)}` + (options.immutable ? ", immutable" : "");
        }
        if (options.lastModified) {
            this.headers["last-modified"] = mtimeOf(stat).http;
        }
        if (options.headers) {
            for (const header in options.headers) {
                // setHeader, not set: send writes these through node's, so no charset is appended
                this.setHeader(header, options.headers[header]);
            }
        }
        // express.static's setHeaders, under a name only the middleware writes
        if (options._setHeaders) {
            options._setHeaders(this, fullpath, stat);
        }

        // from the stat, never from the app's "etag fn", as send computes it
        if (options.etag && !this.headers["etag"]) {
            this.headers["etag"] = statTag(stat, true);
        }

        // before the conditional checks, as send orders it: a 412 or a 416 still carries it
        if (options.acceptRanges) {
            this.headers["accept-ranges"] = "bytes";
        }

        // conditional requests
        if (isPreconditionFailure(this.req, this)) {
            return done(httpError(412));
        }

        // before range handling, as send orders it: fresh with an unsatisfiable Range is a 304
        if (this.req.fresh) {
            delete this.headers["content-type"];
            delete this.headers["content-encoding"];
            delete this.headers["content-language"];
            delete this.headers["content-length"];
            this.status(304);
            this.end();
            // never done(): on success that would be next()
            if (callback) callback();
            return;
        }

        // the start and end options first: send serves ranges relative to the window they select
        let offset = options.start || 0;
        let len = Math.max(0, stat.size - offset);
        if (options.end !== undefined) {
            const bytes = options.end - offset + 1;
            if (len > bytes) len = bytes;
        }

        // range requests
        if (options.acceptRanges) {
            // only the bytes unit, checked on the text as send does: "Bytes=0-1" is the whole file
            const rangeHeader = this.req._foldedHeader("range");
            if (rangeHeader !== undefined && BYTES_RANGE.test(rangeHeader)) {
                let ranges = /** @type {ReturnType<typeof import("range-parser")>} */ (
                    this.req.range(len, RANGE_OPTIONS)
                );

                // if-range
                if (!isRangeFresh(this.req, this)) {
                    ranges = -2;
                }

                if (ranges === -1) {
                    // on the error too: the error page writes back only what the error carries
                    const unsatisfiable = `bytes */${len}`;
                    this.headers["content-range"] = unsatisfiable;
                    const err = httpError(416);
                    err.headers = { "Content-Range": unsatisfiable };
                    return done(err);
                }
                if (ranges !== -2 && ranges.length === 1) {
                    this.status(206);
                    const range = ranges[0];
                    this.headers["content-range"] = `bytes ${range.start}-${range.end}/${len}`;
                    offset += range.start;
                    len = range.end - range.start + 1;
                }
            }
        }

        // only this file goes out without an etag: the error exits above compute their own, and
        // suppressing it before them made a 416 answer without one
        if (!options.etag) {
            this.req.noEtag = true;
        }

        const partial = offset > 0 || len < stat.size;

        if (this.req.method === "HEAD") {
            // len, not stat.size: a ranged HEAD answers the length of the part
            this.set("Content-Length", String(len));
            this.end();
            if (callback) callback();
            return;
        }

        // small files read whole and cached, also with no file thread: one core gets `threads: 0`, and
        // piping them instead made Actual's index.html 4.5x slower
        if (stat.size < 768 * 1024 && !partial) {
            this.app
                .readSmallFile(fullpath, stat)
                .then((data) => {
                    if (this.finished || this.aborted) {
                        // ECONNABORTED goes to a callback and never to next(), as Express reports it
                        if (this.aborted && callback) {
                            /** @type {NodeJS.ErrnoException} */
                            const err = new Error("Request aborted");
                            err.code = "ECONNABORTED";
                            callback(err);
                        }
                        return;
                    }
                    this.end(data);
                    if (callback) callback();
                })
                .catch((err) => {
                    // the worker posts only the message: the fs code is read back out of it
                    const code = /\b(E[A-Z]+)\b/.exec(err.message);
                    if (code && !err.code) err.code = code[1];
                    done(asStatError(err));
                });
        } else {
            // large files and ranges are piped
            /** @type {{highWaterMark: number, start?: number, end?: number}} */
            const opts = {
                highWaterMark: HIGH_WATERMARK
            };
            if (partial) {
                opts.start = offset;
                opts.end = Math.max(offset, offset + len - 1);
            }
            const file = fs.createReadStream(fullpath, opts);
            this.set("Content-Length", String(len));
            // pipe() forwards no error from the source
            file.on("error", (err) => {
                file.destroy();
                if (!this.headersSent) return done(asStatError(err));
                this.destroy(err);
                if (callback) callback(err);
            });
            // a client abort never reaches the source either, and the fd stayed open
            const socket = this.socket;
            const cleanup = () => file.destroy();
            this.once("close", cleanup);
            socket?.once("close", cleanup);
            file.once("close", () => {
                this.removeListener("close", cleanup);
                socket?.removeListener("close", cleanup);
            });
            // "end" fires on a full read only, never with "error"
            if (callback) {
                file.once("end", () => callback());
            }
            file.pipe(this);
        }
    }

    /**
     * Sends a file as an attachment. `filename` and `options` can both be left out, a function in
     * either position is the callback.
     *
     * @param {string} path
     * @param {string} [filename] name offered to the user, defaults to the basename of the path
     * @param {import("./options").SendFileOptions} [options] passed through to sendFile
     * @param {(err?: Error) => void} [callback]
     */
    download(path, filename, options, callback) {
        let done = callback;
        /** @type {string|null|undefined} */
        let name = filename;
        let opts = options || null;

        if (typeof filename === "function") {
            done = /** @type {any} */ (filename);
            name = null;
            opts = null;
        } else if (typeof options === "function") {
            done = /** @type {any} */ (options);
            opts = null;
        }

        if (typeof filename === "object" && (typeof options === "function" || options === undefined)) {
            name = null;
            opts = filename;
        }

        // a header option of sendFile, as Express does: it only goes out once the stat succeeded
        /** @type {Record<string, string>} */
        const headers = {
            "Content-Disposition": contentDisposition.create(Path.basename(name || path))
        };

        // the caller's headers never override the disposition
        if (opts && opts.headers) {
            for (const key of Object.keys(opts.headers)) {
                if (key.toLowerCase() !== "content-disposition") {
                    headers[key] = opts.headers[key];
                }
            }
        }

        const merged = Object.create(opts ?? null);
        merged.headers = headers;

        // a relative path resolves against cwd, as Express resolves it
        const fullPath = !merged.root ? Path.resolve(path) : path;

        return this.sendFile(fullPath, merged, done);
    }

    /**
     * Sets a header node's way: no charset added to a content-type, that is res.set.
     *
     * @param {string} field
     * @param {number|string|readonly string[]|undefined} value an array sends the header once per
     *   entry; undefined is refused, as node refuses it
     * @returns {this}
     * @throws {Error} once the headers have gone out
     * @throws {TypeError} if the name is not a token, the value is undefined, or the value holds a
     *   character that cannot go on the wire
     */
    setHeader(field, value) {
        if (this.headersSent) {
            throw headersSentError("set");
        }
        // names are validated and lowercased once, middleware writes the same ones on every request
        let key = VALIDATED_HEADER_NAMES.get(field);
        if (key === undefined) {
            validateHeaderName(field);
            key = field.toLowerCase();
            if (VALIDATED_HEADER_NAMES.size < 512) {
                VALIDATED_HEADER_NAMES.set(field, key);
            }
        }
        if (value === undefined) {
            /** @type {NodeJS.ErrnoException} */
            const err = new TypeError(`Invalid value "undefined" for header "${field}"`);
            err.code = "ERR_HTTP_INVALID_HEADER_VALUE";
            throw err;
        }
        // checked before it is stored, a bad value in here throws on the flush with nobody left to catch it
        /** @type {any} */
        let kept = value;
        if (typeof value === "string") {
            validateHeaderValue(field, value);
        } else if (!isPlainValue(value)) {
            // the text of an object, it can change after the check
            kept = Array.isArray(value) ? value.map(String) : String(value);
            validateHeaderValue(field, kept);
        }
        // node drops its Keep-Alive once the response set Connection itself, as every SSE library does
        if (key === "connection" && this.headers["keep-alive"] === SEEDED_KEEP_ALIVE) {
            delete (/** @type {Record<string, string|string[]>} */ (this.headers)["keep-alive"]);
        }
        this.headers[key] = kept;
        return this;
    }

    /**
     * Throws away any header that could not be written: setHeader refuses them, but `res.headers`
     * is the live object. Only the error page calls it, where a throw out of the flush has nobody
     * left to catch it. Everything writable stays, a middleware's headers belong on the error too.
     *
     * @returns {void}
     */
    _dropUnwritableHeaders() {
        for (const header in this.headers) {
            if (!headerIsWritable(header, this.headers[header])) {
                delete this.headers[header];
            }
        }
    }

    /**
     * node's flushHeaders(), which `@angular/ssr` calls before streaming a page. **The head does
     * not reach the wire here:** uWS holds it until the first body chunk, and its `beginWrite`
     * emits a stray CRLF before the first chunk size (HPE_INVALID_CHUNK_SIZE in node, checked on
     * v20.69.0). A second call, a finished or an aborted response write nothing.
     *
     * @returns {void}
     */
    flushHeaders() {
        if (this.#headOut || this.finished || this.aborted) {
            return;
        }
        this._res.cork(() => {
            if (!this.headersSent) {
                this.writeHead(this.statusCode);
            }
            // a plain 200 is uWS's own head
            if (this.#status !== 200 || this.#statusText !== undefined) {
                this._res.writeStatus(statusLineBytes(this.#status, this.#statusText));
            }
            this.writeHeaders(true);
        });
    }

    /**
     * node's `writeEarlyHints`. **Nothing is sent:** uWebSockets.js has no API for an informational
     * response, this only keeps Express code running. The callback is still called. `writeContinue`
     * and `writeProcessing` below are the same.
     *
     * @param {Record<string, string|string[]>} [hints]
     * @param {() => void} [callback]
     * @returns {void}
     */
    writeEarlyHints(hints, callback) {
        this.#refuseInformationAfterHead();
        if (typeof callback === "function") {
            process.nextTick(callback);
        }
    }

    /**
     * node's `writeContinue`, the `100` that answers an `Expect: 100-continue`. Nothing is sent:
     * see {@link Response#writeEarlyHints}.
     *
     * @returns {void}
     */
    writeContinue() {
        this.#refuseInformationAfterHead();
    }

    /**
     * node's `writeProcessing`, the `102`. Nothing is sent: see {@link Response#writeEarlyHints}.
     *
     * @returns {void}
     */
    writeProcessing() {
        this.#refuseInformationAfterHead();
    }

    /**
     * node throws from all three above once the head is out, and an application may rely on it.
     *
     * @returns {void}
     */
    #refuseInformationAfterHead() {
        if (this.headersSent) {
            throw headersSentError("write");
        }
    }

    /**
     * node's `addTrailers`. µWebSockets.js cannot send them, so nothing is written.
     *
     * @param {Record<string, string>|[string, string][]} [headers]
     * @returns {void}
     */
    addTrailers(headers) {}

    /**
     * node's per-response socket timeout, which cannot change µWS's fixed 10 second idle timeout.
     * The callback is registered on "timeout" as node's does, and nothing emits it.
     *
     * @param {number} msecs
     * @param {() => void} [callback]
     * @returns {this}
     */
    setTimeout(msecs, callback) {
        if (typeof callback === "function") {
            this.once("timeout", callback);
        }
        return this;
    }

    /**
     * node's `assignSocket`. There is no raw socket here.
     *
     * @param {import("net").Socket} [socket]
     * @returns {void}
     */
    assignSocket(socket) {}

    /**
     * node's `detachSocket`. There is no raw socket here.
     * @param {import("net").Socket} [socket]
     * @returns {void}
     */
    detachSocket(socket) {}

    /**
     * node's name for `statusText`.
     *
     * @returns {string|undefined}
     */
    get statusMessage() {
        return this.statusText;
    }

    set statusMessage(value) {
        this.statusText = value;
    }

    /**
     * node's `hasHeader`, case insensitive.
     *
     * @param {string} name
     * @returns {boolean}
     */
    hasHeader(name) {
        return this.headers[headerKey(name)] !== undefined;
    }

    /**
     * node's `getHeaderNames`, lowercased.
     *
     * @returns {string[]}
     */
    getHeaderNames() {
        return Object.keys(this.headers);
    }

    /**
     * node's `getRawHeaderNames`. Names are held lowercased here, so the same as getHeaderNames.
     *
     * @returns {string[]}
     */
    getRawHeaderNames() {
        return Object.keys(this.headers);
    }

    /**
     * node's `appendHeader`: a header with a value already becomes a list.
     *
     * @param {string} name
     * @param {string|readonly string[]} value
     * @returns {this}
     */
    appendHeader(name, value) {
        const key = headerKey(name);
        const current = this.headers[key];
        if (current === undefined) {
            return this.setHeader(name, value);
        }
        const merged = /** @type {string[]} */ ([]).concat(current, value);
        return this.setHeader(name, merged);
    }

    /**
     * node's `setHeaders`, from a Headers or a Map. set-cookie is read through getSetCookie, so
     * the values stay separate.
     *
     * @param {Headers|Map<string, string|readonly string[]>} headers
     * @returns {this}
     */
    setHeaders(headers) {
        if (typeof Headers === "function" && headers instanceof Headers) {
            for (const name of new Set(headers.keys())) {
                if (name === "set-cookie") {
                    this.setHeader(name, headers.getSetCookie());
                } else {
                    this.setHeader(name, /** @type {string} */ (headers.get(name)));
                }
            }
            return this;
        }
        for (const [name, value] of headers) {
            this.setHeader(name, value);
        }
        return this;
    }

    /** node asks this on its own header path before validating a value; true keeps it permissive. */
    _isLenientHeaderValidation() {
        return true;
    }

    /**
     * The other Express name for set().
     * @param {string|object} field a header name, or an object of them
     * @param {string|string[]} [value]
     * @returns {this}
     */
    header(field, value) {
        return arguments.length < 2 ? this.set(field) : this.set(field, value);
    }

    /**
     * Sets one header, or several from an object. Also available as `header()`.
     * @param {string|object} field header name, or an object of them
     * @param {string|string[]} [value]
     * @returns {this}
     */
    set(field, value) {
        // one argument is read as an object of headers, as Express does: res.set(undefined) sets nothing
        if (arguments.length < 2 || typeof field === "object") {
            const fields = /** @type {Record<string, string|string[]>} */ (field);
            for (const header in fields) {
                this.set(header, fields[header]);
            }
        } else {
            const name = headerKey(field);
            // coerced here as Express does, so res.get answers what was sent
            let out = Array.isArray(value) ? value.map(String) : String(value);
            if (name === "content-type") {
                if (Array.isArray(out)) {
                    throw new TypeError("Content-Type cannot be set to an Array");
                }
                const resolved = contentTypeSet(out);
                if (resolved === false) {
                    // an unknown extension is stored as the false express stores, so send() and
                    // json() read it as unset. setHeader first, for the checks
                    this.setHeader(field, "false");
                    this.headers[name] = /** @type {any} */ (false);
                    return this;
                }
                out = resolved;
            }
            // the name as written: a refused header is reported by it, as Express reports it
            this.setHeader(field, out);
        }
        return this;
    }

    /**
     * Reads a response header that has been set, case insensitively.
     * @param {string} field
     * @returns {any} text, or the number, the boolean or the null given to setHeader
     */
    get(field) {
        return this.headers[headerKey(field)];
    }

    /**
     * node's name for get().
     * @param {string} field
     * @returns {any}
     */
    getHeader(field) {
        return this.get(field);
    }

    /**
     * Every header set so far, a shallow copy on a null prototype as node answers: a write into the
     * live object reached the wire without setHeader's validation, see issue #6.
     * @returns {Record<string, any>}
     */
    getHeaders() {
        return Object.assign({ __proto__: null }, this.headers);
    }

    /**
     * Removes a header not flushed yet. Returns nothing, as node's does.
     *
     * @param {string} field
     */
    removeHeader(field) {
        if (this.headersSent) {
            throw headersSentError("remove");
        }
        const key = headerKey(field);
        // helmet removes a header most responses never carry, and a delete is a runtime call
        if (key in this.headers) {
            delete this.headers[key];
        }
    }

    /**
     * Adds a header without replacing what is there, for Set-Cookie and Vary.
     * @param {string} field
     * @param {string|string[]} value
     * @returns {this}
     */
    append(field, value) {
        // merged then through set(), as Express does
        const prev = this.get(field);
        let merged = value;
        if (prev) {
            merged = Array.isArray(prev)
                ? prev.concat(value)
                : Array.isArray(value)
                  ? [prev].concat(value)
                  : [prev, value];
        }
        return this.set(field, merged);
    }

    /**
     * Renders a view and sends it, or hands it to the callback and sends nothing.
     * @param {string} view view name
     * @param {Record<string, any>|((err: Error|null, html?: string) => void)} [options] locals for the
     *   view, or the callback in its place
     * @param {(err: Error|null, html?: string) => void} [callback]
     */
    render(view, options, callback) {
        if (typeof options === "function") {
            callback = /** @type {(err: Error|null, html?: string) => void} */ (options);
            options = {};
        }
        if (!options) {
            options = {};
        } else {
            options = Object.assign({}, options);
        }
        options._locals = this.locals;
        const done =
            callback ||
            ((err, str) => {
                // the router's next, as sendFile: the rest of the route is skipped
                if (err) return (this.req._leaveRoute ?? this.req.next)(err);
                this.send(str);
            });

        // req.app, as express: a mounted sub-app resolves views with its own settings
        this.req.app.render(view, options, done);
    }

    /**
     * Appends a Set-Cookie. An object value is JSON, `signed` uses cookie-parser's secret.
     * @param {string} name
     * @param {string|object} value
     * @param {{maxAge?: number, expires?: Date, path?: string, domain?: string, secure?: boolean,
     *   httpOnly?: boolean, sameSite?: boolean|"lax"|"strict"|"none", signed?: boolean,
     *   priority?: "low"|"medium"|"high", partitioned?: boolean}} [options]
     * @returns {this}
     */
    cookie(name, value, options) {
        // a copy, the options are changed below (ultimate-express#68)
        const opt = { ...options };
        // cookie-parser hangs the secret on the request
        const req = /** @type {{secret?: string}} */ (this.req);
        if (opt.signed && !req.secret) {
            throw new Error('cookieParser("secret") required for signed cookies');
        }
        let val = typeof value === "object" ? "j:" + JSON.stringify(value) : String(value);
        if (opt.maxAge != null) {
            const maxAge = opt.maxAge - 0;
            if (!isNaN(maxAge)) {
                opt.expires = new Date(Date.now() + maxAge);
                opt.maxAge = Math.floor(maxAge / 1000);
            }
        } else {
            // our cookie package refuses a null maxAge, Express's ignores it
            delete opt.maxAge;
        }
        if (opt.signed) {
            val = "s:" + sign(val, /** @type {string} */ (req.secret));
        }

        if (opt.path == null) {
            opt.path = "/";
        }

        this.append("Set-Cookie", cookie.serialize(name, val, opt));
        return this;
    }

    /**
     * Clears a cookie: expires it now, whatever `maxAge` or `expires` say. The browser matches it
     * only with the `path` and `domain` it was set with.
     * @param {string} name
     * @param {Record<string, any>} [options]
     * @returns {this}
     */
    clearCookie(name, options) {
        /** @type {Record<string, any>} */
        const opts = { path: "/", ...options, expires: new Date(1) };
        delete opts.maxAge;
        return this.cookie(name, "", opts);
    }

    /**
     * Content-Disposition: attachment, and the Content-Type of the filename's extension.
     * @param {string} [filename]
     * @returns {this}
     */
    attachment(filename) {
        const name = filename !== undefined ? Path.basename(filename) : undefined;
        if (name) {
            this.type(Path.extname(name));
        }
        this.set("Content-Disposition", contentDisposition.create(name));
        return this;
    }

    /**
     * Calls the handler whose key the Accept header matches best, `default` otherwise, 406 with
     * none. Sets Vary: Accept.
     * @param {Record<string, Function>} object handlers keyed by extension or mime type
     * @returns {this}
     */
    format(object) {
        const req = this.req;
        const keys = Object.keys(object).filter((v) => v !== "default");
        const key = keys.length > 0 ? /** @type {string|false} */ (req.accepts(keys)) : false;

        this.vary("Accept");

        // the router next, as express: a 406 leaves the route, see Walk#runRoute
        const next = req._leaveRoute ?? req.next;
        if (key) {
            this.set("Content-Type", normalizeType(key).value);
            object[key](req, this, next);
        } else if (object.default) {
            object.default(req, this, next);
        } else {
            // an error carrying the types it could have sent, as express
            const err = httpError(406);
            err.types = keys.map((type) => normalizeType(type).value);
            next(err);
        }

        return this;
    }

    /**
     * Sends JSON, honouring the "json replacer", "json spaces" and "json escape" settings.
     * @param {*} body
     * @returns {this}
     */
    json(body) {
        const hot = this.app._hot();
        // serialised before the type is set, as express: a BigInt throws with the headers untouched
        const json = stringify(body, hot.jsonReplacer, hot.jsonSpaces, hot.jsonEscape);
        if (!this.headers["content-type"]) {
            // express sets it through res.set, which refuses once the head is out: json(undefined)
            // after a writeHead has to throw here, since send() lets an undefined body through
            if (this.headersSent) {
                throw headersSentError("set");
            }
            this.headers["content-type"] = JSON_UTF8;
        }
        return this.send(json);
    }

    /**
     * JSON wrapped in the callback the query names ("jsonp callback name", default "callback"),
     * plain JSON without one.
     * @param {*} object
     * @returns {this}
     */
    jsonp(object) {
        const app = this.app;
        let callback = this.req.query[app.get("jsonp callback name")];
        let body = stringify(object, app.get("json replacer"), app.get("json spaces"), app.get("json escape"));
        let js = false;

        if (Array.isArray(callback)) {
            callback = callback[0];
        }

        if (typeof callback === "string" && callback.length !== 0) {
            callback = callback.replace(/[^[\]\w$.]/g, "");

            if (body === undefined) {
                body = "";
            } else if (typeof body === "string") {
                // the two characters JSON allows and JavaScript does not
                body = body.replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
            }
            body = "/**/ typeof " + callback + " === 'function' && " + callback + "(" + body + ");";
            js = true;
        }

        // as in json() above: express sets these through res.set, which refuses after the head
        if (this.headersSent && (!this.headers["content-type"] || js)) {
            throw headersSentError("set");
        }
        if (!this.headers["content-type"]) {
            this.headers["x-content-type-options"] = "nosniff";
            this.headers["content-type"] = "application/json; charset=utf-8";
        }
        if (js) {
            // with a callback the body is script whatever type was set before
            this.headers["x-content-type-options"] = "nosniff";
            this.headers["content-type"] = "text/javascript; charset=utf-8";
        }

        return this.send(body);
    }

    /**
     * Adds to the Link header, one entry per rel.
     * @param {Record<string, string>} links rel to url
     * @returns {this}
     */
    links(links) {
        let link = this.get("Link") || "";
        if (link) link += ", ";
        return this.set(
            "Link",
            link +
                Object.keys(links)
                    .map(function (rel) {
                        const target = links[rel];
                        // an array is several links sharing a rel, one entry each
                        if (Array.isArray(target)) {
                            return target.map((one) => "<" + one + '>; rel="' + rel + '"').join(", ");
                        }
                        return "<" + target + '>; rel="' + rel + '"';
                    })
                    .join(", ")
        );
    }

    /**
     * Sets the Location header, URL-encoded. "back" is a literal location, Express 5 dropped the
     * Referrer shortcut.
     *
     * @param {string} path
     * @returns {this}
     */
    location(path) {
        const location = encodeUrl(path);
        // stored without setHeader, so what setHeader refuses first is refused here
        if (this.headersSent) {
            throw headersSentError("set");
        }
        this.headers["location"] = location;
        return this;
    }

    /**
     * Redirects, 302 by default or `redirect(301, url)`, with a short body in the format the
     * client accepts.
     * @param {number|string} status status code, or the url when the status is left out
     * @param {string} [url]
     * @param {boolean} [forceHtml] answer with an HTML body whatever the client accepts
     */
    redirect(status, url, forceHtml = false) {
        if (typeof status !== "number" && !url) {
            url = status;
            status = 302;
        }
        // read from the closures below too, where the checker does not see the shuffle above
        const code = /** @type {number} */ (status);
        this.location(/** @type {string} */ (url));

        const address = /** @type {string} */ (this.get("Location"));
        let body;
        if (forceHtml) {
            // uppercase charset, as the redirect send and serve-static emit; format() below takes
            // the lowercase form from the mime lookup
            this.set("Content-Type", "text/html; charset=UTF-8");
            body =
                "<!DOCTYPE html>\n" +
                '<html lang="en">\n' +
                "<head>\n" +
                '<meta charset="utf-8">\n' +
                "<title>Redirecting</title>\n" +
                "</head>\n" +
                "<body>\n" +
                `<pre>Redirecting to ${escapeHtml(address)}</pre>\n` +
                "</body>\n" +
                "</html>\n";
        } else {
            this.format({
                text: () => {
                    this.set("Content-Type", "text/plain; charset=utf-8");
                    body = `${statuses.message[code]}. Redirecting to ${address}`;
                },
                html: () => {
                    this.set("Content-Type", "text/html; charset=utf-8");
                    // express 5.3's markup, no <html> element, byte for byte
                    const message = statuses.message[code];
                    body =
                        `<!DOCTYPE html><head><title>${message}</title></head>` +
                        `<body><p>${message}. Redirecting to ${escapeHtml(address)}</p></body>`;
                },
                default: () => {
                    // no Content-Type, as Express leaves it when the client accepts neither
                    body = "";
                }
            });
        }
        // after format(), as Express: the answer to a refused status carries its Vary
        this.status(code);
        // before the HEAD check, as Express: a HEAD answers the GET body's length
        this.set("Content-Length", String(Buffer.byteLength(body ?? "")));
        if (this.req.method === "HEAD") {
            this.end();
        } else {
            this.end(body);
        }
    }

    /**
     * Sets Content-Type from an extension (octet-stream when unknown, unlike res.set) or a type
     * with a slash as written. Also `contentType()`.
     * @param {string} type
     * @returns {this}
     */
    type(type) {
        // the same few arguments on every response: the stored value, validated the first time.
        // Not past a set or setHeader replaced on the response, a library watching the headers
        const cached = TYPE_VALUES.get(type);
        if (cached !== undefined && this.set === RESPONSE_SET && this.setHeader === RESPONSE_SET_HEADER) {
            if (this.headersSent) {
                throw headersSentError("set");
            }
            this.headers["content-type"] = cached;
            return this;
        }
        const ct = type.indexOf("/") === -1 ? contentTypeFor(type) : type;
        this.set("Content-Type", ct);
        const stored = this.headers["content-type"];
        if (
            typeof stored === "string" &&
            TYPE_VALUES.size < 256 &&
            this.set === RESPONSE_SET &&
            this.setHeader === RESPONSE_SET_HEADER
        ) {
            TYPE_VALUES.set(type, stored);
        }
        return this;
    }

    /**
     * Adds a field to Vary, without repeating one already there.
     * @param {string|string[]} field
     * @returns {this}
     * @throws {TypeError} with no field at all; an empty list does nothing, as the vary package decides
     */
    vary(field) {
        vary(/** @type {import("http").ServerResponse} */ (/** @type {unknown} */ (this)), field);
        return this;
    }

    /** The same object as socket, which node carries under both names. */
    get connection() {
        return this.socket;
    }

    /**
     * Writable's plain property, replaced by a getter over our own flag since its machinery is
     * bypassed here. The directive sits outside this block or it reads as a JSDoc tag.
     */
    // @ts-expect-error TS2611, the accessor replacing the base property is deliberate
    get writableFinished() {
        return this.finished && !this.aborted && !this.#awaitsEnd;
    }

    /**
     * True from end(), also while its bytes wait for a drain, and false when the client went before it:
     * `if (!res.writableEnded)` in a 'close' listener is how an application knows it has to cancel.
     */
    // @ts-expect-error TS2611, the accessor replacing the base property is deliberate
    get writableEnded() {
        return (
            (this.finished && !this.aborted && !this.#awaitsEnd) ||
            (this.#stream !== null && this.#stream.deferredEnd !== null)
        );
    }

    /**
     * node's plain property, true forever. The base one is false once destroyed, and stream.finished()
     * took that for an answer gone out.
     */
    // @ts-expect-error TS2611, the accessor replacing the base property is deliberate
    get writable() {
        return true;
    }

    /** @override */
    set writable(value) {
        Object.defineProperty(this, "writable", { configurable: true, enumerable: true, writable: true, value });
    }
};

// what type() compares against before it skips set() and setHeader()
const RESPONSE_SET = module.exports.prototype.set;
const RESPONSE_SET_HEADER = module.exports.prototype.setHeader;

// express's other name for res.type, on the prototype so no own property is written per response
/** @type {{contentType?: typeof module.exports.prototype.type}} */ (module.exports.prototype).contentType =
    module.exports.prototype.type;

// Node 26.11 hands a piped chunk straight to _write when the source has no other 'data' listener,
// past a write() that compression replaced on the response: gzip and plain bytes mixed
// (nodejs/node#66596). Where write() is replaced, a no-op listener on the source turns that off.
const [nodeMajor, nodeMinor] = process.versions.node.split(".").map(Number);
if (nodeMajor === 26 && nodeMinor >= 11) {
    const noop = () => {};
    const keepPipeOnWrite = (/** @type {import("stream").Readable} */ source) => {
        source.on("data", noop);
    };
    const inheritedWrite = module.exports.prototype.write;
    Object.defineProperty(module.exports.prototype, "write", {
        configurable: true,
        get() {
            return inheritedWrite;
        },
        /** @this {any} @param {Function} replaced */
        set(replaced) {
            Object.defineProperty(this, "write", {
                configurable: true,
                enumerable: true,
                writable: true,
                value: replaced
            });
            this.once("pipe", keepPipeOnWrite);
        }
    });
}
