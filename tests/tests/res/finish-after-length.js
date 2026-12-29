// must emit 'finish' and call back from res.end(), not from the write() that reached the Content-Length
// INSPECT

const http = require("http");
const { pipeline, Readable } = require("stream");
const express = require("express");

const app = express();

const log = (res) => {
    const events = [];
    for (const name of ["finish", "close"]) {
        res.on(name, () => events.push(`${name} ${res.writableFinished}`));
    }
    res.on("error", (err) => events.push("error " + err.code));
    // apart, whether it comes before "finish" changes with node's version
    setTimeout(() => {
        const called = events.filter((event) => event === "callback").length;
        console.log(events.filter((event) => event !== "callback").join(", ") + `, ${called} callbacks`);
    }, 60);
    return events;
};

app.get("/callback", (req, res) => {
    const events = log(res);
    res.set("Content-Length", "3");
    res.write("abc");
    setTimeout(() => {
        events.push(`ended ${res.writableEnded} ${res.writableFinished}`);
        res.end(() => events.push("callback"));
        events.push(`ended ${res.writableEnded}`);
    }, 5);
});
app.get("/last-piece", (req, res) => {
    const events = log(res);
    res.set("Content-Length", "6");
    res.write("abc");
    setTimeout(() => res.end("def", () => events.push("callback")), 5);
});
// a write of nothing after the last byte is not a write after the end
app.get("/empty-write", (req, res) => {
    const events = log(res);
    res.set("Content-Length", "3");
    res.write("abc");
    res.write("", () => events.push("written"));
    res.end();
});
// a listener put on between the two is in time
app.get("/late-listener", (req, res) => {
    res.set("Content-Length", "3");
    res.write("abc");
    setTimeout(() => {
        log(res);
        res.end();
    }, 5);
});
app.get("/pipeline", (req, res) => {
    const events = log(res);
    res.set("Content-Length", "6");
    pipeline(Readable.from([Buffer.from("abc"), Buffer.from("def")]), res, (err) => {
        events.push("pipeline " + (err ? err.code : "done"));
    });
});
// a second end() has its callback called too, with an error or not as node's version says
app.get("/twice", (req, res) => {
    const events = log(res);
    res.end("abc", () => events.push("first"));
    res.end(() => events.push("second"));
    setTimeout(() => events.sort(), 40);
});

const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
const ask = (path) =>
    new Promise((resolve) => {
        const request = http.get({ port: 13333, path, agent }, (res) => {
            let body = "";
            res.on("data", (chunk) => (body += chunk));
            res.on("end", () => {
                console.log(path, res.statusCode, res.headers["content-length"], body);
                // the events above are printed first
                setTimeout(resolve, 120);
            });
        });
        request.on("error", (err) => {
            console.log(path, err.code);
            resolve();
        });
    });

app.listen(13333, async () => {
    for (const path of ["/callback", "/last-piece", "/empty-write", "/late-listener", "/pipeline", "/twice"]) {
        await ask(path);
    }
    process.exit(0);
});
