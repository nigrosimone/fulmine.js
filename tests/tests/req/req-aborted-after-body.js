// a request read to its end is over, not aborted, when the client goes before the answer
// INSPECT
//
// node emits 'aborted' and sets req.aborted only when something was left to read, a GET nobody read
// included. req.signal fires either way, but not before the client has gone: a request read off the
// stream closes with its last byte, and a fetch given that signal must not be cancelled there.
// NODE: Deno's node:http answers this differently from node's, and Express on Deno with it

const express = require("express");
const http = require("http");
const net = require("net");

const app = express();
/** @type {string[]} */
let events = [];

app.use((req, res, next) => {
    events.push(`starts aborted=${req.aborted}`);
    req.on("aborted", () => events.push("aborted"));
    res.on("close", () => events.push(`res close, req.aborted=${req.aborted}`));
    if (req.query.error) {
        req.on("error", (err) => events.push(`req error ${err.code}`));
    }
    if (req.query.signal) {
        const signal = req.signal;
        signal.addEventListener("abort", () => events.push("signal"));
        setTimeout(() => events.push(`client still there, signal.aborted=${signal.aborted}`), 100);
    }
    next();
});

/** Never answers, except when asked to. */
const hang = (req, res) => {
    events.push("handler");
    if (req.query.answer) {
        res.end("ok");
    }
};
const readStream = (req, res, next) => {
    req.on("end", next);
    req.resume();
};
app.get("/unread", hang);
app.post("/unread", hang);
app.get("/stream", readStream, hang);
app.post("/stream", readStream, hang);
app.post("/json", express.json(), hang);
app.post("/late", (req, res, next) => setTimeout(next, 30), express.json(), hang);

/** Sends a whole request, hangs up later, and resolves once the server has had time to notice. */
function sendAndHangUp(method, path) {
    const body = method === "POST" ? 'Content-Type: application/json\r\nContent-Length: 7\r\n\r\n{"a":1}' : "\r\n";
    return new Promise((resolve) => {
        const socket = net.connect(13333, "127.0.0.1", () => {
            socket.write(`${method} ${path} HTTP/1.1\r\nHost: a\r\n${body}`);
            setTimeout(() => socket.destroy(), 250);
        });
        socket.on("error", () => {});
        setTimeout(resolve, 500);
    });
}

app.listen(13333, async () => {
    console.log("Server is running on port 13333");

    // node 22 has no req.signal, and Express there has none either
    const signals = "signal" in http.IncomingMessage.prototype ? ["?signal=1", "?signal=1&answer=1"] : [];
    for (const query of ["", "?error=1", ...signals]) {
        for (const [method, path] of [
            ["GET", "/unread"],
            ["POST", "/unread"],
            ["GET", "/stream"],
            ["POST", "/stream"],
            ["POST", "/json"],
            ["POST", "/late"]
        ]) {
            events = [];
            await sendAndHangUp(method, path + query);
            console.log(method, path + query, events);
        }
    }

    process.exit(0);
});
