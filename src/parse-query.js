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

/*
The parser from fast-querystring 1.1.x (https://github.com/anonrig/fast-querystring), Copyright
(c) 2022 Yagiz Nizipli, MIT, notice in NOTICE at the root of this package. Vendored for one change:
the result inspects as the bare null-prototype object Express shows.
*/

const { inspect } = require("util");
const { unescape } = require("querystring");
const fastDecode = require("fast-decode-uri-component");

const plusRegex = /\+/g;
const OPEN_BRACKET = /%5B/gi;
const CLOSE_BRACKET = /%5D/gi;

/**
 * A text with a broken percent sequence as qs leaves it: literal, but the brackets are decoded before.
 *
 * @param {string} text
 * @returns {string}
 */
function undecoded(text) {
    return text.replace(OPEN_BRACKET, "[").replace(CLOSE_BRACKET, "]");
}

/**
 * Whether a "]", written or escaped, is right before this index.
 *
 * @param {string} input
 * @param {number} index
 * @returns {boolean}
 */
function afterCloseBracket(input, index) {
    const last = input.charCodeAt(index - 1);
    // "]", or the "D" of a "%5D" in either case
    return (
        last === 93 ||
        ((last === 68 || last === 100) && input.charCodeAt(index - 2) === 53 && input.charCodeAt(index - 3) === 37)
    );
}

// The result: nothing of Object.prototype is reachable, as on Object.create(null), but V8 keeps its
// properties fast where Object.create(null) starts in dictionary mode, a for-in over the query
// measured 3x cheaper. Object.getPrototypeOf answers an empty null-prototype object, not null.
// Typed as a plain record, as NullObject in utils.js
const QueryObject = /** @type {new () => Record<string, any>} */ (/** @type {unknown} */ (function () {}));
QueryObject.prototype = Object.create(null);
// printed as Express prints node's querystring result, "[Object: null prototype] { a: '1' }"
Object.defineProperty(QueryObject.prototype, inspect.custom, {
    value: function () {
        return Object.assign(Object.create(null), this);
    }
});

/**
 * node's querystring.parse semantics on a null-prototype result: repeated keys become arrays, '+'
 * is a space, a broken percent sequence keeps the escapes around it decoded, 1000 pairs at most.
 * `capture` collects the decoded pairs flat so `get query` can replay them, a repeated key marks it
 * invalid. `separatorLimit` is body-parser's parameterCount: over it the overflow flag is set and
 * the caller answers 413. `qsRules` is qs at depth 0 instead: a broken sequence leaves the whole
 * text literal, an empty name and "__proto__" are dropped. Two shapes set the qsOnly flag and stop,
 * the caller asks qs: a second "=" after a "]", which can end the name, and a "[name]", which qs strips.
 *
 * @param {string} input
 * @param {string[] & {invalid?: boolean}} [capture]
 * @param {number} [separatorLimit]
 * @param {boolean} [qsRules]
 * @returns {Record<string, string | string[]>}
 */
function parseQuery(input, capture, separatorLimit, qsRules) {
    const result = new QueryObject();
    if (separatorLimit !== undefined) {
        parseQuery.overflow = false;
    }
    if (qsRules) {
        parseQuery.qsOnly = false;
    }

    if (typeof input !== "string") {
        return result;
    }

    const inputLength = input.length;
    if (inputLength === 0) {
        return result;
    }
    let separators = 0;
    let pairs = 0;
    let key;
    let value = "";
    let startingIndex = -1;
    let equalityIndex = -1;
    let shouldDecodeKey = false;
    let shouldDecodeValue = false;
    let keyHasPlus = false;
    let valueHasPlus = false;
    let hasBothKeyValuePair;
    let c;

    // a boundary of input.length + 1, so the last pair is handled inside the loop
    for (let i = 0; i < inputLength + 1; i++) {
        c = i !== inputLength ? input.charCodeAt(i) : 38;

        // '&' or the end of the input closes the current pair
        if (c === 38) {
            // real separators only, not the synthetic closing one, counted exactly as
            // parameterCount counts them
            if (i !== inputLength && separatorLimit !== undefined && ++separators === separatorLimit) {
                parseQuery.overflow = true;
                return result;
            }
            hasBothKeyValuePair = equalityIndex > startingIndex;

            // the equality index doubles as the end of the key when there was no '='
            if (!hasBothKeyValuePair) {
                equalityIndex = i;
            }

            key = input.slice(startingIndex + 1, equalityIndex);

            // only a pair with at least an '=' or a non-empty key lands in the result
            let lands = hasBothKeyValuePair || key.length > 0;
            if (lands) {
                if (keyHasPlus) {
                    key = key.replace(plusRegex, " ");
                }
                if (shouldDecodeKey) {
                    key = fastDecode(key) ?? (qsRules ? undecoded(key) : unescape(key));
                }
                if (hasBothKeyValuePair) {
                    value = input.slice(equalityIndex + 1, i);
                    if (valueHasPlus) {
                        value = value.replace(plusRegex, " ");
                    }
                    if (shouldDecodeValue) {
                        value = fastDecode(value) ?? (qsRules ? undecoded(value) : unescape(value));
                    }
                }
                if (qsRules) {
                    lands = key !== "" && key !== "__proto__";
                    // the "[" can be escaped, so "%" is asked too
                    c = input.charCodeAt(startingIndex + 1);
                    if ((c === 91 || c === 37) && key[0] === "[" && key.endsWith("]")) {
                        parseQuery.qsOnly = true;
                        return result;
                    }
                }
            }

            if (lands) {
                const currentValue = result[key];
                if (currentValue === undefined) {
                    result[key] = value;
                    if (capture !== undefined) {
                        capture.push(key, value);
                    }
                } else {
                    if (capture !== undefined) {
                        capture.invalid = true;
                    }
                    // value.pop is cheaper than Array.isArray here, as upstream measured
                    if (currentValue.pop) {
                        currentValue.push(value);
                    } else {
                        result[key] = [currentValue, value];
                    }
                }
            }

            // node's maxKeys and qs's parameterLimit, both 1000; a body is refused before
            if (separatorLimit === undefined && ++pairs === 1000) {
                return result;
            }

            value = "";
            startingIndex = i;
            equalityIndex = i;
            shouldDecodeKey = false;
            shouldDecodeValue = false;
            keyHasPlus = false;
            valueHasPlus = false;
        } else if (c === 61) {
            if (equalityIndex <= startingIndex) {
                equalityIndex = i;
            } else {
                if (qsRules && afterCloseBracket(input, i)) {
                    parseQuery.qsOnly = true;
                    return result;
                }
                // a second '=' belongs to the value and needs decoding
                shouldDecodeValue = true;
            }
        } else if (c === 43) {
            if (equalityIndex > startingIndex) {
                valueHasPlus = true;
            } else {
                keyHasPlus = true;
            }
        } else if (c === 37) {
            if (equalityIndex > startingIndex) {
                shouldDecodeValue = true;
            } else {
                shouldDecodeKey = true;
            }
        }
    }

    return result;
}

// whether the last limited call hit its separator limit, see the parameter's doc
parseQuery.overflow = false;
// whether the last call under qsRules met a shape only qs can read
parseQuery.qsOnly = false;

module.exports = parseQuery;
module.exports.QueryObject = QueryObject;
