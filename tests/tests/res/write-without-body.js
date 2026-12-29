// must send no byte of what is written to a HEAD, a 204 or a 304, the next answer on the connection starts there
// INSPECT
// NODE: Bun's node:http sends those bytes itself, under a 204 and after flushHeaders(), and Express on Bun with it

const net = require("net");
const { Readable } = require("stream");
const express = require("express");

const app = express();
app.set("etag", false);

const HANDLERS = {
    write: (res) => {
        res.write("one ");
        res.end("two");
    },
    later: (res) => {
        res.write("one ");
        setTimeout(() => res.end("two"), 5);
    },
    "with-length": (res) => {
        res.set("Content-Length", "7");
        res.write("one ");
        setTimeout(() => res.end("two"), 5);
    },
    "length-and-end": (res) => {
        res.set("Content-Length", "7");
        res.end("one");
    },
    flushed: (res) => {
        res.flushHeaders();
        res.end("one");
    },
    big: (res) => {
        res.write("a".repeat(300 * 1024));
        res.end();
    },
    "big-with-length": (res) => {
        res.set("Content-Length", String(300 * 1024));
        res.write("a".repeat(300 * 1024), () => res.end());
    },
    pipe: (res) => Readable.from([Buffer.from("one "), Buffer.from("two")]).pipe(res)
};

for (const [name, handler] of Object.entries(HANDLERS)) {
    app.get(`/${name}/:status`, (req, res) => {
        const events = [];
        for (const event of ["finish", "close", "error"]) {
            res.on(event, () => events.push(event));
        }
        res.status(Number(req.params.status));
        handler(res);
        setTimeout(() => console.log(events.join(" "), res.headersSent, res.writableEnded), 20);
    });
}
app.get("/next", (req, res) => res.end("next"));

// what follows the head, as it is on the wire: a client reads it as the next answer
const ask = (method, path) =>
    new Promise((resolve) => {
        const socket = net.connect(13333, "127.0.0.1", () => {
            socket.write(`${method} ${path} HTTP/1.1\r\nHost: localhost\r\n\r\n`);
        });
        let wire = "";
        let asked = false;
        socket.on("data", (data) => {
            wire += data.toString("latin1");
            if (!asked && wire.includes("\r\n\r\n")) {
                asked = true;
                const next = "GET /next HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n";
                setTimeout(() => socket.write(next), 40);
            }
        });
        socket.on("error", (err) => (wire += err.code));
        socket.on("close", () => {
            const end = wire.indexOf("\r\n\r\n");
            const head = wire.slice(0, end);
            const rest = wire.slice(end + 4);
            // no length on a 204 or a 304, see docs/differences.md
            const length = path.endsWith("/200") ? /content-length: (\d+)/i.exec(head)?.[1] : "-";
            console.log(method, path, head.slice(9, 12), length, JSON.stringify(rest.slice(0, 12)), rest.slice(-4));
            resolve();
        });
    });

app.listen(13333, async () => {
    for (const name of Object.keys(HANDLERS)) {
        await ask("HEAD", `/${name}/200`);
        await ask("GET", `/${name}/204`);
        await ask("GET", `/${name}/304`);
    }
    process.exit(0);
});
