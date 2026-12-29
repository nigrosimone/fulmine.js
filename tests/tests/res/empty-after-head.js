// must end an answer whose head went out before an empty end(), the client waited for the connection to close
// INSPECT

const http = require("http");
const { Readable } = require("stream");
const express = require("express");

const app = express();
app.set("etag", false);

app.get("/flush", (req, res) => {
    res.flushHeaders();
    res.end();
});
app.get("/flush-later", (req, res) => {
    res.status(201).set("x-a", "1").flushHeaders();
    setTimeout(() => res.end(), 5);
});
app.get("/flush-empty-string", (req, res) => {
    res.flushHeaders();
    res.end("");
});
app.get("/flush-empty-buffer", (req, res) => {
    res.flushHeaders();
    res.end(Buffer.alloc(0));
});
app.get("/flush-pipe", (req, res) => {
    res.flushHeaders();
    Readable.from([]).pipe(res);
});
app.get("/flush-chunked", (req, res) => {
    res.setHeader("Transfer-Encoding", "chunked");
    res.flushHeaders();
    res.end();
});
app.get("/empty-write", (req, res) => {
    res.write("");
    res.end();
});
app.get("/empty-writes", (req, res) => {
    res.write("");
    setTimeout(() => {
        res.write(Buffer.alloc(0));
        res.end();
    }, 5);
});
app.get("/empty-write-empty-buffer", (req, res) => {
    res.write("");
    setTimeout(() => res.end(Buffer.alloc(0)), 5);
});
// these had a chunk, and keep their framing
app.get("/flush-write", (req, res) => {
    res.flushHeaders();
    res.write("a");
    setTimeout(() => res.end(), 5);
});
app.get("/empty-then-data", (req, res) => {
    res.write("");
    res.end("a");
});

const PATHS = [
    "/flush",
    "/flush-later",
    "/flush-empty-string",
    "/flush-empty-buffer",
    "/flush-pipe",
    "/flush-chunked",
    "/empty-write",
    "/empty-writes",
    "/empty-write-empty-buffer",
    "/flush-write",
    "/empty-then-data"
];

const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
let sockets = 0;
const ask = (path) =>
    new Promise((resolve) => {
        const request = http.get({ port: 13333, path, agent }, (res) => {
            let body = "";
            res.on("data", (chunk) => (body += chunk));
            res.on("end", () => {
                // a length or chunks, either says where the answer ends
                const framed = "content-length" in res.headers || "transfer-encoding" in res.headers;
                console.log(path, res.statusCode, res.headers["x-a"], framed, JSON.stringify(body));
                resolve();
            });
        });
        request.on("socket", (socket) => {
            if (!socket.counted) {
                socket.counted = true;
                sockets++;
            }
        });
        request.setTimeout(2000, () => {
            console.log(path, "still waiting");
            request.destroy();
            resolve();
        });
        request.on("error", () => {});
    });

app.listen(13333, async () => {
    for (const path of PATHS) {
        await ask(path);
    }
    console.log("sockets", sockets);
    process.exit(0);
});
