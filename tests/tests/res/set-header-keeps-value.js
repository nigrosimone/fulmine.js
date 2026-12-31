// res.setHeader() must keep a number, a boolean or null as node does, and write it as text

const express = require("express");

const app = express();
app.set("env", "production");

const VALUES = { number: 5, zero: 0, yes: true, no: false, null: null, big: 10n, text: "a", list: ["a", "b"] };
const shown = (value) => `${typeof value} ${String(value)}`;
const finished = [];

app.use((req, res, next) => {
    res.on("finish", () => finished.push(`${req.method} ${req.url} ${shown(res.getHeader("content-length"))}`));
    next();
});

for (const [name, value] of Object.entries(VALUES)) {
    app.get("/read/" + name, (req, res) => {
        res.setHeader("X-Value", value);
        res.json([shown(res.get("x-value")), shown(res.getHeader("X-Value")), shown(res.getHeaders()["x-value"])]);
    });
    app.get("/append/" + name, (req, res) => {
        res.setHeader("X-Value", value);
        res.append("X-Value", "z").send(shown(res.get("X-Value")));
    });
    app.get("/etag/" + name, (req, res) => {
        res.setHeader("ETag", value);
        res.send("x");
    });
}
for (const name of ["number", "yes", "no", "null", "list"]) {
    app.get("/type/" + name, (req, res) => {
        res.setHeader("Content-Type", VALUES[name]);
        res.send("x");
    });
}
app.get("/length", (req, res) => {
    res.setHeader("Content-Length", 1);
    res.end("x");
});
// more than two headers go out in one write
app.get("/many", (req, res) => {
    for (let i = 0; i < 6; i++) res.setHeader("X-" + i, i % 2 ? i : "t" + i);
    res.set("X-Set", 7);
    res.send(shown(res.get("X-Set")));
});
app.get("/over", (req, res) => {
    res.setHeader("X-Value", 1);
    res.setHeader("X-Value", "t");
    res.setHeader("X-Gone", 1);
    res.removeHeader("X-Gone");
    res.send(shown(res.get("X-Value")) + shown(res.get("X-Gone")));
});

app.listen(13333, async () => {
    const paths = ["/length", "/many", "/over", "/type/number", "/type/yes", "/type/no", "/type/null", "/type/list"];
    for (const name of Object.keys(VALUES)) paths.push("/read/" + name, "/append/" + name, "/etag/" + name);
    for (const path of paths) {
        for (const method of ["GET", "HEAD"]) {
            const res = await fetch("http://localhost:13333" + path, { method });
            const names = ["content-type", "content-length", "etag", "x-value", "x-gone", "x-set"];
            for (let i = 0; i < 6; i++) names.push("x-" + i);
            const headers = names.map((name) => res.headers.get(name)).join("|");
            console.log(method, path, res.status, headers, await res.text());
        }
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    console.log(finished.join("\n"));
    process.exit(0);
});
