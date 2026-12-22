// the extended parser answers what qs answers, including the shapes the shortcut used to guess at
// INSPECT
//
// The extended parser sends short queries with no bracket to a faster parser, which is
// only sound where the two agree. They disagree on two shapes: an empty name, which fast parsing
// keeps as a pair and qs drops, and "__proto__", which qs never lets through. Both go the slow way
// now. The same function parses an extended urlencoded body, so that is checked here too.
// Found by fuzzing query strings against express.

const express = require("express");
const { fetchTest } = require("../../helpers.js");

const app = express();
app.set("etag", false);
app.set("query parser", "extended");

app.get("/q", (req, res) => res.json(req.query));
app.post("/b", express.urlencoded({ extended: true }), (req, res) => res.json(req.body));

app.listen(13333, async () => {
    console.log("Server is running on port 13333");

    const shapes = [
        "",
        "=",
        "=v",
        "a=1&=2",
        "==",
        "&=1",
        "a=1",
        "a=1&a=2",
        "a[]=1&a[]=2",
        // qs keeps an array to 20 entries for a query, then makes it an object
        "a&".repeat(19) + "a",
        "a&".repeat(20) + "a",
        "a=%41%ZZ",
        "a[b][c]=1",
        // an escaped bracket is a bracket in either case
        "a%5Bb%5D=1",
        "a%5bb%5d=1",
        "a%5bb%5D[c]=1",
        // a dot is a character like the others, in a name and in a value
        "v=1.5&mail=a.b@c.it",
        "a.b=1&a.c=2&.=3&a.=4&.a=5",
        "a%2Eb=1&a%2eb=2",
        "a.b[c.d]=1&a[b].c=2",
        "__proto__.x=1&a.__proto__=2",
        // a "]" with no "[" still ends the name, and one after a broken escape is still read
        "x=a]=b",
        "x]=1&y=2",
        "%%5d=1",
        "x%5D=1",
        // the names that live on Object.prototype: express asks qs to keep them, and req.query has
        // no prototype for them to reach
        "constructor=1",
        "toString=1",
        "valueOf[x]=1",
        "hasOwnProperty=2",
        "a[constructor]=1",
        // except this one, which qs drops whatever it is asked
        "__proto__=1",
        "__proto__[z]=1",
        "a[__proto__][z]=1"
    ];

    for (const shape of shapes) {
        const query = await fetchTest(`http://localhost:13333/q?${shape}`);
        console.log("query", JSON.stringify(shape), query.status, await query.text());

        const body = await fetchTest("http://localhost:13333/b", {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: shape
        });
        console.log("body ", JSON.stringify(shape), body.status, await body.text());
    }

    process.exit(0);
});
