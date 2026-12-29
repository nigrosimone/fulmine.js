// must have the head settled once a compressed body was given, as with the compression module
// INSPECT
// a next() after res.send() of a big body made a 404 of the answer while the pool compressed it
// NODE: Bun's node:http answers this differently from node's, and Express on Bun with it

const express = require("express");
const compression = express.compression || require("compression");
const { corkedBytesGoOut, fetchTest, sequential } = require("../../helpers.js");

const app = express();
app.set("etag", false);
app.use(compression({ threshold: 0 }));

const BIG = "Hello World".repeat(20000);

const change = (res) => {
    const sent = res.headersSent;
    res.status(404);
    try {
        res.set("x-late", "1");
        console.log(sent, "accepted");
    } catch (err) {
        console.log(sent, err.code);
    }
};

app.get("/send", (req, res) => {
    res.type("text").send(BIG);
    change(res);
});
app.get("/end", (req, res) => {
    res.type("text");
    res.end(BIG);
    change(res);
});
app.get("/small", (req, res) => {
    res.type("text").send("small");
    change(res);
});
app.get("/write", (req, res) => {
    res.type("text");
    res.write("one ");
    change(res);
    res.end("two");
});
app.get("/cork", (req, res) => {
    res.type("text");
    res.cork();
    process.nextTick(() => res.uncork());
    res.write("one ");
    change(res);
    res.end("two");
});

app.listen(13333, async () => {
    const cork = (await corkedBytesGoOut()) ? ["/cork"] : [];
    await sequential(
        ["/send", "/end", "/small", "/write", ...cork].flatMap((path) =>
            ["gzip", "identity"].map((accept) => async () => {
                const res = await fetchTest("http://localhost:13333" + path, {
                    headers: { "accept-encoding": accept }
                });
                const body = await res.text();
                console.log(
                    path,
                    accept,
                    res.status,
                    res.headers.get("x-late"),
                    res.headers.get("content-encoding"),
                    body.length,
                    body.slice(0, 11)
                );
            })
        )
    );
    process.exit(0);
});
