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

const { acorn } = require("./lazy-require.js");
const { stringify, contentTypeSet, withUtf8Charset, contentTypeFor, headerIsWritable } = require("./utils.js");
const { loadUWS } = require("./uws.js");
const statuses = require("statuses");

/** @typedef {import("./application.js").Application} Application */
/** @typedef {import("./router.js")} Router */

/**
 * One piece of a compiled body: text, or the name of a query or path value uWS copies in. The
 * value is loose because a literal's is kept as it is.
 *
 * @typedef {{type: "text"|"query"|"params", value: any}} BodyPart
 */

/**
 * What readParamNames found: the two parameter names, and what a destructured req bound.
 * @typedef {object} ParamNames
 * @property {string} req
 * @property {string} res
 * @property {string|undefined} queryName
 * @property {string|undefined} paramsName
 * @property {Binding[]} queries
 * @property {Binding[]} params
 */

/**
 * One name a destructured req.query or req.params bound, with the key it stands for: the same
 * word in `{ id }`, two after a minifier has been through (`{ id: c }`).
 * @typedef {object} Binding
 * @property {string} local
 * @property {string} key
 */

/**
 * What a handler answers, read out of its source.
 *
 * @typedef {{
 *   statusCode: number,
 *   sendStatusUsed: boolean,
 *   headers: [string, string][],
 *   body: BodyPart[],
 *   sendUsed: boolean,
 *   bodyFromSend: boolean
 * }} Answer
 */

const allowedResMethods = new Set([
    "set",
    "header",
    "setHeader",
    "type",
    "contentType",
    "sendStatus",
    "status",
    "send",
    "json",
    "end",
    "append"
]);

const allowedIdentifiers = new Set(["query", "params", ...allowedResMethods]);

/** @param {string} type what res.type(x) sets the content type to */
const typeValueOf = (type) => (type.indexOf("/") === -1 ? contentTypeFor(type) : type);

// what one instruction of a declarative response can carry, since uWS writes its length as a u16
const MAX_INSTRUCTION_LENGTH = 65535;

// a compiled response cannot read the request, so a handler setting a validator stays ordinary
const VALIDATOR_HEADERS = new Set(["etag", "last-modified"]);

// the statuses the ordinary path answers with no body
const BODILESS_STATUSES = new Set([204, 205, 304]);

// a handler with one of these is not compiled
const REFUSED_KEYWORDS = new Set([
    "throw",
    "new",
    "await",
    "try",
    "catch",
    "finally",
    "if",
    "else",
    "switch",
    "case",
    "default",
    "for",
    "while",
    "do",
    "var",
    "let",
    "const"
]);

// only one of the three that write a body may appear
const bodyMethods = new Set(["send", "json", "end"]);
// nothing a handler does after one of these is observable
const terminalMethods = new Set(["send", "json", "end", "sendStatus"]);

// the node types filterNodes can walk; an unknown one is refused, the walk would skip it in
// silence (`res.append("x", "1"), res.send("k")` compiled to an empty 200)
const understoodNodeTypes = new Set([
    "ArrowFunctionExpression",
    "FunctionDeclaration",
    "FunctionExpression",
    "BlockStatement",
    "ExpressionStatement",
    "ReturnStatement",
    "CallExpression",
    "MemberExpression",
    "Identifier",
    "Literal",
    "TemplateLiteral",
    "TemplateElement",
    "ObjectExpression",
    "ArrayExpression",
    "Property",
    "BinaryExpression",
    "UnaryExpression",
    "ObjectPattern"
]);

/**
 * Every node type in the tree, by every key rather than the named edges filterNodes walks.
 *
 * @param {any} node
 * @param {Set<string>} types
 */
function collectNodeTypes(node, types) {
    if (!node || typeof node !== "object") {
        return;
    }
    if (Array.isArray(node)) {
        for (const child of node) collectNodeTypes(child, types);
        return;
    }
    if (typeof node.type === "string") {
        types.add(node.type);
    }
    for (const key in node) {
        if (key === "type" || key === "start" || key === "end") continue;
        collectNodeTypes(node[key], types);
    }
}

/**
 * The key a property writes, a plain name or a literal; null otherwise.
 *
 * @param {import("acorn").AnyNode} property
 * @returns {string|null}
 */
function literalKeyOf(property) {
    if (property.type !== "Property" || property.computed || property.kind !== "init") {
        return null;
    }
    if (property.key.type === "Identifier") {
        return property.key.name;
    }
    return property.key.type === "Literal" ? String(property.key.value) : null;
}

/**
 * The value of a literal expression; anything else throws into the compiler's catch.
 *
 * @param {import("acorn").AnyNode} node
 * @returns {unknown}
 */
function literalValue(node) {
    switch (node.type) {
        case "Literal":
            // JSON cannot carry these
            if (node.regex || typeof node.value === "bigint") {
                throw new Error("not serialisable");
            }
            return node.value;
        case "ArrayExpression":
            return node.elements.map((element) => {
                if (element === null || element.type === "SpreadElement") {
                    throw new Error("not a literal");
                }
                return literalValue(element);
            });
        case "ObjectExpression": {
            /** @type {Record<string, unknown>} */
            const out = {};
            for (const property of node.properties) {
                if (property.type !== "Property" || property.computed || property.kind !== "init") {
                    throw new Error("not a literal");
                }
                const written = property.key;
                const key =
                    written.type === "Identifier"
                        ? written.name
                        : written.type === "Literal"
                          ? String(written.value)
                          : null;
                if (key === null) {
                    throw new Error("not a literal");
                }
                out[key] = literalValue(property.value);
            }
            return out;
        }
        case "UnaryExpression":
            // -1 is a unary minus on a literal
            if (node.operator === "-" || node.operator === "+") {
                const value = literalValue(node.argument);
                if (typeof value !== "number") {
                    throw new Error("not a literal");
                }
                return node.operator === "-" ? -value : value;
            }
            throw new Error("not a literal");
        default:
            throw new Error("not a literal");
    }
}

/**
 * res.set on the list: the first entry of the name takes the value, appended ones go.
 *
 * @param {[string, string][]} headers
 * @param {string} header
 * @param {string} value
 */
function setIn(headers, header, value) {
    const name = String(header).toLowerCase();
    const index = headers.findIndex((entry) => String(entry[0]).toLowerCase() === name);
    if (index === -1) {
        headers.push([header, value]);
        return;
    }
    headers[index][1] = value;
    for (let i = headers.length - 1; i > index; i--) {
        if (String(headers[i][0]).toLowerCase() === name) {
            headers.splice(i, 1);
        }
    }
}

/**
 * @param {[string, string][]} headers
 * @param {string} name lowercase
 * @returns {[string, string]|undefined} the first entry of that name
 */
function entryOf(headers, name) {
    return headers.find((entry) => String(entry[0]).toLowerCase() === name);
}

/**
 * The headers one set, header, setHeader, type or contentType call writes; null when one is not a
 * literal. type() is set("content-type") after a lookup, set() also takes an object, setHeader is
 * node's and takes only strings.
 *
 * @param {string} method
 * @param {any[]} args
 * @returns {[string, string][]|null}
 */
function readPairs(method, args) {
    if (method === "type" || method === "contentType") {
        return args[0].type === "Literal" ? [["content-type", typeValueOf(String(args[0].value))]] : null;
    }
    if (args.length !== 1 || method === "setHeader") {
        // String(): uWS's writeHeader refuses a number
        return args[0].type === "Literal" && args[1]?.type === "Literal"
            ? [[args[0].value, String(args[1].value)]]
            : null;
    }
    if (args[0].type !== "ObjectExpression") {
        return null;
    }
    /** @type {[string, string][]} */
    const pairs = [];
    for (const property of args[0].properties) {
        const key = literalKeyOf(property);
        if (key === null || property.value.type !== "Literal") {
            return null;
        }
        pairs.push([key, String(property.value.value)]);
    }
    return pairs;
}

/**
 * Whether a compiled response can carry the header. A name or value setHeader refuses is an error
 * page, and with a transfer-encoding the ordinary path frames through write() where a compiled
 * response is one end() with a length, see Response#writeHeaders.
 *
 * @param {string} header
 * @param {string} value
 * @returns {boolean}
 */
function canCarry(header, value) {
    return String(header).toLowerCase() !== "transfer-encoding" && headerIsWritable(String(header), value);
}

/**
 * Runs one header-setting call on the list.
 *
 * @param {string} method
 * @param {any[]} args
 * @param {[string, string][]} headers written to
 * @returns {boolean} false when it is left to the ordinary path
 */
function applySet(method, args, headers) {
    const pairs = readPairs(method, args);
    if (pairs === null) {
        return false;
    }
    for (const [header, written] of pairs) {
        /** @type {string|false} */
        let value = written;
        // res.set resolves a content-type through the mime database, setHeader does not
        if (method !== "setHeader" && String(header).toLowerCase() === "content-type") {
            value = contentTypeSet(String(value));
        }
        // false is what res.set stores for a type it does not know, and the body method picks one
        if (value === false || !canCarry(header, value)) {
            return false;
        }
        setIn(headers, header, value);
    }
    return true;
}

/**
 * A literal res.status() takes: "200" and 1000 throw there, so the handler has to run.
 *
 * @param {any} [node]
 * @returns {boolean}
 */
function isStatusLiteral(node) {
    return node?.type === "Literal" && Number.isInteger(node.value) && node.value >= 100 && node.value <= 999;
}

/**
 * The status and the headers the calls set, in first-written order; null when one is not a
 * literal this can read.
 *
 * @param {any[]} callExprs the res calls in run order, each carrying `obj` from readResCalls
 * @param {[string, string][]} headers written to
 * @returns {{statusCode: number, sendStatusUsed: boolean}|null}
 */
function readStatusAndHeaders(callExprs, headers) {
    let statusCode = 200;
    // sendStatus sends the status message as body, send() nothing
    let sendStatusUsed = false;
    for (const call of callExprs) {
        if (call.obj.propertyName === "status") {
            if (!isStatusLiteral(call.arguments[0])) {
                return null;
            }
            statusCode = call.arguments[0].value;
        }
    }

    for (const call of callExprs) {
        const args = call.arguments;
        switch (call.obj.propertyName) {
            case "set":
            case "header":
            case "setHeader":
            case "type":
            case "contentType":
                if (!applySet(call.obj.propertyName, args, headers)) {
                    return null;
                }
                break;
            case "append":
                if (args[0].type !== "Literal" || args[1].type !== "Literal") {
                    return null;
                }
                if (!canCarry(args[0].value, String(args[1].value))) {
                    return null;
                }
                headers.push([args[0].value, String(args[1].value)]);
                break;
            case "sendStatus":
                if (!isStatusLiteral(args[0])) {
                    return null;
                }
                statusCode = args[0].value;
                sendStatusUsed = true;
                // sendStatus is type("txt") then send, over a type set before it (a fuzz divergence)
                if (entryOf(headers, "content-type")) {
                    setIn(headers, "content-type", "text/plain; charset=utf-8");
                }
        }
    }
    return { statusCode, sendStatusUsed };
}

/** @param {any} value @returns {BodyPart} */
const text = (value) => ({ type: "text", value });

/**
 * The body as JSON, as res.json writes it under the application's settings.
 *
 * @param {any} arg
 * @param {Application|Router} app
 * @returns {BodyPart[]|null} null with a replacer function, which runs per response
 */
function readJson(arg, app) {
    const replacer = app.get("json replacer");
    if (typeof replacer !== "undefined" && typeof replacer !== "string") {
        return null;
    }
    return [text(stringify(literalValue(arg), replacer, app.get("json spaces"), app.get("json escape")))];
}

/**
 * @param {any} arg
 * @param {boolean} isEnd whether it is given to end() rather than send()
 * @returns {BodyPart[]|null}
 */
function readLiteral(arg, isEnd) {
    const value = arg.value;
    // a bigint throws in Express and a regex is sent as JSON, left to the ordinary path
    if (typeof value === "number" || typeof value === "bigint" || "regex" in arg) {
        return null;
    }
    // node takes a string or null; true throws and false writes nothing
    if (isEnd && typeof value !== "string" && value !== null) {
        return null;
    }
    return [text(value === null ? "" : value)];
}

/**
 * One ${...} of a template: query.x, req.query.x, or the local a destructuring bound.
 *
 * @param {any} expr
 * @param {Binding[]} queries
 * @param {Binding[]} params
 * @returns {BodyPart|null}
 */
function readInterpolation(expr, queries, params) {
    if (expr.type === "Identifier") {
        // the key, not the local name: a minifier renames the local and uWS would be asked for a
        // parameter that does not exist
        const query = queries.find((binding) => binding.local === expr.name);
        if (query) {
            return { type: "query", value: query.key };
        }
        const param = params.find((binding) => binding.local === expr.name);
        return param ? { type: "params", value: param.key } : null;
    }
    if (expr.type !== "MemberExpression") {
        return null;
    }
    const source = expr.object.type === "MemberExpression" ? expr.object.property : expr.object;
    if (source.type !== "Identifier" || (source.name !== "params" && source.name !== "query")) {
        return null;
    }
    return { type: source.name, value: expr.property.name };
}

/**
 * @param {any} arg
 * @param {Binding[]} queries
 * @param {Binding[]} params
 * @returns {BodyPart[]|null}
 */
function readTemplate(arg, queries, params) {
    const parts = [];
    for (const expr of [...arg.quasis, ...arg.expressions].sort((a, b) => a.start - b.start)) {
        const part =
            expr.type === "TemplateElement" ? text(expr.value.cooked) : readInterpolation(expr, queries, params);
        if (part === null) {
            return null;
        }
        parts.push(part);
    }
    return parts;
}

/**
 * req.query.x or req.params.x as the whole body.
 *
 * @param {any} arg
 * @returns {BodyPart[]|null}
 */
function readRequestValue(arg) {
    const source = arg.object.property;
    if (source?.type !== "Identifier" || (source.name !== "query" && source.name !== "params")) {
        return null;
    }
    return [{ type: source.name, value: arg.property.name }];
}

/**
 * A chain of +, each of which has to be a concatenation: 1 + 2 + " items" is "3 items", not
 * "12 items".
 *
 * @param {any} arg
 * @returns {BodyPart[]|null}
 */
function readConcatenation(arg) {
    /** @type {any[]} the operands, left to right */
    const operands = [];
    let node = arg;
    while (node.type === "BinaryExpression") {
        if (node.operator !== "+") {
            return null;
        }
        operands.unshift(node.right);
        node = node.left;
    }
    operands.unshift(node);

    /** @type {BodyPart[]} */
    const parts = [];
    let isString = false;
    for (const operand of operands) {
        const source = operand.type === "MemberExpression" ? operand.object.property?.name : undefined;
        const fromRequest =
            (source === "query" || source === "params") && !operand.computed && operand.property.type === "Identifier";
        if (!fromRequest && operand.type !== "Literal") {
            return null;
        }
        // a request value is a string
        const string = fromRequest || typeof operand.value === "string";
        if (parts.length > 0 && !isString && !string) {
            return null;
        }
        isString ||= string;
        parts.push(fromRequest ? { type: source, value: operand.property.name } : text(operand.value));
    }
    return parts;
}

/**
 * What the argument of send() or end() writes, null for a shape this cannot read.
 *
 * @param {any} arg
 * @param {boolean} isEnd
 * @param {Application|Router} app
 * @param {Binding[]} queries
 * @param {Binding[]} params
 * @returns {BodyPart[]|null}
 */
function readArgument(arg, isEnd, app, queries, params) {
    switch (arg.type) {
        case "Literal":
            return readLiteral(arg, isEnd);
        case "TemplateLiteral":
            return readTemplate(arg, queries, params);
        case "MemberExpression":
            return readRequestValue(arg);
        case "BinaryExpression":
            return readConcatenation(arg);
        case "ObjectExpression":
            return isEnd ? null : readJson(arg, app);
        default:
            return null;
    }
}

/**
 * The content-type send() picks from its argument: a set type wins, as Express, and gets the
 * charset. send(null) chooses none.
 *
 * @param {any} arg
 * @param {[string, string][]} headers written to
 */
function typeForSend(arg, headers) {
    if (arg.type === "Literal" && arg.value === null) {
        return;
    }
    const existing = entryOf(headers, "content-type");
    if (existing) {
        // express 5.3 adds the charset in the string case of its switch only, see send()
        existing[1] = withUtf8Charset(String(existing[1]));
        return;
    }
    const isJson = arg.type === "ObjectExpression" || (arg.type === "Literal" && typeof arg.value === "boolean");
    headers.push(["content-type", isJson ? "application/json; charset=utf-8" : "text/html; charset=utf-8"]);
}

/**
 * res.json: it sets a type only when none was chosen, then send adds the charset.
 *
 * @param {any} arg
 * @param {[string, string][]} headers written to
 * @param {Application|Router} app
 * @returns {BodyPart[]|null} null with no argument, which is left to the ordinary path
 */
function readJsonCall(arg, headers, app) {
    if (!arg) {
        return null;
    }
    const existing = entryOf(headers, "content-type");
    if (existing) {
        existing[1] = withUtf8Charset(String(existing[1]));
    } else {
        headers.push(["content-type", "application/json; charset=utf-8"]);
    }
    return readJson(arg, app);
}

/**
 * The parts the one body call writes, and the content-type they imply, into `headers`; null when
 * there is more than one such call or it writes something this cannot read.
 *
 * @param {any[]} callExprs the res calls in run order
 * @param {[string, string][]} headers written to
 * @param {Application|Router} app for the json settings
 * @param {Binding[]} queries what a destructured req.query bound
 * @param {Binding[]} params what a destructured req.params bound
 * @returns {{body: BodyPart[], sendUsed: boolean, bodyFromSend: boolean}|null}
 */
function readBody(callExprs, headers, app, queries, params) {
    const calls = callExprs.filter((call) => bodyMethods.has(call.obj.propertyName));
    if (calls.length === 0) {
        return { body: [], sendUsed: false, bodyFromSend: false };
    }
    // res.end(data, encoding) and res.end(data, cb) cannot be stood for
    if (calls.length > 1 || calls[0].arguments.length > 1) {
        return null;
    }
    const method = calls[0].obj.propertyName;
    const arg = calls[0].arguments[0];
    /** @type {BodyPart[]|null} */
    let body = [];
    if (method === "json") {
        body = readJsonCall(arg, headers, app);
    } else if (arg) {
        if (method === "send") {
            typeForSend(arg, headers);
        }
        body = readArgument(arg, method === "end", app, queries, params);
    }
    // only send() gets an ETag, end() is node's
    return body && { body, sendUsed: true, bodyFromSend: method !== "end" };
}

/**
 * The handler's AST and parameter names, null for a shape this cannot read: a refused keyword,
 * an unknown node type, too few parameters, a return that is not the last statement.
 *
 * @param {Function} cb
 * @returns {{fn: import("acorn").FunctionDeclaration|import("acorn").ArrowFunctionExpression, args: string[]}|null}
 */
function readHandler(cb) {
    let code = cb.toString();
    // an anonymous function is not valid code on its own
    if (code.startsWith("function") || code.startsWith("async function")) {
        code = code.replace(/function *\(/, "function __cb(");
    }

    // widening the list is not worth it: over 1113 handlers in tests, demo and benchmark, 42.6%
    // call something that is not res, `const` would unlock 0.6%, a conditional 0.1%
    /** @type {any[]} loose because acorn's Token type leaves out value */
    const tokens = [...acorn().tokenizer(code, { ecmaVersion: "latest" })];

    if (tokens.some((token) => REFUSED_KEYWORDS.has(token.value))) {
        return null;
    }

    /** @type {any[]} loose, readParamNames checks the parameters by hand */
    const parsed = acorn().Parser.parse(code, { ecmaVersion: "latest" }).body;
    let fn = parsed[0];

    if (fn.type === "ExpressionStatement") {
        fn = fn.expression;
    }

    if (fn.type !== "FunctionDeclaration" && fn.type !== "ArrowFunctionExpression") {
        return null;
    }

    // before reading the tree, the walk only sees through these
    const nodeTypes = new Set();
    collectNodeTypes(fn, nodeTypes);
    for (const type of nodeTypes) {
        if (!understoodNodeTypes.has(type)) {
            return null;
        }
    }

    // undefined for a destructured one, which readParamNames reads by hand
    const args = fn.params.map((/** @type {any} */ param) => param.name);

    if (args.length < 2) {
        return null;
    }

    // `return res.send(...)` only as the last statement: a return in the middle would compile dead calls
    const returns = filterNodes(fn, (node) => node.type === "ReturnStatement");
    if (returns.length) {
        const statements = fn.body.type === "BlockStatement" ? fn.body.body : null;
        if (!statements || returns.length > 1 || returns[0] !== statements[statements.length - 1]) {
            return null;
        }
    }

    return { fn, args };
}

/**
 * The bindings of one destructuring pattern, `{ id, name: n }`. False for a shape this cannot
 * read: a computed key, a rest element, a default value or a nested pattern.
 *
 * @param {any} pattern an ObjectPattern node
 * @param {Binding[]} into
 * @returns {boolean}
 */
function readBindings(pattern, into) {
    for (const prop of pattern.properties) {
        if (
            prop.type !== "Property" ||
            prop.computed ||
            prop.key.type !== "Identifier" ||
            prop.value.type !== "Identifier"
        ) {
            return false;
        }
        into.push({ local: prop.value.name, key: prop.key.name });
    }
    return true;
}

/**
 * The names a destructured `req` binds for query and params; null for a pattern this cannot read.
 *
 * @param {any} fn the handler's AST
 * @param {string[]} args its parameter names
 * @returns {ParamNames|null}
 */
function readParamNames(fn, args) {
    const [req, res] = args;
    let queryName, paramsName;
    /** @type {Binding[]} */
    const queries = [];
    /** @type {Binding[]} */
    const params = [];

    if (fn.params[0].type === "ObjectPattern") {
        const query = fn.params[0].properties.find((/** @type {any} */ prop) => prop.key.name === "query");
        const param = fn.params[0].properties.find((/** @type {any} */ prop) => prop.key.name === "params");

        if (query?.value?.type === "Identifier") {
            queryName = query.value.name;
        } else if (query?.value?.type === "ObjectPattern") {
            if (!readBindings(query.value, queries)) {
                return null;
            }
        } else {
            return null;
        }

        if (param?.value?.type === "Identifier") {
            paramsName = param.value.name;
        } else if (param?.value?.type === "ObjectPattern") {
            if (!readBindings(param.value, params)) {
                return null;
            }
        } else {
            return null;
        }
    }
    return { req, res, queryName, paramsName, queries, params };
}

/**
 * Every call the handler makes in run order, cut after the one that writes the body; null when
 * it calls anything but `res`, or a method a compiled response cannot stand for.
 *
 * @param {import("acorn").FunctionDeclaration|import("acorn").ArrowFunctionExpression} fn
 * @param {string} res the name its second parameter was given
 * @returns {any[]|null} the call nodes, each carrying `obj` read off its callee
 */
function readResCalls(fn, res) {
    const callExprs = filterNodes(fn, (node) => node.type === "CallExpression");
    const resCalls = [];
    for (const expr of callExprs) {
        let calleeName, propertyName;

        if (expr.type === "MemberExpression") {
            propertyName = expr.property.name;
        } else if (expr.type === "CallExpression") {
            propertyName = expr.callee?.property?.name ?? expr.callee?.name;
        }

        switch (expr.callee.type) {
            case "Identifier":
                calleeName = expr.callee.name;
                break;
            case "MemberExpression":
                if (expr.callee.object.type === "Identifier") {
                    calleeName = expr.callee.object.name;
                } else if (expr.callee.object.type === "CallExpression") {
                    // a chain
                    let callee = expr.callee;
                    while (callee.object.callee) {
                        callee = callee.object.callee;
                    }
                    if (callee.object.type !== "Identifier") {
                        return null;
                    }
                    calleeName = callee.object.name;
                }
                break;
            default:
                return null;
        }
        if (calleeName !== res) {
            return null;
        }

        const obj = { calleeName, propertyName };
        expr.obj = obj;
        resCalls.push(obj);
    }

    for (const call of resCalls) {
        if (!allowedResMethods.has(call.propertyName)) {
            return null;
        }
    }

    // run order: in a chain the walk reaches the outer call first
    callExprs.sort((a, b) => a.end - b.end);

    // nothing after the body call has an effect; two body calls fall back
    const terminalIndex = callExprs.findIndex((call) => terminalMethods.has(call.obj.propertyName));
    if (terminalIndex !== -1) {
        for (let i = terminalIndex + 1; i < callExprs.length; i++) {
            if (terminalMethods.has(callExprs[i].obj.propertyName)) {
                return null;
            }
        }
        callExprs.length = terminalIndex + 1;
    }
    return callExprs;
}

/**
 * Whether every identifier in the handler is one a compiled response can stand for.
 *
 * @param {import("acorn").FunctionDeclaration|import("acorn").ArrowFunctionExpression} fn
 * @param {string[]} args its parameter names
 * @param {ParamNames} names from readParamNames
 * @returns {boolean}
 */
function identifiersAllowed(fn, args, names) {
    const { req, res, queryName, paramsName, queries, params } = names;
    const identifiers = filterNodes(fn, (node) => node.type === "Identifier")
        .slice(args.length)
        .map((id) => id.name);
    if (identifiers[identifiers.length - 1] === "__cb") {
        identifiers.pop();
    }
    return identifiers.every(
        (id, i) =>
            allowedIdentifiers.has(id) ||
            id === req ||
            id === res ||
            (identifiers[i - 2] === req && identifiers[i - 1] === "params") ||
            (identifiers[i - 2] === req && identifiers[i - 1] === "query") ||
            id === queryName ||
            id === paramsName ||
            queries.some((binding) => binding.local === id) ||
            params.some((binding) => binding.local === id)
    );
}
/**
 * The answer the handler always gives, null when it is not simple enough: no external calls, no
 * variables, only req.query and req.params in the body.
 *
 * @param {Function} cb the handler
 * @param {Application|Router} app for the settings
 * @returns {Answer|null}
 */
function readAnswer(cb, app) {
    const handler = readHandler(cb);
    if (handler === null) {
        return null;
    }
    const { fn, args } = handler;
    // a parser of the application's own may throw or count its calls, so reading the query is not free.
    // A destructured req always names it, readParamNames takes no other
    if (
        typeof app.get("query parser") === "function" &&
        (fn.params[0].type === "ObjectPattern" ||
            filterNodes(fn, (node) => node.type === "Identifier" && node.name === "query").length !== 0)
    ) {
        return null;
    }
    const names = readParamNames(fn, args);
    if (names === null) {
        return null;
    }
    const callExprs = readResCalls(fn, names.res);
    if (callExprs === null || !identifiersAllowed(fn, args, names)) {
        return null;
    }
    /** @type {[string, string][]} */
    const headers = [];
    const status = readStatusAndHeaders(callExprs, headers);
    const read = status && readBody(callExprs, headers, app, names.queries, names.params);
    return read && { ...status, headers, ...read };
}

/**
 * Whether uWS writing the answer by itself gives what the ordinary path would.
 *
 * @param {Answer} answer
 * @param {Application|Router} app for the settings
 * @returns {boolean}
 */
function canBeWritten(answer, app) {
    const { statusCode, sendStatusUsed, headers, body, sendUsed, bodyFromSend } = answer;
    // a part copied out of the request is written as uWS reads it, only where asked for
    if (!app.get("declarative request values") && body.some((part) => part.type !== "text")) {
        return false;
    }
    // a handler that never sends leaves the request waiting on Express
    if (!sendUsed && !sendStatusUsed) {
        return false;
    }
    // compiled, the body of a bodiless status went out and was read as the next answer
    if (BODILESS_STATUSES.has(statusCode) || statusCode < 200) {
        return false;
    }
    // a validator cannot answer a conditional GET without reading the request; `etag` false
    // stays compiled, and an empty body gets no ETag in Express either. If-None-Match: * needs
    // no validator, so it is a 200 here and a 304 in Express, kept for the speed, see differences.md
    const hasBody = body.length > 0 || sendStatusUsed;
    if (hasBody && (bodyFromSend || sendStatusUsed) && app.get("etag")) {
        return false;
    }
    return !headers.some(([header]) => {
        const name = header.toLowerCase();
        return name === "content-length" || VALIDATOR_HEADERS.has(name);
    });
}

/**
 * Writes the status line and the headers, in the order the ordinary path does.
 *
 * @param {any} decRes
 * @param {Answer} answer
 * @param {Application|Router} app for the settings
 * @returns {any}
 */
function writeHead(decRes, answer, app) {
    const { statusCode, sendStatusUsed, headers } = answer;
    if (statusCode !== 200) {
        decRes = decRes.writeStatus(`${statusCode} ${statuses.message[statusCode] ?? "unknown"}`);
    }
    // only sendStatus types its body; status(n).end() sends no Content-Type
    if (sendStatusUsed && !entryOf(headers, "content-type")) {
        decRes = decRes.writeHeader("content-type", "text/plain; charset=utf-8");
    }
    // the two the ordinary path seeds every response with, neither once the route wrote its
    // own Connection, as node does
    if (app.get("connection headers") !== false && !entryOf(headers, "connection")) {
        decRes = decRes.writeHeader("connection", "keep-alive");
        if (!entryOf(headers, "keep-alive")) {
            decRes = decRes.writeHeader("keep-alive", "timeout=10");
        }
    }
    for (const [header, value] of headers) {
        // lowercased as the ordinary path stores them, see issue #7
        decRes = decRes.writeHeader(header.toLowerCase(), value);
    }
    // no Content-Length, uWS writes the framing itself
    if (app.get("x-powered-by")) {
        decRes = decRes.writeHeader("x-powered-by", "Fulmine");
    }
    return decRes;
}

/**
 * Writes the body and ends. A literal one goes out as one end() with a Content-Length as Express;
 * a part from the request is a chunked write.
 *
 * @param {any} decRes
 * @param {BodyPart[]} body
 * @returns {any}
 */
function writeBody(decRes, body) {
    const literal = body.every((part) => part.type === "text") ? body.map((part) => String(part.value)).join("") : null;
    if (literal && literal.length <= MAX_INSTRUCTION_LENGTH) {
        return decRes.end(literal);
    }
    for (const { type, value } of body) {
        if (type === "params") {
            decRes = decRes.writeParameterValue(value);
        } else if (type === "query") {
            decRes = decRes.writeQueryValue(value);
        } else if (String(value).length) {
            decRes = decRes.write(String(value));
        }
    }
    return decRes.end();
}

/**
 * Compiles a handler into a uWS declarative response, which never enters node. Read it in three
 * steps: what the handler answers, whether uWS may answer it, the writing.
 *
 * @param {Function} cb the handler
 * @param {Application|Router} app for the settings
 * @returns {any} false when the handler stays an ordinary one
 */
module.exports = function compileDeclarative(cb, app) {
    try {
        const answer = readAnswer(cb, app);
        if (answer === null || !canBeWritten(answer, app)) {
            return false;
        }
        // sendStatus alone sends the status message
        if (answer.sendStatusUsed && !answer.body.length) {
            answer.body.push(text(statuses.message[answer.statusCode] || String(answer.statusCode)));
        }
        const decRes = writeHead(new (loadUWS().DeclarativeResponse)(), answer, app);
        return writeBody(decRes, answer.body);
    } catch {
        return false;
    }
};

/**
 * Every node matching the predicate along the named edges below, which is why compileDeclarative
 * first refuses a node type not on the understood list.
 *
 * @param {any} node
 * @param {(node: import("acorn").AnyNode) => boolean} fn
 * @returns {any[]}
 */
function filterNodes(node, fn) {
    const filtered = [];
    if (fn(node)) {
        filtered.push(node);
    }
    if (node.params) {
        for (const param of node.params) {
            filtered.push(...filterNodes(param, fn));
        }
    }

    if (node.body) {
        if (Array.isArray(node.body)) {
            for (const child of node.body) {
                filtered.push(...filterNodes(child, fn));
            }
        } else {
            filtered.push(...filterNodes(node.body, fn));
        }
    }

    if (node.declarations) {
        for (const declaration of node.declarations) {
            filtered.push(...filterNodes(declaration, fn));
        }
    }

    if (node.expression) {
        filtered.push(...filterNodes(node.expression, fn));
    }

    if (node.callee) {
        filtered.push(...filterNodes(node.callee, fn));
    }

    if (node.object) {
        filtered.push(...filterNodes(node.object, fn));
    }

    if (node.property) {
        filtered.push(...filterNodes(node.property, fn));
    }

    if (node.id) {
        filtered.push(...filterNodes(node.id, fn));
    }
    if (node.init) {
        filtered.push(...filterNodes(node.init, fn));
    }

    if (node.left) {
        filtered.push(...filterNodes(node.left, fn));
    }
    if (node.right) {
        filtered.push(...filterNodes(node.right, fn));
    }

    if (node.arguments) {
        for (const argument of node.arguments) {
            filtered.push(...filterNodes(argument, fn));
        }
    }

    // singular: what a return returns and a unary operator applies to
    if (node.argument) {
        filtered.push(...filterNodes(node.argument, fn));
    }

    return filtered;
}
