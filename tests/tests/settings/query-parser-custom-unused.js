// must call a query parser of the application's own for a query the handler reads and never uses

const express = require("express");
const { fetchTest } = require("../../helpers.js");

const app = express();
let calls = 0;
app.set("query parser", (raw) => {
    calls++;
    if (raw === null) {
        throw new Error("no query");
    }
    return { raw };
});

// answers simple enough to be compiled, and no error handler: one would keep them out of it
app.get("/both", ({ query: { a }, params: { b } }, res) => {
    res.status(300).end();
});
app.get("/whole", ({ params, query }, res) => {
    res.end("x");
});
app.get("/renamed", ({ params, query: q }, res) => {
    res.end("x");
});
app.get("/statement", (req, res) => {
    req.query;
    res.end("x");
});
app.get("/none", (req, res) => {
    res.end("x");
});

app.listen(13333, async () => {
    for (const path of ["/both", "/whole", "/renamed", "/statement", "/none"]) {
        for (const query of ["", "?a=1"]) {
            calls = 0;
            const response = await fetchTest("http://localhost:13333" + path + query);
            console.log(path + query, response.status, calls);
        }
    }
    process.exit(0);
});
