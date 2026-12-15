// a client that hangs up in the middle of a body reaches the error handler as request.aborted
// INSPECT
//
// Three ways to wait for the body: the parser first in the chain, the parser after an async
// middleware, and a chunked body with no length. Then a whole body whose handler is still working
// when the client goes: the parser is done, so nothing may be reported a second time.
// NODE: Deno's node:http answers this differently from node's, and Express on Deno with it

const express = require("express");
const net = require("net");

const app = express();
/** @type {string[]} */
let events = [];

app.use((req, res, next) => {
    // only while the body is incomplete: after a whole one uWS still emits it and node does not
    req.on("aborted", () => req.complete || events.push("aborted"));
    res.on("close", () => events.push("res close"));
    next();
});
app.post("/late", (req, res, next) => setTimeout(next, 50));
for (const [path, parser] of [
    ["/json", express.json()],
    ["/late", express.json()],
    ["/text", express.text()],
    ["/raw", express.raw()],
    ["/urlencoded", express.urlencoded()]
]) {
    app.post(path, parser, () => events.push("handler"));
}
app.use((err, req, res, next) => {
    const { name, message, status, type, code, expected, length, expose } = err;
    events.push(
        JSON.stringify({ name, message, status, type, code, expected, length, expose, body: req.body ?? null })
    );
    res.status(err.status).send("late answer");
});

/** Sends the head and a body, hangs up, and resolves once the server has had time to notice. */
function sendAndHangUp(path, type, framing, body) {
    return new Promise((resolve) => {
        const socket = net.connect(13333, "127.0.0.1", () => {
            socket.write(`POST ${path} HTTP/1.1\r\nHost: a\r\nContent-Type: ${type}\r\n${framing}\r\n\r\n${body}`);
            setTimeout(() => socket.destroy(), 200);
        });
        socket.on("error", () => {});
        setTimeout(resolve, 500);
    });
}

app.listen(13333, async () => {
    console.log("Server is running on port 13333");

    for (const [path, type, framing, body] of [
        ["/json", "application/json", "Content-Length: 20", '{"a":'],
        ["/late", "application/json", "Content-Length: 20", '{"a":'],
        ["/json", "application/json", "Transfer-Encoding: chunked", '5\r\n{"a":\r\n'],
        ["/text", "text/plain", "Content-Length: 20", "abc"],
        ["/raw", "application/octet-stream", "Content-Length: 20", "abc"],
        ["/urlencoded", "application/x-www-form-urlencoded", "Content-Length: 20", "a=1"],
        ["/json", "application/json", "Content-Length: 7", '{"a":1}'],
        ["/late", "application/json", "Content-Length: 7", '{"a":1}']
    ]) {
        events = [];
        await sendAndHangUp(path, type, framing, body);
        console.log(path, framing, events);
    }

    process.exit(0);
});
