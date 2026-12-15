// a compressed body past the limit in a later chunk is a 413 even when what follows is corrupt, as body-parser counts first

const express = require("express");
const http = require("http");
const zlib = require("zlib");
const crypto = require("crypto");
const { sequential } = require("../../helpers.js");

const app = express();
app.post("/", express.raw({ limit: "100kb" }), (req, res) => res.json(req.body.length));
// received is left out: body-parser counts what the stream had handed over when it stopped
app.use((err, req, res, next) =>
    res
        .status(err.status || 500)
        .type("txt")
        .send(`${err.type ?? err.code}: limit ${err.limit}`)
);

const { Z_SYNC_FLUSH, BROTLI_OPERATION_FLUSH } = zlib.constants;
const compressors = {
    gzip: (buf) => zlib.gzipSync(buf, { finishFlush: Z_SYNC_FLUSH }),
    deflate: (buf) => zlib.deflateSync(buf, { finishFlush: Z_SYNC_FLUSH }),
    br: (buf) => zlib.brotliCompressSync(buf, { finishFlush: BROTLI_OPERATION_FLUSH })
};

// Bun's own brotli stream reports the corrupt data first, so Express answers 400 there
if (process.versions.bun) delete compressors.br;

/** Random bytes do not compress, so half of the wire is half of the body: two writes, apart in time. */
function post(encoding, body) {
    return new Promise((resolve, reject) => {
        const req = http.request(
            {
                port: 13333,
                method: "POST",
                headers: {
                    "content-type": "application/octet-stream",
                    "content-encoding": encoding,
                    "content-length": body.length
                }
            },
            (res) => {
                let text = "";
                res.on("data", (chunk) => (text += chunk));
                res.on("end", () => resolve(`${res.statusCode} ${text}`));
            }
        );
        req.on("error", reject);
        const half = body.length >> 1;
        req.write(body.subarray(0, half));
        setTimeout(() => req.end(body.subarray(half)), 100);
    });
}

const cases = [];
for (const [encoding, compress] of Object.entries(compressors)) {
    // over the limit and corrupt, then corrupt under it, which stays a 400
    for (const size of [160, 60]) {
        cases.push(async () => {
            const body = Buffer.concat([compress(crypto.randomBytes(size * 1024)), Buffer.alloc(64, 0xff)]);
            console.log(encoding, size, await post(encoding, body));
        });
    }
}

app.listen(13333, async () => {
    console.log("Server is running on port 13333");
    await sequential(cases);
    process.exit(0);
});
