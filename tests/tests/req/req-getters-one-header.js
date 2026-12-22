// the getters that read one header answer as if they read req.headers: repeats folded, headers assigned or emptied

const net = require("net");
const express = require("express");

const HEADERS = [
    ["Host", "one.example.com:81"],
    ["X-Forwarded-Host", "a.first.com, b.com"],
    ["X-Forwarded-Host", "c.com"],
    ["X-Forwarded-Proto", "https"],
    ["X-Forwarded-Proto", "http"],
    ["X-Forwarded-For", "10.0.0.1"],
    ["X-Forwarded-For", "10.0.0.2, 10.0.0.3"],
    ["X-Requested-With", "XMLHttpRequest"],
    ["Range", "bytes=0-4"],
    ["Accept", "text/html;q=0.5"],
    ["Accept", "application/json"],
    ["Accept-Charset", "utf-8"],
    ["Accept-Encoding", "gzip;q=0.5"],
    ["Accept-Encoding", "br"],
    ["Accept-Language", "it"],
    ["Content-Type", "application/json"],
    ["Content-Type", "text/html"],
    ["If-None-Match", '"a"'],
    ["If-None-Match", '"b"'],
    ["Content-Length", "2"]
];

// raw socket, because fetch folds the repeats itself
function send(path) {
    return new Promise((resolve) => {
        const client = net.connect(13333, "localhost", () => {
            const lines = HEADERS.map(([name, value]) => `${name}: ${value}\r\n`).join("");
            client.write(`QUERY ${path} HTTP/1.1\r\nConnection: close\r\n${lines}\r\n{}`);
        });
        let data = "";
        client.on("data", (chunk) => (data += chunk));
        client.on("close", () => resolve(data.split("\r\n")[0]));
    });
}

const app = express();

app.use((req, res, next) => {
    if (req.path.endsWith("/assigned")) {
        req.headers = { host: "assigned.org", accept: "text/plain", "x-forwarded-proto": "http", range: "bytes=1-2" };
    } else if (req.path.endsWith("/changed")) {
        req.headers.accept = "image/png";
        delete req.headers["x-requested-with"];
    } else if (req.path.endsWith("/undefined")) {
        req.headers = undefined;
    }
    next();
});

function print(req, res) {
    const read = {
        host: req.host,
        hostname: req.hostname,
        subdomains: req.subdomains,
        protocol: req.protocol,
        secure: req.secure,
        ips: req.ips,
        xhr: req.xhr,
        range: req.range(10),
        accepts: req.accepts(["html", "json", "png", "text"]),
        all: req.accepts(),
        charsets: req.acceptsCharsets("utf-8", "latin1"),
        encodings: req.acceptsEncodings("gzip", "br"),
        languages: req.acceptsLanguages("en", "it"),
        is: [req.is("json"), req.is(["html", "json"]), req.is("html", "text/*")]
    };
    res.set("ETag", '"b"');
    read.fresh = req.fresh;
    console.log(req.originalUrl, JSON.stringify(read));
    res.end();
}

const trusting = express();
trusting.set("trust proxy", true);
trusting.use(print);
app.use("/trust", trusting);
app.use(print);

app.listen(13333, async () => {
    for (const mount of ["", "/trust"]) {
        for (const path of ["/plain", "/assigned", "/changed", "/undefined"]) {
            console.log(await send(mount + path));
        }
    }
    process.exit(0);
});
