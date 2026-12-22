// express.urlencoded({ extended: false }) is qs at depth 0: an empty name and "__proto__" are dropped
// INSPECT

const express = require("express");
const { fetchTest } = require("../../helpers.js");

const app = express();
app.use(express.urlencoded({ extended: false }));

app.post("/test", (req, res) => {
    res.json({ keys: Object.keys(req.body), body: req.body });
});

app.listen(13333, async () => {
    console.log("Server is running on port 13333");

    const bodies = [
        "=v&a=1",
        "__proto__=x&a=1",
        "%5F_proto__=x&a=1",
        "=",
        "==&a=1",
        "a=1&=2&a=3",
        "a=%41%ZZ",
        // a "]=" after the first "=" can end the name, and brackets are decoded also next to a broken escape
        "a[]=1&a%5B%5D=2",
        "x=a]=b&y=1",
        "a[>=]=23",
        "a%5b>=%5d=23",
        "x=a%5D=b",
        "x=a%5D=b]=c",
        "%%5d=1&a=%ZZ%5b",
        // a name all in brackets loses them
        "[a]=1&b=2",
        "%5Ba%5D=1&%5B%5D=2",
        "[a=1",
        "token=abc=="
    ];
    for (const body of bodies) {
        const res = await fetchTest("http://localhost:13333/test", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body
        });
        console.log(body, res.status, await res.text());
    }

    process.exit(0);
});
