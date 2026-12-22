// The app handed to node:http2, cleartext and TLS with HTTP/1.1 allowed beside it. Express itself
// crashes there, so this is not a comparison: the shim has to answer as it does over node:http.

const test = require("node:test");
const assert = require("node:assert");
const http2 = require("node:http2");
const https = require("node:https");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const express = require("../../src/index.js");

const tls = {
    key: fs.readFileSync(path.join(__dirname, "..", "parts", "localhost.key")),
    cert: fs.readFileSync(path.join(__dirname, "..", "parts", "localhost.crt"))
};

/** An app with the routes every test below asks for. */
function makeApp() {
    const app = express();
    app.get("/sum", (req, res) => res.send(String(Number(req.query.a) + Number(req.query.b))));
    app.get("/who", (req, res) =>
        res.json({
            host: req.get("host"),
            hostname: req.hostname,
            protocol: req.protocol,
            secure: req.secure,
            version: req.httpVersion,
            major: req.httpVersionMajor,
            pseudo: Object.keys(req.headers).filter((name) => name.startsWith(":"))
        })
    );
    app.post("/echo", express.raw({ type: () => true }), (req, res) => res.send(req.body));
    app.get("/stream", (req, res) => {
        res.type("text");
        res.write("one,");
        res.write("two,");
        res.end("three");
    });
    app.get("/closing", (req, res) => {
        res.set("Connection", "close");
        res.status(201).send("created");
    });
    app.get("/empty", (req, res) => res.status(204).end());
    app.use("/static", express.static(path.join(__dirname, "..", "parts"), { preCompressed: true }));
    return app;
}

/**
 * Listens with the given server and answers its port and a closer.
 * @param {import("node:net").Server} server
 * @returns {Promise<{port: number, close: () => Promise<void>}>}
 */
function listen(server) {
    return new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => {
            const { port } = /** @type {any} */ (server.address());
            resolve({ port, close: () => new Promise((done) => server.close(() => done())) });
        });
    });
}

/**
 * One request down an HTTP/2 session.
 * @param {import("node:http2").ClientHttp2Session} session
 * @param {Record<string, string>} headers
 * @param {string|Buffer} [body]
 * @returns {Promise<{headers: import("node:http2").IncomingHttpHeaders, body: Buffer}>}
 */
function request(session, headers, body) {
    return new Promise((resolve, reject) => {
        const stream = session.request(headers);
        /** @type {Buffer[]} */
        const chunks = [];
        /** @type {import("node:http2").IncomingHttpHeaders} */
        let head = {};
        stream.on("response", (h) => (head = h));
        stream.on("data", (chunk) => chunks.push(chunk));
        stream.on("end", () => resolve({ headers: head, body: Buffer.concat(chunks) }));
        stream.on("error", reject);
        stream.end(body);
    });
}

test("h2c: query, length, :authority as Host and no pseudo headers on req.headers", async () => {
    const { port, close } = await listen(http2.createServer(makeApp()));
    const session = http2.connect(`http://127.0.0.1:${port}`);
    try {
        const sum = await request(session, { ":path": "/sum?a=1&b=2" });
        assert.strictEqual(sum.headers[":status"], 200);
        assert.strictEqual(sum.body.toString(), "3");
        assert.strictEqual(sum.headers["content-length"], "1");
        assert.strictEqual(sum.headers["content-type"], "text/html; charset=utf-8");

        const who = JSON.parse((await request(session, { ":path": "/who" })).body.toString());
        assert.deepStrictEqual(who, {
            host: `127.0.0.1:${port}`,
            hostname: "127.0.0.1",
            protocol: "http",
            secure: false,
            version: "2.0",
            major: 2,
            pseudo: []
        });

        const missing = await request(session, { ":path": "/nowhere" });
        assert.strictEqual(missing.headers[":status"], 404);
    } finally {
        session.close();
        await close();
    }
});

test("h2c: a body in, a body written in pieces out, and the headers HTTP/2 refuses left out", async () => {
    const { port, close } = await listen(http2.createServer(makeApp()));
    const session = http2.connect(`http://127.0.0.1:${port}`);
    try {
        const payload = Buffer.from("x".repeat(100000));
        const echo = await request(
            session,
            { ":path": "/echo", ":method": "POST", "content-length": String(payload.length) },
            payload
        );
        assert.ok(echo.body.equals(payload));

        const stream = await request(session, { ":path": "/stream" });
        assert.strictEqual(stream.body.toString(), "one,two,three");

        // Connection set by the app, and the keep-alive pair: either one makes node:http2 throw
        const closing = await request(session, { ":path": "/closing" });
        assert.strictEqual(closing.headers[":status"], 201);
        assert.strictEqual(closing.headers.connection, undefined);
        assert.strictEqual(closing.body.toString(), "created");

        const empty = await request(session, { ":path": "/empty" });
        assert.strictEqual(empty.headers[":status"], 204);
        assert.strictEqual(empty.headers["content-length"], undefined);
    } finally {
        session.close();
        await close();
    }
});

test("TLS with ALPN: h2 and HTTP/1.1 on one port, both https, the static twin negotiated", async (t) => {
    const warnings = /** @type {string[]} */ ([]);
    const onWarning = (/** @type {Error} */ warning) => warnings.push(warning.message);
    process.on("warning", onWarning);
    t.after(() => process.off("warning", onWarning));

    const { port, close } = await listen(http2.createSecureServer({ ...tls, allowHTTP1: true }, makeApp()));
    const session = http2.connect(`https://127.0.0.1:${port}`, { rejectUnauthorized: false });
    try {
        const who = JSON.parse((await request(session, { ":path": "/who" })).body.toString());
        assert.strictEqual(who.protocol, "https");
        assert.strictEqual(who.secure, true);
        assert.strictEqual(who.version, "2.0");

        const original = fs.readFileSync(path.join(__dirname, "..", "parts", "small-file.json"));
        const twin = await request(session, { ":path": "/static/small-file.json", "accept-encoding": "br" });
        assert.strictEqual(twin.headers[":status"], 200);
        const body = twin.headers["content-encoding"] === "br" ? zlib.brotliDecompressSync(twin.body) : twin.body;
        assert.ok(body.equals(original));

        const h1 = await new Promise((resolve, reject) => {
            https
                .get(`https://127.0.0.1:${port}/who`, { rejectUnauthorized: false }, (res) => {
                    let data = "";
                    res.on("data", (chunk) => (data += chunk));
                    res.on("end", () => resolve(JSON.parse(data)));
                })
                .on("error", reject);
        });
        assert.strictEqual(/** @type {any} */ (h1).version, "1.1");
        assert.strictEqual(/** @type {any} */ (h1).protocol, "https");
    } finally {
        session.close();
        await close();
    }
    // a reason phrase handed to node:http2 is a process warning
    assert.deepStrictEqual(warnings, []);
});

/**
 * Serves one request through a wrapper around the app, as a user of node:http2 can write it.
 * @param {(app: any, req: any, res: any) => void} wrap
 * @param {Record<string, string>} headers
 * @param {(app: any) => void} [routes]
 */
async function throughWrapper(wrap, headers, routes) {
    const app = makeApp();
    routes?.(app);
    /** @type {any} */
    let seen;
    const closed = new Promise((resolve) => {
        seen = { events: [], respond: [], closed: resolve };
    });
    const server = http2.createServer((req, res) => {
        const respond = res.stream.respond;
        res.stream.respond = function (/** @type {any} */ head, /** @type {any} */ options) {
            seen.respond.push(options?.waitForTrailers === true ? "node" : "shim");
            return respond.call(this, head, options);
        };
        res.on("finish", () => seen.events.push("finish"));
        res.on("close", () => {
            seen.events.push("close", res.writableEnded, res.statusCode);
            seen.closed();
        });
        wrap(app, req, res);
    });
    const { port, close } = await listen(server);
    const session = http2.connect(`http://127.0.0.1:${port}`);
    try {
        /** @type {any} */
        let trailers;
        const stream = session.request(headers);
        stream.on("trailers", (t) => (trailers = t));
        /** @type {any} */
        let head = {};
        stream.on("response", (h) => (head = h));
        let body = "";
        stream.setEncoding("utf8").on("data", (chunk) => (body += chunk));
        await new Promise((resolve, reject) => stream.on("end", resolve).on("error", reject).end());
        await closed;
        return { head, body, trailers, events: seen.events, respond: seen.respond };
    } finally {
        session.close();
        await close();
    }
}

const plain = (/** @type {any} */ app, /** @type {any} */ req, /** @type {any} */ res) => app(req, res);

test("h2c: the head goes to the stream in one call, node's response still ends and says so", async () => {
    const routes = (/** @type {any} */ app) => {
        app.get("/cookies", (/** @type {any} */ req, /** @type {any} */ res) =>
            res.cookie("a", "1").cookie("b", "2").cookie("c", "3").set("X-Mixed-Case", "Yes").send("ok")
        );
        app.get("/moved", (/** @type {any} */ req, /** @type {any} */ res) => res.redirect("/sum?a=1&b=2"));
        app.get("/reset", (/** @type {any} */ req, /** @type {any} */ res) => res.status(205).send("gone"));
        app.get("/nothing", (/** @type {any} */ req, /** @type {any} */ res) => res.end());
        app.get("/later", (/** @type {any} */ req, /** @type {any} */ res) => setImmediate(() => res.send("later")));
    };
    const ask = (/** @type {string} */ path, method = "GET") =>
        throughWrapper(plain, { ":path": path, ":method": method }, routes);

    const cookies = await ask("/cookies");
    assert.deepStrictEqual(cookies.head["set-cookie"], ["a=1; Path=/", "b=2; Path=/", "c=3; Path=/"]);
    assert.strictEqual(cookies.head["x-mixed-case"], "Yes");
    assert.strictEqual(cookies.head["content-length"], "2");
    assert.ok(cookies.head.date);
    assert.strictEqual(cookies.body, "ok");
    assert.deepStrictEqual(cookies.respond, ["shim"]);
    assert.deepStrictEqual(cookies.events, ["finish", "close", true, 200]);

    const head = await ask("/sum?a=20&b=22", "HEAD");
    assert.strictEqual(head.head["content-length"], "2");
    assert.strictEqual(head.body, "");
    assert.deepStrictEqual(head.respond, ["shim"]);
    assert.deepStrictEqual(head.events, ["finish", "close", true, 200]);

    const moved = await ask("/moved");
    assert.strictEqual(moved.head[":status"], 302);
    assert.strictEqual(moved.head.location, "/sum?a=1&b=2");

    const reset = await ask("/reset");
    assert.strictEqual(reset.head[":status"], 205);
    assert.strictEqual(reset.body, "");
    assert.deepStrictEqual(reset.events, ["finish", "close", true, 205]);

    assert.strictEqual((await ask("/nothing")).head["content-length"], "0");
    assert.strictEqual((await ask("/later")).body, "later");

    const pieces = await ask("/stream");
    assert.strictEqual(pieces.body, "one,two,three");
    assert.strictEqual(pieces.head["content-length"], undefined);
    assert.deepStrictEqual(pieces.respond, ["shim"]);
});

test("h2c: what a wrapper put on node's response before the app is kept", async () => {
    const ask = (/** @type {(res: any) => void} */ before, path = "/sum?a=1&b=2") =>
        throughWrapper(
            (app, req, res) => {
                before(res);
                app(req, res);
            },
            { ":path": path }
        );

    const header = await ask((res) => res.setHeader("X-Outer", "1"));
    assert.strictEqual(header.head["x-outer"], "1");
    assert.strictEqual(header.head["content-length"], "1");
    assert.strictEqual(header.body, "3");
    assert.deepStrictEqual(header.respond, ["node"]);

    // the outer length gives way to the app's, two are an error in HTTP/2
    const length = await ask((res) => res.setHeader("Content-Length", "1"));
    assert.strictEqual(length.head["content-length"], "1");
    assert.strictEqual(length.body, "3");

    const trailer = await ask((res) => res.setTrailer("X-Sum", "abc"));
    assert.strictEqual(trailer.trailers["x-sum"], "abc");
    assert.strictEqual(trailer.body, "3");

    const undated = await ask((res) => (res.sendDate = false));
    assert.strictEqual(undated.head.date, undefined);

    // as compression and on-headers do
    for (const method of ["writeHead", "end"]) {
        let calls = 0;
        const patched = await ask((res) => {
            const original = res[method];
            res[method] = function (/** @type {any[]} */ ...args) {
                calls++;
                if (!res.headersSent) {
                    res.setHeader("X-Patched", method);
                }
                return original.apply(this, args);
            };
        });
        assert.strictEqual(patched.head["x-patched"], method);
        assert.strictEqual(patched.body, "3");
        assert.strictEqual(calls, 1);
    }

    const piecesOuter = await ask((res) => res.setHeader("X-Outer", "1"), "/stream");
    assert.strictEqual(piecesOuter.head["x-outer"], "1");
    assert.strictEqual(piecesOuter.body, "one,two,three");
});

test("h2c: an empty answer to an upload nobody reads closes the stream", async () => {
    const app = makeApp();
    app.post("/refused", (/** @type {any} */ req, /** @type {any} */ res) => res.status(403).end());
    const { port, close } = await listen(http2.createServer(app));
    const session = http2.connect(`http://127.0.0.1:${port}`);
    try {
        const stream = session.request({ ":path": "/refused", ":method": "POST" });
        /** @type {any} */
        let status;
        stream.on("response", (h) => (status = h[":status"])).resume();
        const closed = new Promise((resolve, reject) => {
            stream.on("close", resolve).on("error", reject);
            setTimeout(() => reject(new Error("the stream is still open")), 5000).unref();
        });
        // over the 64 KB window, so the client cannot end it by itself
        stream.end(Buffer.alloc(200000));
        await closed;
        assert.strictEqual(status, 403);
    } finally {
        session.destroy();
        await close();
    }
});
