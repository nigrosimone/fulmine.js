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

"use strict";

const { internalized } = require("./utils.js");

// what the empty prefix compiles to, one object so a mount without a path is told by identity
const EMPTY_REGEX = new RegExp(``);

// a parameter name is a javascript identifier to path-to-regexp: /:café is a name, \w stops at ASCII
const ID_START = /[$_\p{ID_Start}]/u;
// the two joiners are written as escapes on purpose: as themselves they are invisible here
const ID_CONTINUE = /[$\u200c\u200d\p{ID_Continue}]/u;

/**
 * Reads a parameter name out of a pattern, by code points so a surrogate pair is read whole.
 *
 * @param {string} text the pattern, or the contents of one optional group
 * @param {number} from the index just past the ":" or the "*"
 * @returns {{name: string, next: number}} the name, empty when there is none, and where it ended
 */
function readParamName(text, from) {
    let i = from;
    let name = "";
    while (i < text.length) {
        const char = String.fromCodePoint(/** @type {number} */ (text.codePointAt(i)));
        if (!(name === "" ? ID_START : ID_CONTINUE).test(char)) {
            break;
        }
        name += char;
        i += char.length;
    }
    return { name, next: i };
}

/**
 * Escapes a string for use inside a regular expression, as path-to-regexp escapes it.
 * @param {string} str
 * @returns {string}
 */
function escapeRe(str) {
    return str.replace(/[.+*?^${}()[\]|/\\]/g, "\\$&");
}

/**
 * path-to-regexp's negate(): a class matching anything but what these two strings could start, so
 * a capture cannot backtrack over the literal text after it.
 *
 * @param {string} a
 * @param {string} b
 * @returns {string}
 */
function negate(a, b) {
    if (b.length > a.length) {
        return negate(b, a);
    }
    if (a === b) {
        b = "";
    }
    if (b.length > 1) {
        return `(?:(?!${escapeRe(a)}|${escapeRe(b)})[^])`;
    }
    if (a.length > 1) {
        return `(?:(?!${escapeRe(a)})[^${escapeRe(b)}])`;
    }
    return `[^${escapeRe(a + b)}]`;
}

// a named capture group opening, how the names are read back out of a finished pattern
const NAMED_GROUP = /\(\?<([^>]+)>/g;

/**
 * What a compiled pattern captures. Beside the regex and not on it: one own property takes a
 * RegExp off V8's fast path, replace() 37ns to 808ns, test() 22ns to 78ns.
 *
 * @typedef {{wildcardNames: string[], paramNames: string[], outputNames: string[], isWildcard: boolean[]}} PatternMeta
 */
const patternMeta = new WeakMap();

/**
 * What patternToRegex worked out, undefined for the application's own RegExp.
 * @param {RegExp} pattern
 * @returns {PatternMeta|undefined}
 */
function getPatternMeta(pattern) {
    return patternMeta.get(pattern);
}

// the characters path-to-regexp reserves: escaped they are literals, bare they throw
const RESERVED = "?+()[]!}";
// the characters that are literals in a path and not in a regex
const REGEX_ONLY = ".^$|";

/**
 * @param {string} str
 * @returns {string} the text as a regex that matches it, a slash left alone
 */
function escapeText(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * One path on its way to a regex. Each read method takes one token of the pattern, moves `at` past
 * it and appends to `source`; the other fields are what a token has to know of the ones before it.
 */
class PathCompiler {
    /** Where the reading is. @type {number} */
    at = 0;

    /** The regex written so far. @type {string} */
    source = "";

    /** The groups that are wildcards. @type {string[]} */
    wildcardNames = [];

    /**
     * Express takes /:a/:a and two groups cannot share a name: a repeat gets a spelling of its
     * own, mapped back on the way out, and the last occurrence wins as express reports it.
     * @type {Map<string, string>}
     */
    outputNames = new Map();

    /** Whether the last token was a :parameter or a wildcard, read by the next optional group. @type {boolean} */
    afterCapture = false;

    /**
     * The last wildcard, so an optional group right after it can rewrite the two into one
     * alternation, see closeOptional().
     * @type {{start: number, end: number, body: string, name: string}|null}
     */
    lastWildcard = null;

    /** path-to-regexp's backtrack: the literal text since the last capture. @type {string} */
    textSinceCapture = "";

    /**
     * The same since the last wildcard. A later wildcard is held to one segment, /*a/*b would
     * divide /x/y/ two ways.
     * @type {string}
     */
    textSinceWildcard = "";

    /** @type {boolean} */
    lastCaptureWasWildcard = false;

    /** @type {boolean} */
    wildcardInSegment = false;

    /** @type {boolean} */
    paramInSegment = false;

    /**
     * @param {string} pattern
     * @param {boolean} strict
     */
    constructor(pattern, strict) {
        this.pattern = pattern;
        this.strict = strict;
    }

    /** @returns {string} the whole pattern as a regex, without the anchors */
    compile() {
        while (this.at < this.pattern.length) {
            this.readToken();
        }
        return this.source;
    }

    /** Reads what starts here. */
    readToken() {
        const { pattern, at } = this;
        const ch = pattern[at];
        if (ch === "\\" && at + 1 < pattern.length) {
            return this.readEscape();
        }
        if (ch === "*") {
            return this.readWildcard();
        }
        if (ch === "{") {
            return pattern[at + 1] === "*" ? this.readOptionalWildcard() : this.readOptional();
        }
        if (ch === ":") {
            return this.readParam();
        }
        if (RESERVED.includes(ch)) {
            throw new Error(`Unexpected ${ch} at index ${at}: ${pattern}`);
        }
        this.source += REGEX_ONLY.includes(ch) ? "\\" + ch : ch;
        this.noteText(ch);
        this.afterCapture = false;
        this.at++;
    }

    /** \x: the character as it is. */
    readEscape() {
        const escaped = this.pattern[this.at + 1];
        this.source += "\\" + escaped;
        this.noteText(escaped);
        this.at += 2;
    }

    /** *splat: one or more characters, slashes included; /te*st is "/te" then a wildcard "st". */
    readWildcard() {
        const name = this.readName();
        const group = this.wildcardGroup(name);
        const body = this.wildcardBody();
        const start = this.source.length;
        this.source += `(?<${group}>${body})`;
        this.lastWildcard = { start, end: this.source.length, body, name };
        // a following group is held to one segment, as after a parameter
        this.afterCapture = true;
    }

    /** {*splat}: zero or more segments, so it also matches the mount point. */
    readOptionalWildcard() {
        const { pattern } = this;
        const close = pattern.indexOf("}", this.at);
        const end = close === -1 ? pattern.length : close;
        const name = pattern.slice(this.at + 2, end);
        this.at = end + 1;
        if (!name) {
            throw new Error(`Wildcard must be named in Express 5: use {*splat} (in "${pattern}")`);
        }
        const group = this.wildcardGroup(name);
        const body = this.wildcardBody();
        if (this.source.endsWith("/")) {
            // the slash is part of the alternative as express compiles it: /a/{*w} answers
            // /a/ and /a/x, not /a. Non-strict loosens a trailing slash instead
            this.source = this.source.slice(0, this.source.endsWith("\\/") ? -2 : -1);
            this.source += this.strict ? `(?:/(?<${group}>${body})|/)` : `(?:/(?<${group}>${body}))?/?`;
        } else {
            this.source += `(?<${group}>${body}|)`;
        }
        this.afterCapture = false;
    }

    /** An optional group, which may itself contain a parameter: {.:ext}, {/:page}. */
    readOptional() {
        const content = this.readBraces();
        const body = this.optionalParamBody(content);
        let group = "";
        let i = 0;
        while (i < content.length) {
            if (content[i] === ":") {
                const { name, next } = readParamName(content, i + 1);
                group += `(?<${this.uniqueName(name)}>${body})`;
                i = next;
            } else {
                group += escapeText(content[i++]);
            }
        }
        this.closeOptional(group);
        this.noteText(content);
        this.afterCapture = false;
    }

    /** @returns {string} what is between this brace and the one that closes it */
    readBraces() {
        const { pattern } = this;
        const start = this.at + 1;
        let depth = 1;
        for (let i = start; i < pattern.length; i++) {
            if (pattern[i] === "{") {
                depth++;
            } else if (pattern[i] === "}" && --depth === 0) {
                this.at = i + 1;
                return pattern.slice(start, i);
            }
        }
        throw new Error(`Unexpected end at index ${pattern.length}, expected }: ${pattern}`);
    }

    /**
     * What a parameter inside an optional group may match. After a :parameter it must not swallow
     * the separator: express splits /a.b.c against /:file{.:ext} as file=a.b, ext=c. After static
     * text it takes everything: /file.tar.gz gives ext=tar.gz. The whole separator, as a
     * lookahead: /:foo{abc:bar} on /123abcabc is foo=123, bar=abc.
     *
     * @param {string} content what the group holds
     * @returns {string}
     */
    optionalParamBody(content) {
        const colon = content.indexOf(":");
        if (!this.afterCapture || colon <= 0) {
            return "[^/]+";
        }
        const separator = escapeText(content.slice(0, colon));
        return colon === 1 ? `[^/${separator}]+|${separator}` : `(?:(?!${separator})[^/])+|${separator}`;
    }

    /**
     * Writes an optional group. Right after a wildcard, `(?<w>[^]+)(?:group)?` greedy never lets
     * the group match, and lazy it loses the empty last segment of /a/b/: path-to-regexp writes
     * the two branches out, group first.
     *
     * @param {string} group
     */
    closeOptional(group) {
        const wildcard = this.lastWildcard;
        if (wildcard === null || wildcard.end !== this.source.length) {
            this.source += `(?:${group})?`;
            return;
        }
        const second = this.wildcardGroup(wildcard.name);
        const before = this.source.slice(0, wildcard.start);
        const written = this.source.slice(wildcard.start);
        this.source = `${before}(?:${written}${group}|(?<${second}>${wildcard.body}))`;
    }

    /** :name, one segment or the part of it the text around it leaves. */
    readParam() {
        const name = this.readName();
        const group = this.uniqueName(name);
        const body = this.paramBody();
        this.source += `(?<${group}>${body})`;
        this.textSinceCapture = "";
        this.lastCaptureWasWildcard = false;
        this.paramInSegment = true;
        this.afterCapture = true;
    }

    /**
     * How much of its segment a parameter may take: alone everything up to the slash, next to a
     * wildcard up to the text between them, a second parameter may also be exactly that text.
     *
     * @returns {string}
     */
    paramBody() {
        // a following optional group needs room to match, so the parameter gives ground
        const repeat = this.pattern[this.at] === "{" ? "+?" : "+";
        if (this.wildcardInSegment) {
            return negate("/", this.textSinceCapture) + repeat;
        }
        if (this.wildcardLaterInSegment()) {
            return negate("/", this.textAhead()) + repeat;
        }
        if (this.paramInSegment) {
            return `${negate("/", this.textSinceCapture)}${repeat}|${escapeRe(this.textSinceCapture)}`;
        }
        return "[^/]" + repeat;
    }

    /**
     * What a wildcard may match here: the first one everything, one sharing a segment with an
     * earlier one stops at the text between them, one in a later segment is held to that segment.
     *
     * @returns {string}
     */
    wildcardBody() {
        let body = "[^]+";
        if (this.wildcardInSegment) {
            body = `${negate(this.textSinceCapture, "")}+`;
        } else if (this.textSinceWildcard) {
            body = `${negate(this.textSinceWildcard, "")}+|${negate("/", "")}+`;
        }
        this.textSinceCapture = "";
        this.textSinceWildcard = "";
        this.lastCaptureWasWildcard = true;
        this.wildcardInSegment = true;
        return body;
    }

    /**
     * The name after a ":" or a "*", moving past it.
     *
     * @returns {string}
     */
    readName() {
        const { name, next } = readParamName(this.pattern, this.at + 1);
        this.at = next;
        if (!name) {
            throw new Error(
                `Missing parameter name at index ${next}: ${this.pattern}; visit https://git.new/pathToRegexpError for info`
            );
        }
        return name;
    }

    /**
     * @param {string} name
     * @returns {string} the name its group gets, see outputNames
     */
    uniqueName(name) {
        let group = name;
        let n = 2;
        while (this.outputNames.has(group)) {
            group = name + "$" + n++;
        }
        this.outputNames.set(group, name);
        return group;
    }

    /**
     * @param {string} name
     * @returns {string} the same, for a wildcard
     */
    wildcardGroup(name) {
        const group = this.uniqueName(name);
        this.wildcardNames.push(group);
        return group;
    }

    /** @param {string} text literal text as it is written */
    noteText(text) {
        this.textSinceCapture += text;
        if (this.lastCaptureWasWildcard) {
            this.textSinceWildcard += text;
        }
        if (text.includes("/")) {
            this.wildcardInSegment = false;
            this.paramInSegment = false;
        }
    }

    /** @returns {boolean} whether a wildcard is still to come in this segment */
    wildcardLaterInSegment() {
        const { pattern } = this;
        for (let i = this.at; i < pattern.length && pattern[i] !== "/"; i++) {
            if (pattern[i] === "*") {
                return true;
            }
            if (pattern[i] === "\\") {
                i++;
            }
        }
        return false;
    }

    /** @returns {string} the literal text right after this point, which the capture must not swallow */
    textAhead() {
        const { pattern } = this;
        let text = "";
        for (let i = this.at; i < pattern.length && !":*{}".includes(pattern[i]); i++) {
            text += pattern[i] === "\\" ? (pattern[++i] ?? "") : pattern[i];
        }
        return text;
    }
}

/**
 * Compiles a path into a regex, following path-to-regexp v8: `:param` one segment, `/*splat` one
 * or more captured as an array, `{...}` optional, `\x` an escaped literal. A bare `*`, an unnamed
 * parameter, an inline regex and `+`, `?`, `()` throw at startup, as v8 does. The names go in a
 * WeakMap beside the regex, see PatternMeta.
 *
 * @param {string|RegExp} pattern
 * @returns {RegExp}
 */
function patternToRegex(pattern, isPrefix = false, caseSensitive = true, strict = false) {
    if (pattern instanceof RegExp) {
        // the application's own RegExp matches as written, as in express
        return pattern;
    }
    if (isPrefix && pattern === "") {
        return EMPTY_REGEX;
    }
    const compiler = new PathCompiler(pattern, strict);
    const source = compiler.compile();
    // non-strict allows one trailing slash in the pattern, as express; a mount ends at a segment
    // boundary and the slash belongs to what follows
    const ending = isPrefix ? "(?=$|/)" : strict ? "$" : "/?$";
    const regex = new RegExp(`^${source}${ending}`, caseSensitive ? "" : "i");
    // read back out of the finished pattern, so the list cannot disagree with it; asking each name
    // beats a for-in over match.groups, 176ns against 349
    const paramNames = [...source.matchAll(NAMED_GROUP)].map((m) => internalized(m[1]));
    patternMeta.set(regex, {
        wildcardNames: compiler.wildcardNames,
        paramNames,
        outputNames: paramNames.map((name) => internalized(compiler.outputNames.get(name) ?? name)),
        isWildcard: paramNames.map((name) => compiler.wildcardNames.includes(name))
    });
    return regex;
}

module.exports = { patternToRegex, getPatternMeta, EMPTY_REGEX };
