// A limit option the parser cannot read: body-parser 2.3 refuses it when the parser is built,
// INSPECT
// where before it silently stopped enforcing any limit (CVE-2026-12590). null means the default

const zlib = require("zlib");
const express = require("express");
const { fetchTest, sequential } = require("../../helpers.js");

for (const limit of ["abc", "", {}, -1, "10 elephants", NaN]) {
    for (const parser of ["json", "urlencoded", "raw", "text"]) {
        try {
            express[parser]({ limit });
            console.log(parser, JSON.stringify(limit), "accepted");
        } catch (err) {
            console.log(parser, JSON.stringify(limit), err.constructor.name, err.message);
        }
    }
}

const app = express();
app.post("/null", express.json({ limit: null }), (req, res) => res.send("ok"));
app.post("/undefined", express.json({ limit: undefined }), (req, res) => res.send("ok"));
app.post("/number", express.json({ limit: 10 }), (req, res) => res.send("ok"));
app.post("/negative", express.json({ limit: -1 }), (req, res) => res.send("ok"));
// the limit and a charset nobody knows: which of the two answers
app.post("/charset", express.text({ limit: 10 }), (req, res) => res.send("ok"));
app.post("/charset-verify", express.text({ limit: 10, verify: () => {} }), (req, res) => res.send("ok"));
// a negative limit on a compressed body
app.post("/negative-gzip", express.json({ limit: -1 }), (req, res) => res.send("ok"));
app.use((err, req, res, next) => res.status(err.status || 500).send(`${err.type}: ${err.message}`));

app.listen(13333, async () => {
    const big = JSON.stringify({ padding: "x".repeat(200 * 1024) });
    const small = JSON.stringify({ a: 1 });
    await sequential(
        [
            ["/null", big],
            ["/null", small],
            ["/undefined", big],
            ["/number", big],
            ["/number", small],
            ["/negative", small],
            // over the limit too, with a content-length of 0
            ["/negative", ""]
        ].map(([path, body]) => async () => {
            const res = await fetchTest("http://localhost:13333" + path, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body
            });
            console.log(path, body.length, await res.text());
        })
    );
    for (const path of ["/charset", "/charset-verify"]) {
        for (const body of ["small", "x".repeat(50)]) {
            const headers = { "content-type": "text/plain; charset=nonsense" };
            const res = await fetchTest("http://localhost:13333" + path, { method: "POST", headers, body });
            console.log(path, body.length, res.status, await res.text());
        }
    }
    // the third inflates to nothing, and nothing is not over the limit
    for (const body of [zlib.gzipSync(small), "not gzip", zlib.gzipSync("")]) {
        const headers = { "content-type": "application/json", "content-encoding": "gzip" };
        const res = await fetchTest("http://localhost:13333/negative-gzip", { method: "POST", headers, body });
        console.log("/negative-gzip", res.status, await res.text());
    }
    process.exit(0);
});
