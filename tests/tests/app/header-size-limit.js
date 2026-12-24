// headers up to node's 16 KB are accepted, more is refused
//
// The oversize one is only compared as refused: express answers 431 and uWS 400.

const express = require("express");
const net = require("net");
const { sequential } = require("../../helpers.js");

const app = express();
app.get("/*rest", (req, res) => {
    res.send(`url ${req.url.length} cookie ${(req.headers.cookie || "").length}`);
});

const url = (size) => `GET /${"a".repeat(size)} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`;
const cookie = (size) => `GET /c HTTP/1.1\r\nHost: x\r\nConnection: close\r\nCookie: a=${"b".repeat(size)}\r\n\r\n`;

/**
 * Writes the request, in two pieces when split is set: uWS keeps the first one in a buffer of the
 * same limit.
 *
 * @param {string} bytes
 * @param {boolean} [split]
 * @returns {Promise<string>}
 */
function send(bytes, split) {
    return new Promise((resolve) => {
        const socket = net.connect(13333, "127.0.0.1", () => {
            socket.setNoDelay(true);
            if (!split) return socket.write(bytes);
            const half = bytes.length >> 1;
            socket.write(bytes.slice(0, half));
            setTimeout(() => socket.write(bytes.slice(half)), 50);
        });
        let answer = "";
        const done = () => {
            socket.destroy();
            const served = answer.startsWith("HTTP/1.1 200");
            resolve(served ? answer.slice(answer.indexOf("\r\n\r\n") + 4) : "refused");
        };
        socket.setTimeout(3000, done);
        socket.on("data", (chunk) => (answer += chunk.toString("latin1")));
        socket.on("close", done);
        socket.on("error", done);
    });
}

app.listen(13333, async () => {
    await sequential(
        [
            ["url of 3000", url(3000)],
            ["url of 8000", url(8000)],
            ["cookie of 5000", cookie(5000)],
            ["cookie of 15000", cookie(15000)],
            ["cookie of 15000 in two pieces", cookie(15000), true],
            ["cookie of 20000", cookie(20000)]
        ].map(
            ([name, bytes, split]) =>
                async () =>
                    console.log(`${name}: ${await send(bytes, split)}`)
        )
    );
    process.exit(0);
});
