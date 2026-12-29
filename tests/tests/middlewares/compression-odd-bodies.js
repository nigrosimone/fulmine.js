// must answer an odd end() body, and an error after a refused status, as the compression module does
// INSPECT
// NODE: end(0) throws in Bun's node:http, and Deno's has its own error for the refused status

const express = require("express");
const compression = express.compression || require("compression");
const { fetchTest, sequential } = require("../../helpers.js");

const BODIES = { zero: 0, false: false, nan: NaN, number: 123, true: true, object: {}, undefined };

const app = express();
app.set("etag", false);
app.use(compression({ threshold: 0 }));
for (const name in BODIES) {
    app.get("/typed/" + name, (req, res) => {
        res.type("text");
        res.end(BODIES[name]);
    });
    app.get("/bare/" + name, (req, res) => {
        res.end(BODIES[name]);
    });
}
// what the middleware decided for the refused answer holds for the one to the error
app.get("/status/write", (req, res) => {
    res.statusCode = -1;
    res.write("x");
});
app.get("/status/end", (req, res) => {
    res.statusCode = -1;
    res.end("x");
});
app.use((err, req, res, next) => res.status(500).send(`${err.name} ${err.code} ${err.message}`));

const paths = Object.keys(BODIES).flatMap((name) => ["/typed/" + name, "/bare/" + name]);
paths.push("/status/write", "/status/end");

app.listen(13333, async () => {
    await sequential(
        paths.flatMap((path) =>
            [
                ["GET", "gzip"],
                ["GET", "identity"],
                ["HEAD", "gzip"]
            ].map(([method, accept]) => async () => {
                const response = await fetchTest("http://localhost:13333" + path, {
                    method,
                    headers: { "accept-encoding": accept }
                });
                const { headers } = response;
                console.log(
                    method,
                    path,
                    accept,
                    response.status,
                    headers.get("content-encoding"),
                    headers.get("vary"),
                    await response.text()
                );
            })
        )
    );
    process.exit(0);
});
