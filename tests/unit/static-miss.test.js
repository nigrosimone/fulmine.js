// a file that is not there, under fallthrough, makes no fs error: the api routes behind
// express.static("public") pay it on every request

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const express = require("../../src/index.js");

/**
 * @param {import("node:test").TestContext} t
 * @param {import("express").Handler[]} middlewares
 * @returns {Promise<(path: string) => Promise<{status: number, text: string, thrown: string[]}>>} asks, and says which stats threw
 */
async function serve(t, middlewares) {
    const app = express();
    for (const middleware of middlewares) {
        app.use(middleware);
    }
    app.get("/api/user", (req, res) => res.send("api"));
    app.use((err, req, res, next) => res.status(err.status).send(`${err.code} ${err.syscall}`));
    await new Promise((resolve) => app.listen(0, () => resolve(undefined)));
    t.after(() => app.close());

    return async (url) => {
        const real = fs.statSync;
        /** @type {string[]} */
        const thrown = [];
        // @ts-expect-error the spy takes what the real one takes
        fs.statSync = (...args) => {
            try {
                return real(...args);
            } catch (err) {
                thrown.push(err.code);
                throw err;
            }
        };
        try {
            const res = await fetch(`http://127.0.0.1:${app.address().port}${url}`);
            return { status: res.status, text: await res.text(), thrown };
        } finally {
            fs.statSync = real;
        }
    };
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fulmine-static-miss-"));
fs.mkdirSync(path.join(dir, "empty"));
fs.writeFileSync(path.join(dir, "page.html"), "page");
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test("under fallthrough a missing file goes on without an fs error", async (t) => {
    const ask = await serve(t, [
        express.static(dir),
        express.static(dir, { extensions: ["htm", "html"] }),
        express.static(dir, { preCompressed: { cache: false } })
    ]);
    assert.deepStrictEqual(await ask("/api/user"), { status: 200, text: "api", thrown: [] });
    // the second extension is still found, after one that is not there
    assert.deepStrictEqual(await ask("/page"), { status: 200, text: "page", thrown: [] });
    // a directory with no index
    assert.deepStrictEqual((await ask("/empty/")).thrown, []);
});

test("with fallthrough: false the fs error is made and handed on", async (t) => {
    const ask = await serve(t, [express.static(dir, { fallthrough: false })]);
    assert.deepStrictEqual(await ask("/api/user"), { status: 404, text: "ENOENT stat", thrown: ["ENOENT"] });
});
