// What npm pack puts in the package: µWebSockets.js as its commit has it, or nothing at all.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const pkg = require("../../package.json");
const { blobId, differences } = require("../../tools/vendor-uws.js");

test("the id of a file is the one git gives it", () => {
    // git hash-object of an empty file, and of "hello\n"
    assert.strictEqual(blobId(Buffer.from("")), "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
    assert.strictEqual(blobId(Buffer.from("hello\n")), "ce013625030ba8dba906f756967f9e9ca394464a");
});

test("a file that is changed, missing or added is named", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fulmine-vendor-"));
    test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const hello = { path: "hello", sha: "ce013625030ba8dba906f756967f9e9ca394464a" };
    fs.writeFileSync(path.join(dir, "hello"), "hello\n");
    assert.deepStrictEqual(differences(dir, [hello]), []);

    fs.writeFileSync(path.join(dir, "extra"), "");
    assert.deepStrictEqual(differences(dir, [hello, { path: "gone", sha: hello.sha }]), [
        "gone is missing",
        "extra is not in the commit"
    ]);
    fs.writeFileSync(path.join(dir, "hello"), "hellO\n");
    fs.rmSync(path.join(dir, "extra"));
    assert.deepStrictEqual(differences(dir, [hello]), ["hello is not the one of the commit"]);
});

test("nobody who installs this package is asked for git", () => {
    const specs = Object.entries({ ...pkg.dependencies, ...pkg.peerDependencies });
    for (const [name, spec] of specs) assert.match(spec, /^[\^~>=]*\d/, name);
    assert.ok(pkg.devDependencies["uWebSockets.js"]);
    assert.ok(pkg.files.includes("vendor"));
    assert.strictEqual(pkg.scripts.prepack, "node tools/vendor-uws.js");
});

test("the binaries are for this package only, their path is not exported", async () => {
    const refused = { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" };
    for (const file of ["index.js", "index.mjs", "package.json", "uws_linux_x64_137.node"]) {
        const id = `fulmine.js/vendor/uWebSockets.js/${file}`;
        assert.throws(() => require(id), refused, id);
        await assert.rejects(import(id), refused, id);
    }
    // what was reachable by path still is
    assert.strictEqual(require("fulmine.js/package.json").name, "fulmine.js");
    assert.ok(require.resolve("fulmine.js/src/cli.js"));
});

test("the licenses that travel with the binaries are there", () => {
    const text = fs.readFileSync(path.join(__dirname, "../../UWS_LICENSES"), "utf8");
    for (const name of ["BoringSSL", "fiat-crypto", "lsquic", "ls-qpack", "ls-hpack", "xxHash"]) {
        assert.match(text, new RegExp(`^${name}\\b`, "m"));
    }
    assert.ok(pkg.files.includes("UWS_LICENSES"));
});
