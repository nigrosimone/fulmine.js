// µWS reserves the declared content-length of a body at once: with a high limit one request could ask
// for more memory than there is, and the process died. Each reader, and a body over that size.

const test = require("node:test");
const assert = require("node:assert");
const net = require("node:net");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { once } = require("node:events");

const express = require("../../src/index.js");
const { MAX_RESERVED_BODY } = require("../../src/utils.js");

const INDEX = path.join(__dirname, "../../src/index.js");

/**
 * The same three routes for every test: they answer the length of the body and its last byte.
 *
 * @param {any} express
 * @param {number|string} limit
 * @returns {any} the app
 */
function build(express, limit) {
    const { readBuffer, send } = express.uwsUtils;
    const app = express();
    const say = (body) => `${body.length} ${body[body.length - 1]}`;
    app.post("/parser", express.raw({ type: () => true, limit }), (req, res) => res.send(say(req.body)));
    app.uwsLite.post("/lite", { body: "lent", limit }, (req, res) => res.send(say(req.body)));
    app.uws.post("/utils", (res) => readBuffer(res, (body) => send(res, 200, null, say(body)), { limit }));
    app.get("/alive", (req, res) => res.send("alive"));
    app.use((err, req, res, next) => res.status(err.status).send(err.type));
    return app;
}

/** Runs `use` with the port of an app, and closes it. */
async function withApp(limit, use) {
    const app = build(express, limit);
    await new Promise((resolve) => app.listen(0, resolve));
    try {
        await use(app.address().port);
    } finally {
        app.close();
    }
}

/** A chunked request in the given pieces, and the status line it gets. */
function chunked(port, url, pieces) {
    return new Promise((resolve, reject) => {
        const socket = net.connect(port, "127.0.0.1", () => {
            socket.write(`POST ${url} HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n`);
            for (const piece of pieces) {
                socket.write(`${piece.length.toString(16)}\r\n${piece}\r\n`);
            }
            socket.write("0\r\n\r\n");
        });
        socket.once("data", (data) => {
            resolve(data.toString().split("\r\n")[0]);
            socket.destroy();
        });
        socket.on("error", reject);
    });
}

for (const url of ["/parser", "/lite", "/utils"]) {
    test(`${url}: limit Infinity and a length no machine has do not stop the process`, async () => {
        // in a process of its own, the failure is an abort
        const code = `const build = ${build}; const app = build(require(${JSON.stringify(INDEX)}), Infinity);
            app.listen(0, () => console.log(app.address().port));`;
        const server = spawn(process.execPath, ["-e", code], { stdio: ["ignore", "pipe", "ignore"] });
        try {
            const port = Number(String((await once(server.stdout, "data"))[0]));
            const socket = net.connect(port, "127.0.0.1");
            socket.on("error", () => {});
            socket.write(`POST ${url} HTTP/1.1\r\nHost: x\r\nContent-Length: 1000000000000000\r\n\r\na`);
            for (let i = 0; i < 3; i++) {
                const answer = await fetch(`http://127.0.0.1:${port}/alive`, { headers: { connection: "close" } });
                assert.strictEqual(await answer.text(), "alive");
            }
            socket.destroy();
        } finally {
            server.kill();
        }
    });
}

test("a body over the reserved size arrives whole", async () => {
    const body = Buffer.alloc(MAX_RESERVED_BODY + 1, 1);
    body[body.length - 1] = 7;
    await withApp(Infinity, async (port) => {
        for (const url of ["/parser", "/lite", "/utils"]) {
            const answer = await fetch(`http://127.0.0.1:${port}${url}`, { method: "POST", body });
            assert.strictEqual(await answer.text(), `${body.length} 7`, url);
        }
    });
});

test("with a high limit a small body arrives too, in one piece and in more", async () => {
    await withApp("100mb", async (port) => {
        for (const url of ["/parser", "/lite", "/utils"]) {
            for (const length of [1, 300 * 1024]) {
                const answer = await fetch(`http://127.0.0.1:${port}${url}`, {
                    method: "POST",
                    body: "a".repeat(length)
                });
                assert.strictEqual(await answer.text(), `${length} 97`, url);
            }
            assert.match(await chunked(port, url, ["ab", "c"]), / 200 /, url);
        }
    });
});

test("a negative limit refuses a chunked body, as Express", async () => {
    await withApp(-1, async (port) => {
        for (const url of ["/parser", "/lite", "/utils"]) {
            assert.match(await chunked(port, url, ["ab", "c"]), / 413 /, url);
        }
    });
});
