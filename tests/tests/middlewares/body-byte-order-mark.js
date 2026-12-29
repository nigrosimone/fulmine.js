// must drop the byte order mark of a text and of a form, as body-parser does
// INSPECT

const express = require("express");
const { fetchTest, sequential } = require("../../helpers.js");

const app = express();
app.set("etag", false);
app.use(express.text());
app.use("/form", express.urlencoded());
app.use("/extended", express.json(), express.raw());
app.post("/text", (req, res) => res.json([req.body.length, req.body]));
app.post("/form", (req, res) => res.json(req.body));
app.post("/extended/form", express.urlencoded({ extended: true }), (req, res) => res.json(req.body));
app.post("/extended/raw", (req, res) => res.json([...req.body]));

const FORM = "application/x-www-form-urlencoded";
const utf16 = Buffer.from("\ufeffabc", "utf16le");

app.listen(13333, async () => {
    await sequential(
        [
            ["/text", "text/plain", "\ufeffabc"],
            // only the first one is a mark
            ["/text", "text/plain; charset=utf-8", "\ufeff\ufeffabc"],
            ["/text", "text/plain", "\ufeff"],
            ["/text", "text/plain; charset=utf-16le", utf16],
            ["/form", FORM, "\ufeffa=1&b=2"],
            ["/extended/form", FORM, "\ufeffa[b]=1"],
            // bytes stay bytes
            ["/extended/raw", "application/octet-stream", "\ufeffa"]
        ].map(([path, type, body]) => async () => {
            const res = await fetchTest("http://localhost:13333" + path, {
                method: "POST",
                body,
                headers: { "Content-Type": type }
            });
            console.log(path, await res.text());
        })
    );
    process.exit(0);
});
