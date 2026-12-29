// must answer 500 when zlib does not take the options of compression(), and the request must not hang
// INSPECT

const express = require("express");
const compression = express.compression || require("compression");
const { fetchTest, sequential } = require("../../helpers.js");

const BIG = "Hello World".repeat(500);
const OPTIONS = {
    "level-99": { level: 99 },
    "level-nan": { level: NaN },
    "level-string": { level: "6" },
    memLevel: { memLevel: 0 }
};

const app = express();
app.set("etag", false);
for (const name in OPTIONS) {
    const middleware = compression(OPTIONS[name]);
    app.get(`/${name}/send`, middleware, (req, res) => res.type("text").send(BIG));
    app.get(`/${name}/small`, middleware, (req, res) => res.type("text").send("small"));
    app.get(`/${name}/write`, middleware, (req, res) => {
        res.type("text");
        res.write(BIG);
        res.end();
    });
}
app.use((err, req, res, next) => res.status(500).send(`${err.name} ${err.code} ${err.message}`));

app.listen(13333, async () => {
    await sequential(
        Object.keys(OPTIONS).flatMap((name) =>
            ["send", "small", "write"].flatMap((way) =>
                ["gzip", "identity"].map((accept) => async () => {
                    const response = await fetchTest(`http://localhost:13333/${name}/${way}`, {
                        headers: { "accept-encoding": accept }
                    });
                    const text = await response.text();
                    const { headers } = response;
                    console.log(
                        name,
                        way,
                        accept,
                        response.status,
                        headers.get("content-encoding"),
                        headers.get("vary")
                    );
                    console.log(text.slice(0, 120), text.length);
                })
            )
        )
    );
    process.exit(0);
});
