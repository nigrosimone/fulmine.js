// must read writableEnded false when the client goes before the answer
// INSPECT
//
// `res.on("close", () => { if (!res.writableEnded) cancel(); })` is how an application stops the work
// nobody waits for any more. Here an abort left writableEnded and writableFinished true, so the
// listener ran and cancelled nothing, and pipeline() called back as if the client got the whole answer.
// NODE: Deno's node:http answers this differently from node's, and Express on Deno with it

const express = require("express");
const net = require("net");
const { pipeline, finished, Readable } = require("stream");

const app = express();
app.set("etag", false);

/** @type {Record<string, string[]>} */
const seen = {};

/** Records what the response says in its own 'close', and what the usual check would decide. */
function watch(name, res) {
    seen[name] = [];
    res.on("close", () => {
        seen[name].push(`close ended=${res.writableEnded} finished=${res.writableFinished}`);
        seen[name].push(res.writableEnded ? "nothing to cancel" : "cancel");
    });
}

app.get("/answered", (req, res) => {
    watch("answered", res);
    setTimeout(() => res.send("ok"), 20);
});

app.get("/waiting", (req, res) => watch("waiting", res));

app.post("/parsed", express.json(), (req, res) => watch("parsed", res));

app.get("/head-out", (req, res) => {
    watch("head-out", res);
    res.write("first");
});

app.get("/destroyed", (req, res) => {
    watch("destroyed", res);
    setTimeout(() => res.destroy(), 20);
});

// in the handler's own tick, where nothing is listening to µWS yet
app.get("/destroyed-sync", (req, res) => {
    watch("destroyed-sync", res);
    res.destroy();
    seen["destroyed-sync"].push(`after destroy ended=${res.writableEnded}`);
});

// end() called and the client gone before the bytes: it was answered, there is nothing to cancel.
// On Linux they wait for a drain, Windows takes them all at once, so only what is true on both
app.get("/ended-not-sent", (req, res) => {
    res.on("close", () => (seen["ended-not-sent"][1] = `close ended=${res.writableEnded}`));
    seen["ended-not-sent"] = [];
    res.write(Buffer.alloc(32 * 1024 * 1024));
    res.end("last");
    seen["ended-not-sent"][0] = `after end ended=${res.writableEnded}`;
});

app.get("/pipeline", (req, res) => {
    seen.pipeline = [];
    const source = new Readable({ read() {} });
    source.push("first");
    pipeline(source, res, (err) => seen.pipeline.push(`pipeline ${err ? err.code : "ok"}`));
});

app.get("/finished", (req, res) => {
    seen.finished = [];
    finished(res, (err) => seen.finished.push(`finished ${err ? err.code : "ok"}`));
});

/** Sends the request on a socket of its own and drops it a little later. */
function askAndHangUp(name, method = "GET", body = "", read = true) {
    return new Promise((resolve) => {
        const socket = net.connect(13765, "127.0.0.1", () =>
            socket.write(
                `${method} /${name} HTTP/1.1\r\nHost: localhost\r\n` +
                    (body ? `Content-Type: application/json\r\nContent-Length: ${body.length}\r\n` : "") +
                    `\r\n${body}`
            )
        );
        socket.on("error", () => {});
        if (read) socket.resume();
        setTimeout(() => socket.destroy(), 150);
        setTimeout(resolve, 400);
    });
}

app.listen(13765, async () => {
    console.log("Server is running on port 13765");

    for (const name of ["answered", "waiting", "head-out", "destroyed", "destroyed-sync", "pipeline", "finished"]) {
        await askAndHangUp(name);
        console.log(name, JSON.stringify(seen[name]));
    }
    await askAndHangUp("parsed", "POST", '{"a":1}');
    console.log("parsed", JSON.stringify(seen.parsed));
    await askAndHangUp("ended-not-sent", "GET", "", false);
    console.log("ended-not-sent", JSON.stringify(seen["ended-not-sent"]));

    process.exit(0);
});
