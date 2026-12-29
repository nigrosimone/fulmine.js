// must answer res.write() and res.end() with a Content-Length, and leave the connection for the next request
// INSPECT
// the process ended when both ran before the handler returned

const http = require("http");
const express = require("express");
const compression = express.compression || require("compression");

const app = express();
app.set("etag", false);
const BIG = "a".repeat(3 * 1024 * 1024);

const pieces = (res, first, last) => {
    const events = [];
    for (const name of ["finish", "close"]) {
        res.on(name, () => events.push(name));
    }
    res.set("Content-Length", String(first.length + last.length));
    res.write(first);
    res.end(last, () => events.push("callback"));
    setTimeout(() => console.log(events.sort().join(" "), res.headersSent, res.writableEnded), 50);
};
app.get("/sync", (req, res) => pieces(res, "one ", "two"));
app.get("/buffer", (req, res) => pieces(res, Buffer.from("one "), Buffer.from("two")));
app.get("/later", (req, res) => setImmediate(() => pieces(res, "one ", "two")));
app.get("/big", (req, res) => pieces(res, BIG, BIG));
app.get("/three", (req, res) => {
    res.set("Content-Length", "6");
    res.write("ab");
    res.write("cd");
    res.end("ef");
});
app.get("/no-data", (req, res) => {
    res.set("Content-Length", "2");
    res.write("ab");
    res.end();
});

// under its threshold compression() sends the answer as it is, through the write and the end it replaced
app.get("/compression", compression(), (req, res) => {
    res.type("text");
    pieces(res, "one ", "two");
});

const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
const ask = (path) =>
    new Promise((resolve) => {
        const request = http.get({ port: 13333, path, agent, headers: { "accept-encoding": "gzip" } }, (res) => {
            let length = 0;
            let tail = "";
            res.on("data", (chunk) => {
                length += chunk.length;
                tail = (tail + chunk).slice(-7);
            });
            res.on("end", () => {
                console.log(path, res.statusCode, res.headers["content-length"], length, tail);
                // the events above are printed first
                setTimeout(resolve, 100);
            });
        });
        request.on("error", (err) => {
            console.log(path, err.code);
            resolve();
        });
    });

app.listen(13333, async () => {
    for (const path of ["/sync", "/buffer", "/later", "/big", "/three", "/no-data", "/compression", "/sync"]) {
        await ask(path);
    }
    process.exit(0);
});
