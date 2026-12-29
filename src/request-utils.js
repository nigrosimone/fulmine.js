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

const { isIP } = require("node:net");

/** @typedef {import("./request.js")} Request */

// accepts and type-is declare a node IncomingMessage but read two or three names off .headers. They
// get those alone, so req.headers is not built for them
/** @param {Record<string, string|undefined>} headers @returns {import("http").IncomingMessage} */
const messageWith = (headers) => /** @type {import("http").IncomingMessage} */ (/** @type {unknown} */ ({ headers }));

/**
 * Writes an address like node's socket.remoteAddress, which is inet_ntop and so RFC 5952: leading
 * zeros dropped, the longest zero run written "::", the last four bytes dotted for a mapped IPv4.
 * Printed in full, req.ip was "0000:0000:0000:0000:0000:0000:0000:0001" where Express says "::1".
 *
 * @param {number[]} groups the eight 16-bit groups, most significant first
 * @returns {string}
 */
function formatIPv6(groups) {
    // longest run of zero groups, leftmost on a tie, which is the run inet_ntop replaces
    let bestStart = -1;
    let bestLength = 0;
    for (let i = 0; i < 8; i++) {
        if (groups[i] !== 0) continue;
        let run = 1;
        while (i + run < 8 && groups[i + run] === 0) run++;
        if (run > bestLength) {
            bestStart = i;
            bestLength = run;
        }
        i += run - 1;
    }
    // a single zero group is written as "0", not as "::"
    if (bestLength < 2) {
        bestStart = -1;
        bestLength = 0;
    }

    // ::ffff:a.b.c.d, and the deprecated ::a.b.c.d. The test is inet_ntop's own, including that a
    // run of seven leading zeros never reaches it, since group 6 is inside the run by then.
    const mixed =
        bestStart === 0 &&
        (bestLength === 6 || (bestLength === 7 && groups[7] !== 1) || (bestLength === 5 && groups[5] === 0xffff));

    let out = "";
    for (let i = 0; i < 8; i++) {
        if (bestStart !== -1 && i >= bestStart && i < bestStart + bestLength) {
            if (i === bestStart) out += ":";
            continue;
        }
        if (i !== 0) out += ":";
        if (mixed && i === 6) {
            out += `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`;
            break;
        }
        out += groups[i].toString(16);
    }
    // a run reaching the end leaves a trailing group to close the "::"
    if (bestStart !== -1 && bestStart + bestLength === 8) out += ":";
    return out;
}

/**
 * Whether these sixteen bytes are an IPv4-mapped address, ::ffff:0:0/96: ten zero bytes then
 * 0xffff. Ten comparisons rather than a loop, this runs on every address that is read.
 *
 * @param {Uint8Array} bytes exactly sixteen of them
 * @returns {boolean}
 */
function isMappedIPv4(bytes) {
    return (
        bytes[10] === 0xff &&
        bytes[11] === 0xff &&
        bytes[0] === 0 &&
        bytes[1] === 0 &&
        bytes[2] === 0 &&
        bytes[3] === 0 &&
        bytes[4] === 0 &&
        bytes[5] === 0 &&
        bytes[6] === 0 &&
        bytes[7] === 0 &&
        bytes[8] === 0 &&
        bytes[9] === 0
    );
}

/**
 * Whether node would report an IPv4 peer as "::ffff:a.b.c.d", which it does on a dual stack
 * listener. Only the address invented after the response asks, a read one says by its width.
 *
 * @param {import("./application.js").Application} app the application the request arrived at
 * @returns {boolean}
 */
function mapsIPv4Peer(app) {
    const host = app._listenHost;
    return !(host && isIP(host) === 4);
}

/** What µWS returns for a proxied address when no PROXY protocol preamble arrived. */
const emptyAddress = new ArrayBuffer(0);

const discardedDuplicates = new Set([
    "age",
    "authorization",
    "content-length",
    "content-type",
    "etag",
    "expires",
    "from",
    "host",
    "if-modified-since",
    "if-unmodified-since",
    "last-modified",
    "location",
    "max-forwards",
    "proxy-authorization",
    "referer",
    "retry-after",
    "server",
    "user-agent"
]);

/**
 * One header off flat entries, repeats folded node's way. Not for set-cookie, whose folded form is an
 * array.
 *
 * @param {string[]} entries name, value, name, value
 * @param {string} name lowercase
 * @returns {string|undefined}
 */
function foldedHeader(entries, name) {
    let value;
    for (let i = 0, len = entries.length; i < len; i += 2) {
        if (entries[i] === name) {
            if (value === undefined) {
                value = entries[i + 1];
            } else if (!discardedDuplicates.has(name)) {
                value += (name === "cookie" ? "; " : ", ") + entries[i + 1];
            }
        }
    }
    return value;
}

/**
 * The headers object of flat entries, repeats folded node's way: Set-Cookie an array, Cookie joined
 * with "; ", discardedDuplicates first value only, the rest ", ".
 *
 * @param {string[]} entries name, value, name, value
 * @returns {import("http").IncomingHttpHeaders}
 */
function foldHeaders(entries) {
    // a plain object as node's, so Object.hasOwn keeps a header named "constructor" from
    // folding into Object.prototype's member
    /** @type {import("http").IncomingHttpHeaders} */
    const headers = {};
    for (let index = 0, len = entries.length; index < len; index += 2) {
        const value = entries[index + 1];
        const key = entries[index];
        if (headers[key] !== undefined && Object.hasOwn(headers, key)) {
            if (discardedDuplicates.has(key)) {
                continue;
            }
            if (key === "cookie") {
                headers[key] += "; " + value;
            } else if (key === "set-cookie") {
                /** @type {string[]} */ (headers[key]).push(value);
            } else {
                headers[key] += ", " + value;
            }
            continue;
        }
        if (key === "set-cookie") {
            headers[key] = [value];
        } else {
            headers[key] = value;
        }
    }
    return headers;
}

// The methods node's parser accepts, so the set a request can arrive with behind Express. uWS takes
// any token, so without this `{"a":1}GET /path HTTP/1.1` is a request with `{"A":1}GET` as the
// method. See _mustRefuse.
const KNOWN_METHODS = new Set(require("http").METHODS);

/**
 * Whether a request target is printable ASCII, as node's parser requires: uWS decodes it as UTF-8,
 * and a proxy reading the same bytes would disagree about the path. Control characters are uWS's
 * to refuse.
 *
 * @param {string} target the path or the query string, as µWS decoded it
 * @returns {boolean}
 */
function isAsciiTarget(target) {
    for (let i = 0; i < target.length; i++) {
        if (target.charCodeAt(i) > 0x7e) {
            return false;
        }
    }
    return true;
}

/**
 * Whether `chunked` comes last, RFC 9112: `chunked, gzip` is a 400 to node, and uWS guesses.
 * Read per header, so a list split across two headers is refused too.
 *
 * @param {string} value one transfer-encoding header, as uWS hands it over
 * @returns {boolean}
 */
function endsWithChunked(value) {
    const last = value.slice(value.lastIndexOf(",") + 1).trim();
    // a coding may carry parameters, which are not part of its name
    const semicolon = last.indexOf(";");
    if ((semicolon === -1 ? last : last.slice(0, semicolon)).trim().toLowerCase() !== "chunked") {
        return false;
    }
    // and only once. "chunked, chunked" ends with it and is still nonsense: a sender may not frame
    // a body twice, and uWS reads whatever follows as the next request on the connection
    const codings = value.split(",");
    let chunkedCount = 0;
    for (const coding of codings) {
        const parameter = coding.indexOf(";");
        if ((parameter === -1 ? coding : coding.slice(0, parameter)).trim().toLowerCase() === "chunked") {
            chunkedCount++;
        }
    }
    return chunkedCount === 1;
}

/**
 * Whether a Connection header says the connection ends with this response. It is a list:
 * "keep-alive, close" closes too, and comparing against an exact "close" read the bytes after that
 * request as another one. A scan, since a split and a lowercase allocate on every request.
 *
 * @param {string} value as µWS hands it over
 * @returns {boolean}
 */
function saysClose(value) {
    // what clients actually send, almost always: two interned compares answer before the scan
    if (value === "keep-alive") {
        return false;
    }
    if (value === "close") {
        return true;
    }
    const length = value.length;
    let at = 0;
    while (at < length) {
        while (at < length) {
            const code = value.charCodeAt(at);
            if (code !== 0x20 && code !== 0x09) {
                break;
            }
            at++;
        }
        const start = at;
        while (at < length && value.charCodeAt(at) !== 0x2c) {
            at++;
        }
        let end = at;
        while (end > start) {
            const code = value.charCodeAt(end - 1);
            if (code !== 0x20 && code !== 0x09) {
                break;
            }
            end--;
        }
        if (
            end - start === 5 &&
            (value.charCodeAt(start) | 0x20) === 0x63 &&
            (value.charCodeAt(start + 1) | 0x20) === 0x6c &&
            (value.charCodeAt(start + 2) | 0x20) === 0x6f &&
            (value.charCodeAt(start + 3) | 0x20) === 0x73 &&
            (value.charCodeAt(start + 4) | 0x20) === 0x65
        ) {
            return true;
        }
        at++;
    }
    return false;
}

/**
 * The path of the url the request carries now, off req.url on every access as Express reads it;
 * the cached field answers while the two agree.
 *
 * @param {Request} req
 * @returns {string}
 */
function currentPath(req) {
    const url = req.url;
    if (url === req._lastUrl) {
        return req._path;
    }
    const query = url.indexOf("?");
    return query === -1 ? url : url.slice(0, query);
}

/**
 * Whether a content-length is a plain count of bytes, which is the only thing RFC 9112 allows.
 *
 * uWS trims the value and takes whatever is left, so "", "abc", "+1", "-1", "0x10" and "1e2" all
 * arrive here, and each one makes uWS frame the request as carrying no body. Node refuses them all.
 *
 * @param {string} value as uWS hands it over
 * @returns {boolean}
 */
function isByteCount(value) {
    if (value.length === 0) {
        return false;
    }
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        if (code < 0x30 || code > 0x39) {
            return false;
        }
    }
    // A count nothing can represent is not a count. Node refuses one that overflows, uWS framed the
    // request as something else. The length test first, so an ordinary value never parses.
    if (value.length > 15 && Number(value) > Number.MAX_SAFE_INTEGER) {
        return false;
    }
    return true;
}

module.exports = {
    messageWith,
    formatIPv6,
    isMappedIPv4,
    mapsIPv4Peer,
    emptyAddress,
    foldedHeader,
    foldHeaders,
    KNOWN_METHODS,
    isAsciiTarget,
    endsWithChunked,
    saysClose,
    currentPath,
    isByteCount
};
