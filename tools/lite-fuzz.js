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

// app.uwsLite() and express.uwsUtils against Express. The docs say the handler of a lite route works as
// it is on an ordinary Express route, so one handler is drawn from the part of Express they list and
// runs three times: on the lite route, on the same route behind http.createServer(app), where Fulmine
// serves it as an Express one, and on real Express with the parser the route declares. A raw route
// that reads the body and answers with uwsUtils is compared with Express in the same way.
//
//   node tools/lite-fuzz.js [--rounds 1000] [--seed 12345 --rounds 1] [--keep-going] [--trace]

"use strict";

const http = require("http");
const path = require("path");
const querystring = require("querystring");
const { Readable } = require("stream");

const { GAPS, pass, ask, difference, settled, runPrograms } = require("./fuzz-kit.js");
const busboy = require("busboy");
const realExpress = require("express");
const npmCompression = require("compression");
const cors = require("cors");
const helmet = require("helmet");
const fulmine = require(path.join(__dirname, "..", "src", "index.js"));

// a handler that throws is logged, unless this says test
process.env.NODE_ENV = "test";

const LONG = "long ".repeat(700);
// what send(), json() and end() are given, by name so a plan stays plain data
const VALUES = {
    nothing: undefined,
    null: null,
    empty: "",
    text: "abc",
    unicode: "caff\u00e8 \u20ac",
    long: LONG,
    number: 5,
    true: true,
    false: false,
    object: { a: 1, b: ["\u00e8"] },
    array: [1, "2"],
    list: Array.from({ length: 300 }, (_, i) => ({ i, name: "name " + i })),
    date: new Date(0),
    buffer: Buffer.from("bytes"),
    emptyBuffer: Buffer.alloc(0),
    bytes: new Uint8Array([97, 98, 0, 255])
};
const TYPES = [
    "json",
    "html",
    "txt",
    ".png",
    "nonsense",
    "text/plain",
    "application/json",
    "image/svg+xml",
    "text/css; charset=latin1",
    "application/x-own"
];
const NAMES = ["X-One", "x-two", "Cache-Control", "Location"];
const HEADER_VALUES = ["1", "a, b", "", 7, true, ["a", "b"], ["one"], "bad\nvalue"];
// valid, bodiless, and what status() has to refuse
const STATUSES = [200, 201, 202, 204, 205, 304, 400, 404, 500, 599, 99, 1000, "200", 200.5];

const PATHS = ["", "/:a", "/:a/:b", "/:a/x"];
const SEGMENTS = ["v", "V", "a%20b", "a.b", "caff%C3%A8", "a%2Fb", "a+b", "constructor", "a:b"];
const BAD_SEGMENTS = [...SEGMENTS, "%E0%A4%A", "%"];
const QUERIES = [
    "",
    "",
    "?",
    "?q=1",
    "?a=1&a=2",
    "?a%20b=c+d",
    "?a[b]=1",
    "?%ZZ=1",
    "?=1",
    "?a",
    "?__proto__=1",
    "?q=caff%C3%A8"
];
const REQUEST_HEADERS = [
    "X-Probe: one",
    "X-Probe: two",
    "X-Empty:",
    "Cookie: a=1",
    "Cookie: b=2",
    "Referer: http://x/",
    "Accept: text/html"
];
const READ_HEADERS = ["x-probe", "X-Probe", "x-empty", "cookie", "referer", "Referrer", "host", "missing"];

const BODIES = {
    text: ["", "abc", "caff\u00e8", "\ufeffabc", LONG],
    json: [
        "",
        "{}",
        '{"a":1}',
        ' [1,"\u00e8"]',
        "null",
        "5",
        '"text"',
        "{bad",
        '{"a":1} x',
        '{"__proto__":{"x":1}}',
        '\ufeff{"a":1}',
        JSON.stringify({ a: LONG })
    ],
    form: [
        "",
        "a=1&b=2",
        "a=1&a=2",
        "a%20b=c+d",
        "a",
        "=1",
        "%ZZ=1",
        "a=%",
        "a[]=1",
        "__proto__=1",
        "q=caff%C3%A8",
        "a=" + LONG
    ],
    multipart: ["fields", "file", "repeated", "empty", "unfinished", "otherType"],
    buffer: ["", "abc", "\u0000\u00ff", LONG],
    lent: ["", "abc", LONG],
    stream: ["", "abc", LONG + LONG]
};

const part = (disposition, data, type) =>
    `--b\r\nContent-Disposition: form-data; ${disposition}\r\n${type ? `Content-Type: ${type}\r\n` : ""}\r\n${data}\r\n`;
const MULTIPART = {
    fields: part('name="a"', "1") + part('name="b"', "caff\u00e8") + "--b--\r\n",
    file: part('name="a"', "1") + part('name="f"; filename="dir/a.txt"', "file\r\n--data", "text/plain") + "--b--\r\n",
    repeated: part('name="a"', "1") + part('name="a"', "2") + part('name="a"', "") + "--b--\r\n",
    empty: "--b--\r\n",
    unfinished: part('name="a"', "1") + part('name="f"; filename="a.txt"', "cut"),
    otherType: "abc"
};

// middlewares of the route, drawn by name
const USE = {
    marks: () => (req, res, next) => {
        req.mark = (req.mark ?? "") + "m";
        res.set("X-Mark", req.mark);
        next();
    },
    later: () => async (req, res, next) => {
        await new Promise((resolve) => setImmediate(resolve));
        req.late = req.get("x-probe") ?? null;
        next();
    },
    fails: () => (req, res, next) => next(Object.assign(new Error("failed"), { status: 418 })),
    throws: () => () => {
        throw new Error("thrown");
    },
    rejects: () => async () => {
        throw Object.assign(new Error("rejected"), { statusCode: 409 });
    },
    handles: () => (err, req, res, next) =>
        err.status === 418 ? res.status(500).json({ handled: err.message }) : next(err),
    answers: () => (req, res, next) => (req.query.q === "1" ? res.status(403).send("no") : next()),
    helmet: () => helmet(),
    cors: () => cors()
};

/** A route, its handler and one request, plain data so it can be shrunk. */
function drawPlan(rng) {
    const pick = (list) => list[Math.floor(rng() * list.length)];
    const chance = (p) => rng() < p;
    const some = (list, most) => Array.from({ length: Math.floor(rng() * (most + 1)) }, () => pick(list));

    const kind = chance(0.25) ? "utils" : "lite";
    const method = pick(["get", "get", "post", "post", "post", "put", "delete", "all"]);
    // a GET with a body is not something the parsers are asked for
    const body =
        method === "get"
            ? null
            : pick(kind === "utils" ? ["text", "json", "form", "buffer"] : [null, ...Object.keys(BODIES)]);
    const shape = pick(PATHS);
    const sent = method === "all" ? pick(["GET", "POST", "PATCH"]) : method.toUpperCase();
    const text = body === null || sent === "GET" ? null : pick(BODIES[body]);
    const utils = kind === "utils";
    const compress = chance(0.2) ? pick([0, 100]) : null;
    // Express answers a bad parameter before the compression of the route, and a raw route does not
    // decode them
    const segments = utils || compress !== null ? SEGMENTS : BAD_SEGMENTS;
    const slash = !utils && chance(0.05) ? "/" : "";
    const plan = {
        kind,
        method,
        path: shape,
        body,
        limit: body !== null && body !== "stream" && chance(0.3) ? pick([10, "1kb", 0, 100000]) : null,
        compress,
        use: !utils && body !== "lent" && chance(0.3) ? some(Object.keys(USE), 3) : [],
        gap: body === "lent" ? "sync" : pick(GAPS),
        // what the route keeps of the request: all of it, the names the handler reads, or nothing
        keeps: pick(["all", "all", "names", "nothing"]),
        listeners: chance(0.6),
        steps: /** @type {any[][]} */ ([]),
        last: /** @type {any[]} */ ([]),
        // a header set when the answer is out
        late: chance(0.2),
        request: {
            method: !utils && chance(0.07) ? pick(["HEAD", "OPTIONS"]) : sent,
            url: shape.replace(/:[ab]/g, () => pick(chance(0.6) ? ["v"] : segments)) + slash + pick(QUERIES),
            headers: some(REQUEST_HEADERS, 3),
            // some bodies come with no content-type
            type: chance(0.8),
            text,
            chunked: chance(0.3),
            cut: chance(0.3)
        }
    };
    if (plan.request.method === "HEAD" || plan.request.method === "OPTIONS") plan.request.text = null;
    if (plan.keeps === "nothing" && (body !== null || plan.gap !== "sync")) plan.keeps = "names";
    if (plan.keeps !== "all") {
        // µWS reads the first of a repeated header, and an empty one as a missing one
        const names = new Set(["x-empty"]);
        plan.request.headers = plan.request.headers.filter((line) => {
            const name = line.slice(0, line.indexOf(":")).toLowerCase();
            return !names.has(name) && names.add(name);
        });
    }

    if (utils) {
        const status = pick([200, 201, 204, 304, 404]);
        plan.steps = some(NAMES, 2).map((name) => ["set", name.toLowerCase(), pick(["1", "a, b"])]);
        // written as it is, where Express adds the charset
        if (status < 204 && chance(0.3))
            plan.steps.push([
                "set",
                "content-type",
                pick(["text/css; charset=utf-8", "application/json; charset=utf-8"])
            ]);
        plan.last = ["send", status, pick(Object.keys(VALUES))];
        // the compression module compresses nothing too, to 20 bytes
        if (VALUES[plan.last[2]] === undefined || VALUES[plan.last[2]] === null) plan.compress = null;
        return plan;
    }
    const draw = {
        status: () => ["status", pick(STATUSES)],
        statusCode: () => ["statusCode", pick([201, 204, 304, 404])],
        set: () => [pick(["set", "header", "setHeader"]), pick(NAMES), pick(HEADER_VALUES)],
        setObject: () => ["setObject", pick(NAMES), pick(["1", ["a", "b"]])],
        type: () => ["type", pick(TYPES)],
        contentType: () => [
            pick(["set", "header", "setHeader"]),
            pick(["Content-Type", "content-type"]),
            pick(TYPES.slice(5))
        ],
        remove: () => ["removeHeader", pick([...NAMES, "Content-Type"])],
        get: () => [pick(["get", "getHeader", "hasHeader"]), pick([...NAMES, "Content-Type"])]
    };
    plan.steps = some(Object.keys(draw), 4).map((name) => draw[name]());
    const value = () => pick(Object.keys(VALUES));
    plan.last = pick([
        () => ["send", value()],
        () => ["send", value()],
        () => ["json", value()],
        () => ["end", value()],
        () => ["sendStatus", pick(STATUSES)],
        () => ["write", pick(["text", "unicode", "long", "buffer"]), pick(["nothing", "text", "buffer"])],
        () => ["pipe", pick(["text", "long", "buffer", "empty"])],
        () => ["throw", pick([undefined, 404, 503, 200, "x"])],
        () => ["sendTwice", value()]
    ])();
    // the compression module describes the body of a 204 that end() or write() give one, and breaks a 205
    if ([...plan.steps, plan.last].some(([, code]) => [204, 205, 304].includes(code))) plan.compress = null;
    return plan;
}

/** What a value read off the request looks like in the log. */
function shown(value) {
    if (Buffer.isBuffer(value)) return `Buffer ${value.length} ${value.toString("latin1", 0, 30)}`;
    if (typeof value === "string" && value.length > 60) return `${value.length} of ${value.slice(0, 20)}`;
    return JSON.stringify(value, (key, inner) =>
        typeof inner === "string" && inner.length > 60 ? inner.length : inner
    );
}

/**
 * The handler of the plan, the same on every arm.
 *
 * @param {any} plan
 * @param {string[]} log
 * @returns {(req: any, res: any) => Promise<void>|void}
 */
function handlerFor(plan, log) {
    const read = (req) => {
        const files = req.files?.map((file) => [
            file.fieldname,
            file.originalname,
            file.mimetype,
            file.encoding,
            file.size,
            String(file.buffer)
        ]);
        log.push(
            `query ${shown(req.query)}`,
            `params ${shown(req.params)}`,
            `method ${req.method}`,
            `url ${req.url}`,
            `path ${req.path}`
        );
        log.push(...READ_HEADERS.map((name) => `${name} ${shown(req.get(name))}`));
        if (plan.body !== "stream") log.push(`body ${shown(req.body)}`, `files ${shown(files)}`);
        log.push(`mark ${req.mark}, late ${req.late}`);
    };
    const answer = (req, res) => {
        log.lite = res.constructor.name === "LiteResponse";
        for (const [step, name, value] of plan.steps) {
            if (step === "statusCode") res.statusCode = name;
            else if (step === "setObject") res.set({ [name]: value });
            else if (step === "status" || step === "type" || step === "removeHeader") res[step](name);
            else if (step === "get" || step === "getHeader" || step === "hasHeader") {
                log.push(`${step} ${name} ${shown(res[step](name))}`);
            } else res[step](name, value);
        }
        const [last, name, more] = plan.last;
        const value = VALUES[name];
        if (last === "throw") throw Object.assign(new Error("thrown"), name === undefined ? {} : { status: name });
        else if (last === "sendStatus") res.sendStatus(name);
        else if (last === "write") {
            res.write(value);
            res.end(VALUES[more]);
        } else if (last === "pipe") Readable.from(value === "" ? [] : [Buffer.from(value)]).pipe(res);
        else if (last === "sendTwice") {
            res.send(value);
            try {
                res.send("again");
                log.push("sent twice");
            } catch {
                log.push("the second is refused");
            }
        } else res[last](value);
        log.push(`headersSent ${res.headersSent}`);
        if (plan.late) {
            try {
                res.set("X-Late", "1");
                log.push("late: set");
            } catch (err) {
                log.push(`late: ${err.code}`);
            }
        }
    };
    return (req, res) => {
        if (plan.listeners) {
            res.on("finish", () => log.push("finish"));
            res.on("close", () => log.push("close"));
        }
        const wait = pass(plan.gap);
        if (wait === null && plan.body !== "stream") {
            read(req);
            return answer(req, res);
        }
        return (async () => {
            await wait;
            read(req);
            if (plan.body === "stream") {
                let size = 0;
                for await (const chunk of req.body) size += chunk.length;
                log.push(`streamed ${size}`);
            }
            answer(req, res);
        })();
    };
}

/** multer's reading of a multipart body, with the file names as UTF-8, over a limit on the whole. */
function multipartWith(limit) {
    return (req, res, next) => {
        if (!/^multipart\/form-data/i.test(req.headers["content-type"] ?? "")) return next();
        realExpress.raw({ type: () => true, limit })(req, res, (err) => {
            if (err) return next(err);
            const fields = Object.create(null);
            const files = [];
            const malformed = () => next(Object.assign(new Error("malformed"), { status: 400 }));
            const reader = busboy({ headers: req.headers, defParamCharset: "utf8" });
            reader.on(
                "field",
                (name, value) => (fields[name] = name in fields ? [].concat(fields[name], value) : value)
            );
            reader.on("file", (fieldname, stream, { filename, encoding, mimeType }) => {
                const chunks = [];
                stream.on("data", (chunk) => chunks.push(chunk));
                stream.on("error", () => {});
                stream.on("end", () => {
                    const buffer = Buffer.concat(chunks);
                    files.push({
                        fieldname,
                        originalname: filename,
                        encoding,
                        mimetype: mimeType,
                        size: buffer.length,
                        buffer
                    });
                });
            });
            reader.on("error", malformed);
            reader.on("close", () => {
                req.body = fields;
                req.files = files;
                next();
            });
            reader.end(Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));
        });
    };
}

/** The parser of real Express for what the route declares. */
function parserFor(plan) {
    // readJson() takes any value, express.json() is asked the same
    const options = { type: () => true, limit: plan.limit ?? undefined, strict: plan.kind === "lite" };
    switch (plan.body) {
        case "text":
            return realExpress.text(options);
        case "json":
            return realExpress.json(options);
        case "form":
            return realExpress.urlencoded({ ...options, extended: false });
        case "multipart":
            return multipartWith(options.limit);
        case "stream":
            return (req, res, next) => {
                req.body = req;
                next();
            };
        default:
            return realExpress.raw(options);
    }
}

/** What a lite route answers to an error, written for Express: the status and its message, alone. */
function answerError(err, req, res, next) {
    if (res.headersSent) return next(err);
    for (const name of res.getHeaderNames()) if (!/^(connection|keep-alive)$/i.test(name)) res.removeHeader(name);
    const status = err.status ?? err.statusCode;
    res.sendStatus(Number.isInteger(status) && status >= 400 && status < 600 ? status : 500);
}

/** Registers the plan on an application, the way that arm has it. */
function register(plan, app, factory, log) {
    app.set("etag", false);
    app.set("env", "test");
    app.get("/after", (req, res) => res.type("txt").send("after"));
    const route = "/r" + plan.path;
    const threshold = plan.compress ?? undefined;

    if (plan.kind === "utils") {
        const headers = Object.fromEntries(plan.steps.map(([, name, value]) => [name, value]));
        const [, status, name] = plan.last;
        const value = VALUES[name];
        if (factory === realExpress) {
            const before = plan.body === null ? [] : [parserFor(plan)];
            if (plan.compress !== null) before.unshift(npmCompression({ threshold }));
            app[plan.method](route, ...before, (req, res) => {
                log.push(`query ${shown(req.query)}`);
                // no value for an empty JSON body, and nothing sent is an empty body to a raw route
                const none = { json: undefined, text: "", form: {}, buffer: Buffer.alloc(0) }[plan.body];
                const { text } = plan.request;
                // readForm() has the rules of the query string
                const read = text && plan.body === "form" ? querystring.parse(text) : req.body;
                if (plan.body !== null) log.push(`body ${shown(text ? read : none)}`);
                res.status(status);
                // what the docs say send() implies, a string is text here
                if (typeof value === "string") res.type("txt");
                res.set(headers);
                res.send(value);
            });
        } else {
            const { query, readText, readJson, readForm, readBuffer, send, compressor } = fulmine.uwsUtils;
            const reader = { text: readText, json: readJson, form: readForm, buffer: readBuffer }[plan.body];
            const compress = plan.compress === null ? null : compressor({ threshold });
            app.uws(plan.method, route, (res, req) => {
                const queried = query(req);
                const encoding = compress?.negotiate(req);
                const answer = () => {
                    log.push(`query ${shown(queried)}`);
                    if (compress) compress.send(res, status, headers, value, encoding);
                    else send(res, status, headers, value);
                };
                if (plan.body === null) return answer();
                reader(
                    res,
                    (body) => {
                        log.push(`body ${shown(body)}`);
                        answer();
                    },
                    plan.limit === null ? undefined : { limit: plan.limit }
                );
            });
        }
    } else {
        const handler = handlerFor(plan, log);
        const use = plan.use.map((name) => USE[name]());
        if (factory === realExpress) {
            const before = plan.compress === null ? [] : [npmCompression({ threshold })];
            if (plan.body !== null) before.push(parserFor(plan));
            app[plan.method](route, ...before, ...use, handler);
        } else {
            const options = { use, url: plan.keeps !== "nothing" };
            if (plan.keeps !== "nothing") options.headers = plan.keeps === "all" ? true : READ_HEADERS;
            if (plan.body !== null) options.body = plan.body;
            if (plan.limit !== null) options.limit = plan.limit;
            if (plan.compress !== null) options.compress = { threshold };
            app.uwsLite(plan.method, route, options, handler);
        }
    }
    app.use((req, res) => res.status(404).type("txt").send("no route"));
    app.use(answerError);
}

/** A number or a boolean set with setHeader() is read back as text where the Express route answers. */
const asText = (/** @type {string} */ line) => line.replace(/^((?:get|getHeader) \S+) (\d+|true)$/, '$1 "$2"');

/**
 * One program on one arm.
 *
 * @param {any} plan
 * @param {"express"|"uws"|"node"} arm
 */
async function runOn(plan, arm) {
    const factory = arm === "express" ? realExpress : fulmine;
    /** @type {string[] & {lite?: boolean}} */
    const log = [];
    const app = factory();
    register(plan, app, factory, log);
    let stop;
    let port;
    if (arm === "uws") {
        await new Promise((resolve) => app.listen(0, resolve));
        port = app.address().port;
        stop = () => app.close();
    } else {
        const server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, () => resolve(undefined)));
        port = /** @type {import("net").AddressInfo} */ (server.address()).port;
        stop = () => server.close();
    }
    const { request } = plan;
    let headers = request.headers.map((line) => line + "\r\n").join("");
    if (plan.compress !== null) headers += "Accept-Encoding: gzip\r\n";
    let data = request.text;
    if (data !== null) {
        const types = {
            text: "text/plain",
            json: "application/json",
            form: "application/x-www-form-urlencoded",
            multipart: "multipart/form-data; boundary=b"
        };
        const type = data === "otherType" ? "text/plain" : (types[plan.body] ?? "application/octet-stream");
        if (request.type || plan.body === "multipart") headers += `Content-Type: ${type}\r\n`;
        if (plan.body === "multipart") data = MULTIPART[data];
        // on the wire a character is a byte
        data = Buffer.from(data).toString("latin1");
    }
    const answered = await ask(port, {
        method: request.method,
        url: "/r" + request.url,
        headers,
        body: data === null ? null : { data, chunked: request.chunked, cut: request.cut }
    });
    await settled([log], plan.kind === "lite" && plan.listeners);
    stop();
    const joined = (/** @type {string[]} */ lines) => lines.sort().join("\n    ");
    return { ...answered, log: joined(log.slice()), text: joined(log.map(asText)), lite: log.lite };
}

/** @returns {Promise<{what: string, express: string, fulmine: string}|null>} */
async function compare(plan) {
    // a raw route has no Express twin for createServer
    const names = plan.kind === "utils" ? ["express", "uws"] : ["express", "uws", "node"];
    const [expected, ...ours] = await Promise.all(names.map((name) => runOn(plan, /** @type {any} */ (name))));
    for (const [i, got] of ours.entries()) {
        const status = expected.answer?.status;
        // refused by the reader, which knows nothing of the compression
        const refused = status === 413 || (status === 400 && plan.kind === "utils");
        if (refused && got.answer) got.answer.shown = expected.answer.shown;
        if (status === 413) {
            // over the limit the connection is closed on what the client still sends, and that can take
            // the answer with it
            got.then = expected.then;
            if (plan.request.cut && got.answer === null) continue;
        }
        const found =
            got.lite !== false
                ? difference(expected, got)
                : difference({ ...expected, log: expected.text }, { ...got, log: got.text });
        if (found !== null) return { ...found, what: `${found.what} ${i === 0 ? "over uWS" : "through node:http"}` };
    }
    return null;
}

/** Fewer steps and simpler parts, for as long as the arms still disagree. */
async function shrink(plan, attempt) {
    for (const list of ["steps", "use"]) {
        for (let i = plan[list].length - 1; i >= 0; i--) await attempt((p) => p[list].splice(i, 1));
    }
    for (let i = plan.request.headers.length - 1; i >= 0; i--) await attempt((p) => p.request.headers.splice(i, 1));
    await attempt((p) => (p.compress = null));
    await attempt((p) => (p.late = false));
    await attempt((p) => (p.limit = null));
    await attempt((p) => (p.gap = "sync"));
    await attempt((p) => (p.request.chunked = false));
    await attempt((p) => (p.request.cut = false));
    await attempt((p) => (p.request.url = p.request.url.replace(/\?.*/, "")));
    await attempt((p) =>
        Object.assign(p, { path: "", request: { ...p.request, url: p.request.url.replace(/^[^?]*/, "") } })
    );
    await attempt((p) =>
        Object.assign(p, { method: "get", body: null, request: { ...p.request, method: "GET", text: null } })
    );
    if (plan.kind === "lite") await attempt((p) => (p.last = ["send", "text"]));
}

/** The plan in the words of an application. */
function planToSource(plan) {
    const value = (name) =>
        VALUES[name] === LONG
            ? "LONG"
            : name === "list"
              ? "LIST"
              : Buffer.isBuffer(VALUES[name])
                ? `Buffer.from(${JSON.stringify(String(VALUES[name]))})`
                : JSON.stringify(VALUES[name]);
    const options = [];
    if (plan.body) options.push(`body: "${plan.body}"`);
    if (plan.limit !== null) options.push(`limit: ${JSON.stringify(plan.limit)}`);
    if (plan.compress !== null) options.push(`compress: { threshold: ${plan.compress} }`);
    if (plan.keeps !== "nothing")
        options.push(`url: true, headers: ${plan.keeps === "all" ? "true" : "[what is read]"}`);
    if (plan.use.length) options.push(`use: [${plan.use.join(", ")}]`);
    const lines = plan.steps.map(([step, ...args]) =>
        step === "statusCode"
            ? `res.statusCode = ${args[0]};`
            : `res.${step === "setObject" ? "set" : step}(${step === "setObject" ? JSON.stringify({ [args[0]]: args[1] }) : args.map((arg) => JSON.stringify(arg)).join(", ")});`
    );
    const [last, name, more] = plan.last;
    if (plan.kind === "utils") lines.push(`uwsUtils.send(res, ${name}, headers, ${value(more)});`);
    else if (last === "throw")
        lines.push(`throw Object.assign(new Error("thrown"), { status: ${JSON.stringify(name)} });`);
    else if (last === "sendStatus") lines.push(`res.sendStatus(${JSON.stringify(name)});`);
    else if (last === "write") lines.push(`res.write(${value(name)});`, `res.end(${value(more)});`);
    else if (last === "pipe") lines.push(`Readable.from([${value(name)}]).pipe(res);`);
    else if (last === "sendTwice") lines.push(`res.send(${value(name)});`, 'res.send("again");');
    else lines.push(`res.${last}(${value(name)});`);
    if (plan.late) lines.push('res.set("X-Late", "1");');
    const { request } = plan;
    const body =
        request.text === null
            ? ""
            : `, body ${JSON.stringify(request.text.slice(0, 60))}${request.chunked ? " chunked" : ""}${request.cut ? " in two packets" : ""}${request.type ? "" : " with no content-type"}`;
    return (
        `// ${request.method} /r${request.url}${request.headers.length ? `, ${request.headers.join(", ")}` : ""}${body}\n` +
        `app.${plan.kind === "utils" ? "uws" : "uwsLite"}.${plan.method}("/r${plan.path}", { ${options.join(", ")} }, (req, res) => {\n    ` +
        (plan.gap === "sync" ? "" : `await ${plan.gap};\n    `) +
        lines.join("\n    ") +
        "\n});"
    );
}

runPrograms({ draw: drawPlan, compare, shrink, source: planToSource });
