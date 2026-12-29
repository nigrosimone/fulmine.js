// must send what res.cork() holds when res.end() comes first, the client got an empty 200
// INSPECT

const http = require("http");
const express = require("express");
const { corkedBytesGoOut } = require("../../helpers.js");

const app = express();
app.set("etag", false);

const cork = (res) => {
    res.cork();
    // as node's documentation writes it, a tick after the end() below
    process.nextTick(() => res.uncork());
};

app.get("/sync", (req, res) => {
    cork(res);
    res.write("one ");
    res.write("two");
    res.end();
});
app.get("/later", (req, res) => {
    setTimeout(() => {
        cork(res);
        res.write("one ");
        res.end("two");
    }, 5);
});
app.get("/twice", (req, res) => {
    cork(res);
    cork(res);
    res.write("one ");
    res.end("two");
});
app.get("/length", (req, res) => {
    res.set("Content-Length", "7");
    res.write("one ");
    setTimeout(() => {
        cork(res);
        res.end("two");
    }, 5);
});
app.get("/204", (req, res) => {
    res.status(204);
    cork(res);
    res.write("one ");
    res.end();
});
// what end() does not touch
app.get("/uncorked", (req, res) => {
    res.cork();
    res.write("one ");
    res.uncork();
    setTimeout(() => res.end("two"), 5);
});
app.get("/nothing-held", (req, res) => {
    cork(res);
    res.send("one two");
});
// the head is settled by the write, corked or not
app.get("/head", (req, res) => {
    cork(res);
    const before = res.headersSent;
    res.write("one ");
    let refused = "accepted";
    try {
        res.set("x-late", "1");
    } catch (err) {
        refused = err.code;
    }
    res.end(`${before} ${res.headersSent} ${refused}`);
});

const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
const ask = (path) =>
    new Promise((resolve) => {
        const request = http.get({ port: 13333, path, agent }, (res) => {
            let body = "";
            res.on("data", (chunk) => (body += chunk));
            res.on("end", () => {
                console.log(path, res.statusCode, res.headers["x-late"], JSON.stringify(body));
                resolve();
            });
        });
        request.setTimeout(2000, () => {
            console.log(path, "still waiting");
            request.destroy();
            resolve();
        });
        request.on("error", () => {});
    });

app.listen(13333, async () => {
    const held = (await corkedBytesGoOut()) ? ["/sync", "/later", "/twice", "/head"] : [];
    for (const path of [...held, "/length", "/204", "/uncorked", "/nothing-held"]) {
        await ask(path);
    }
    process.exit(0);
});
