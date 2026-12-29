// must refuse a status res.status() refuses in a handler simple enough to be compiled

const express = require("express");
const { fetchTest } = require("../../helpers.js");

const app = express();
app.set("etag", false);

app.get("/string", (req, res) => {
    res.status("200").send("x");
});
app.get("/over", (req, res) => {
    res.status(1000).send("x");
});
app.get("/fraction", (req, res) => {
    res.status(200.5).end();
});
app.get("/replaced", (req, res) => {
    res.status("201");
    res.status(202).send("x");
});
app.get("/send-status-string", (req, res) => {
    res.sendStatus("200");
});
app.get("/send-status-over", (req, res) => {
    res.sendStatus(1000);
});
app.get("/nothing", (req, res) => {
    res.status().send("x");
});
app.get("/fine", (req, res) => {
    res.status(202).send("x");
});

const PATHS = ["string", "over", "fraction", "replaced", "send-status-string", "send-status-over", "nothing", "fine"];

app.listen(13333, async () => {
    for (const path of PATHS) {
        const response = await fetchTest("http://localhost:13333/" + path);
        const text = await response.text();
        // the page of the error, up to its stack
        console.log(path, response.status, text.match(/<pre>(.*?)<br>/)?.[1] ?? text);
    }
    process.exit(0);
});
