// must send the last piece when a second end() comes while a slow client holds the piece before it
// INSPECT
// the second end() took the place of the first, and its data was lost

const express = require("express");
const net = require("net");

const app = express();
const PIECE = Buffer.alloc(4 * 1024, "x");
// enough to fill the loopback buffers on any platform, the cap only keeps a bug from writing forever
const MAX_PIECES = 32 * 1024;

/** @type {net.Socket} */
let client;

app.get("/stream", (req, res) => {
    let pieces = 0;
    const called = [];
    res.on("finish", () => setTimeout(() => console.log(called.sort().join(", ")), 20));
    const write = () => {
        res.write(PIECE);
        pieces++;
        if (res.writableLength > 0 || pieces === MAX_PIECES) {
            res.end("the last piece", () => called.push("first"));
            res.end(() => called.push("second"));
            client.resume();
            return;
        }
        setImmediate(write);
    };
    write();
});

app.listen(13333, () => {
    const chunks = [];
    client = net.connect(13333, "127.0.0.1", () => {
        client.write("GET /stream HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
        client.pause();
    });
    client.on("data", (chunk) => chunks.push(chunk));
    client.on("end", () => {
        const body = Buffer.concat(chunks).toString("latin1");
        setTimeout(() => {
            console.log("last piece:", body.includes("the last piece"), "terminated:", body.endsWith("\r\n0\r\n\r\n"));
            process.exit(0);
        }, 100);
    });
    setTimeout(() => {
        console.log("no end after 5s, the response was never closed");
        process.exit(0);
    }, 5000);
});
