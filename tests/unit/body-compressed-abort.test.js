// A client that hangs up in the middle of a compressed body reaches the error handler once.
// body-parser 2.4.0 calls nobody (fixed after it, expressjs/body-parser#781), so not a comparison test.

const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const net = require("node:net");
const zlib = require("node:zlib");

const express = require("../../src/index.js");

/** Half a gzip body, then the socket goes. Resolves with what the error handler saw. */
async function abortHalfway(listen, middlewares) {
    const errors = [];
    const app = express();
    app.post("/", ...middlewares, () => errors.push("handler"));
    app.use((err, req, res, next) => {
        errors.push(err);
        res.end();
    });
    const server = await new Promise((resolve) => {
        const s = listen(app, () => resolve(s));
    });
    const body = zlib.gzipSync('{"user":"tobi"}');
    const socket = net.connect(server.address().port, "127.0.0.1", () => {
        socket.write(
            "POST / HTTP/1.1\r\nHost: a\r\nContent-Type: application/json\r\nContent-Encoding: gzip\r\n" +
                `Content-Length: ${body.length}\r\n\r\n`
        );
        socket.write(body.subarray(0, 15));
        setTimeout(() => socket.destroy(), 150);
    });
    await new Promise((resolve) => setTimeout(resolve, 500));
    server.close();
    return errors;
}

const onUws = (app, done) => app.listen(0, done);
const onNode = (app, done) => http.createServer(app).listen(0, done);
const late = (req, res, next) => setTimeout(next, 30);

for (const [name, listen, middlewares] of [
    ["app.listen()", onUws, [express.json()]],
    ["app.listen(), parser after an async middleware", onUws, [late, express.json()]],
    ["http.createServer(app)", onNode, [express.json()]]
]) {
    test(`an aborted gzip body is one request.aborted: ${name}`, async () => {
        const errors = await abortHalfway(listen, middlewares);
        assert.strictEqual(errors.length, 1);
        const { status, type, code, expected, length } = errors[0];
        assert.deepStrictEqual(
            { status, type, code, expected, length },
            { status: 400, type: "request.aborted", code: "ECONNABORTED", expected: null, length: null }
        );
    });
}
