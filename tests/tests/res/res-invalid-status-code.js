// must refuse a res.statusCode node refuses, when the head is written: 500 and not a broken status line
// INSPECT
// NODE: Deno's node:http has its own error for the refused status, and Express on Deno with it
// NaN is left out: express's final handler writes it again and the process ends

const express = require("express");
const { fetchTest, sequential } = require("../../helpers.js");

const VALUES = {
    undefined,
    null: null,
    0: 0,
    "-1": -1,
    99: 99,
    1000: 1000,
    Infinity,
    200.5: 200.5,
    "string 404": "404"
};
const WAYS = {
    send: (res) => res.send("x"),
    json: (res) => res.json({ a: 1 }),
    end: (res) => res.end("x"),
    empty: (res) => res.end(),
    write: (res) => {
        res.write("x");
        res.end("y");
    }
};

const app = express();
app.set("etag", false);
const paths = [];
for (const name in VALUES) {
    for (const way in WAYS) {
        const path = encodeURI(`/${way}/${name}`);
        paths.push(path);
        app.get(path, (req, res) => {
            res.statusCode = VALUES[name];
            WAYS[way](res);
        });
    }
    const path = encodeURI(`/writeHead/${name}`);
    paths.push(path);
    app.get(path, (req, res) => {
        res.writeHead(VALUES[name], { "X-Head": "1" });
        res.end("x");
    });
}
app.use((err, req, res, next) => {
    if (req.path.startsWith("/page/")) {
        return next(err);
    }
    res.set("X-Sent", String(res.headersSent));
    res.status(500);
    const text = `${err.name} ${err.code} ${err.message}`;
    if (!req.path.startsWith("/write/")) {
        return res.send(text);
    }
    // in pieces too, the stream was not left in the middle of a write
    res.write(text);
    res.end(" end");
});

// the status of the default error page: the response's own when it is a number from 400 to 599
for (const [name, status] of Object.entries({ number: 404, string: "404", low: 200 })) {
    paths.push("/page/" + name);
    app.get("/page/" + name, (req, res) => {
        res.statusCode = status;
        res.status(-1);
    });
}

app.listen(13333, async () => {
    await sequential(
        paths.map((path) => async () => {
            const response = await fetchTest("http://localhost:13333" + path);
            const text = await response.text();
            // the page carries a stack, and it is not the same
            const body = path.startsWith("/page/") ? text.length > 0 : text;
            console.log(path, response.status, response.statusText, response.headers.get("x-sent"), body);
        })
    );
    process.exit(0);
});
