// npx fulmine verify and npx fulmine explain, driven as a user drives them.
//
// Both are commands whose whole product is what they print, so these read the output. verify is
// run against fixtures rather than against this machine: what it says about Alpine has to be
// testable from a machine that is not Alpine.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const cli = path.join(__dirname, "../../src/cli.js");

/**
 * @param {string[]} args
 * @param {string} [npm] the version that starts it, since verify answers for that one
 * @param {string} [userconfig] the user's own .npmrc, none by default
 * @returns {{code: number, out: string}}
 */
function run(args, npm = "", userconfig = path.join(os.tmpdir(), "fulmine-no-such-npmrc")) {
    const env = {
        ...process.env,
        npm_config_user_agent: npm && `npm/${npm} node/v26.0.0 linux x64`,
        npm_config_userconfig: userconfig
    };
    try {
        return { code: 0, out: execFileSync(process.execPath, [cli, ...args], { encoding: "utf8", env }) };
    } catch (err) {
        const failure = /** @type {any} */ (err);
        return { code: failure.status ?? 1, out: `${failure.stdout ?? ""}${failure.stderr ?? ""}` };
    }
}

/**
 * @param {Record<string, string>} files
 * @returns {string} the directory holding them
 */
function fixture(files) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fulmine-cli-"));
    for (const [name, content] of Object.entries(files)) {
        fs.writeFileSync(path.join(dir, name), content);
    }
    test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

test("verify passes on a project with nothing in the way", () => {
    const dir = fixture({ "package.json": JSON.stringify({ dependencies: { helmet: "^8" } }) });
    const { code, out } = run(["verify", dir]);
    assert.strictEqual(code, 0);
    assert.match(out, /Node \d+\.\d+\.\d+/);
    assert.match(out, /µWebSockets\.js binary for/);
    assert.match(out, /Nothing in the way/);
});

test("verify fails on a musl base image, and says what to use instead", () => {
    const dir = fixture({ Dockerfile: "FROM node:20-alpine AS build\nRUN npm ci\n" });
    const { code, out } = run(["verify", dir]);
    assert.strictEqual(code, 1, "a base image that cannot run it is a failure");
    assert.match(out, /NO {4}Dockerfile: node:20-alpine/);
    assert.match(out, /musl, and there is no musl build/);
    assert.match(out, /node:22-trixie-slim/);
    assert.match(out, /1 thing\(s\) stop this from running/);
});

test("verify fails on a node older than the package needs", () => {
    const dir = fixture({ "Dockerfile.web": "FROM node:18-bookworm-slim\n" });
    const { code, out } = run(["verify", dir]);
    assert.strictEqual(code, 1);
    assert.match(out, /NO {4}Dockerfile\.web: node:18-bookworm-slim/);
    assert.match(out, /needs node 22 or newer/);
});

test("verify accepts a glibc image", () => {
    const dir = fixture({ Dockerfile: "FROM node:22-trixie-slim\n" });
    const { code, out } = run(["verify", dir]);
    assert.strictEqual(code, 0);
    assert.match(out, /ok {4}Dockerfile: node:22-trixie-slim/);
});

test("a dependency that needs a different API is a note, not a failure", () => {
    const dir = fixture({ "package.json": JSON.stringify({ dependencies: { "socket.io": "^4", ws: "^8" } }) });
    const { code, out } = run(["verify", dir]);
    assert.strictEqual(code, 0, "it runs; it just needs a different call");
    assert.match(out, /note {2}socket\.io needs a different API here/);
    assert.match(out, /io\.attachApp\(app\.uwsApp\)/);
    assert.match(out, /note {2}ws needs a different API here/);
    // the two and the one about npm 12
    assert.match(out, /3 thing\(s\) worth reading/);
});

/** An application with one of each shape explain has something to say about. */
const APP = `
const express = require(${JSON.stringify(path.join(__dirname, "../../src/index.js"))});
const app = express();
function logger(req, res, next) { console.log(req.url); next(); }
app.use(logger);
app.get("/health", (req, res) => res.send("ok"));
app.get("/api/items/:id", (req, res) => res.json({ id: req.params.id }));
app.get(/^\\/legacy$/, (req, res) => res.send("legacy"));
app.listen(0);
`;

test("explain prints the plan for one route", () => {
    const dir = fixture({ "app.js": APP });
    const { code, out } = run(["explain", "/api/items/:id", path.join(dir, "app.js")]);
    assert.strictEqual(code, 0);
    assert.match(out, /GET \/api\/items\/:id/);
    assert.match(out, /route {6}native/);
    assert.match(out, /headers {4}(not )?copied/);
    assert.match(out, /query {6}/);
    assert.match(out, /chain {6}1 layer\(s\), 1 mounted layer\(s\) in front of it/);
    assert.match(out, /body {7}read for POST, PUT, PATCH and QUERY/);
});

test("explain names the method when asked to", () => {
    const dir = fixture({ "app.js": APP });
    const { code, out } = run(["explain", "GET /health", path.join(dir, "app.js")]);
    assert.strictEqual(code, 0);
    assert.match(out, /GET \/health/);
    assert.ok(!out.includes("/api/items"), "and explains only that one");
});

test("explain covers a prefix", () => {
    const dir = fixture({ "app.js": APP });
    const { out } = run(["explain", "/api*", path.join(dir, "app.js")]);
    assert.match(out, /GET \/api\/items\/:id/);
});

test("explain refuses a route that is not there", () => {
    const dir = fixture({ "app.js": APP });
    const { code, out } = run(["explain", "/nope", path.join(dir, "app.js")]);
    assert.strictEqual(code, 1);
    assert.match(out, /No route is registered as "\/nope"/);
});

test("explain says what to type when given nothing", () => {
    const { code, out } = run(["explain"]);
    assert.strictEqual(code, 1);
    assert.match(out, /Name the route to explain/);
});

test("the usage text lists every command", () => {
    const { out } = run([]);
    for (const command of ["migrate", "profile", "explain", "verify", "differences", "create", "pnpm", "npm"]) {
        assert.match(out, new RegExp(`\\b${command}\\b`), command);
    }
});

// what pnpm 10.25, 10.34 and 11.29 do was measured, on these same files
test("verify fails under pnpm 11, whose default refuses a git dependency of a dependency, not under pnpm 10", () => {
    const on = (packageManager, files = {}) =>
        run(["verify", fixture({ "package.json": JSON.stringify({ packageManager }), ...files })]);
    const refused = on("pnpm@11.29.1");
    assert.strictEqual(refused.code, 1, "an install that fails stops everything after it");
    assert.match(refused.out, /NO {4}pnpm \(the packageManager field says pnpm\) will refuse to install this/);
    assert.match(refused.out, /ERR_PNPM_EXOTIC_SUBDEP/);
    assert.match(refused.out, /npx fulmine.js pnpm/);

    const ten = on("pnpm@10.34.10");
    assert.strictEqual(ten.code, 0);
    assert.match(ten.out, /ok {4}pnpm 10\.34 installs a git dependency of a dependency/);

    const setting = { "pnpm-workspace.yaml": "blockExoticSubdeps: true\n" };
    assert.strictEqual(on("pnpm@10.34.10", setting).code, 1, "10.26 and later refuse it when the project asks to");
    assert.strictEqual(on("pnpm@10.34.10", { ".npmrc": "block-exotic-subdeps=true\n" }).code, 1);
    assert.strictEqual(on("pnpm@10.25.0", setting).code, 0, "10.25 does not know the setting");

    const unsaid = run(["verify", fixture({ "package.json": "{}", "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" })]);
    assert.strictEqual(unsaid.code, 0, "which pnpm it is, nobody says");
    assert.match(unsaid.out, /note {2}pnpm 11 will refuse to install this, pnpm 10 does not/);
});

test("verify reads the overrides where that pnpm reads them, and says which ones pnpm 10 does not see", () => {
    const { UWS_SPEC } = require("../../src/adopt.js");
    const drop = { "fulmine.js>uWebSockets.js": "-" };
    const ms = { ms: "2.1.3" };
    const on = (version, pkg, workspace) =>
        run([
            "verify",
            fixture({
                "package.json": JSON.stringify({
                    packageManager: `pnpm@${version}`,
                    dependencies: { "uWebSockets.js": UWS_SPEC },
                    ...pkg
                }),
                "pnpm-workspace.yaml": workspace
            })
        ]);
    const recipe = 'blockExoticSubdeps: true\noverrides:\n  "fulmine.js>uWebSockets.js": "-"\n';
    const unread = /note {2}pnpm 10 does not read this override of pnpm-workspace\.yaml: (.*)/;

    for (const own of [{ pnpm: { overrides: ms } }, { resolutions: ms }]) {
        const hidden = on("10.34.10", own, recipe);
        assert.strictEqual(hidden.code, 1, "pnpm 10 does not see the drop, and refuses");
        assert.strictEqual(hidden.out.match(unread)?.[1], "fulmine.js>uWebSockets.js");
        const eleven = on("11.29.1", own, recipe);
        assert.strictEqual(eleven.code, 0, "pnpm 11 reads only the workspace file");
        assert.doesNotMatch(eleven.out, unread);
    }
    for (const own of [{ pnpm: { overrides: { ...ms, ...drop } } }, { resolutions: drop }]) {
        const both = on("10.34.10", own, recipe);
        assert.strictEqual(both.code, 0);
        assert.doesNotMatch(both.out, unread);
    }
    assert.strictEqual(on("11.29.1", { pnpm: { overrides: drop } }, "").code, 1, "pnpm 11 ignores package.json");

    // the override of express, that would leave Express running without a word
    const express = 'overrides:\n  express: "npm:fulmine.js@^5"\n';
    const silent = on("10.34.10", { resolutions: ms }, express);
    assert.strictEqual(silent.out.match(unread)?.[1], "express");
    assert.strictEqual(silent.code, 0, "the application starts, on Express");
    assert.doesNotMatch(on("10.34.10", {}, express).out, unread);
    assert.doesNotMatch(on("10.34.10", { resolutions: ms }, "overrides:\n  express: 5.1.0\n").out, unread);
});

test("verify accepts the two lines `npx fulmine.js pnpm` writes, and notices a pin that differs", () => {
    const { UWS_SPEC } = require("../../src/adopt.js");
    const override = 'overrides:\n  "fulmine.js>uWebSockets.js": "-"\n';
    const fixed = fixture({
        "package.json": JSON.stringify({ dependencies: { "uWebSockets.js": UWS_SPEC } }),
        "pnpm-lock.yaml": "",
        "pnpm-workspace.yaml": override
    });
    assert.match(
        run(["verify", fixed]).out,
        /ok {4}pnpm, with µWebSockets.js as the project's own dependency at the pin/
    );

    const stale = fixture({
        "package.json": JSON.stringify({
            dependencies: { "uWebSockets.js": "github:uNetworking/uWebSockets.js#v20.60.0" }
        }),
        "pnpm-lock.yaml": "",
        "pnpm-workspace.yaml": override
    });
    const noted = run(["verify", stale]);
    assert.strictEqual(noted.code, 0, "an older pin installs, it is a note");
    assert.match(noted.out, /note {2}pnpm, with µWebSockets.js as the project's own dependency at github:.*v20.60.0/);

    const dropped = fixture({ "package.json": "{}", "pnpm-lock.yaml": "", "pnpm-workspace.yaml": override });
    const refused = run(["verify", dropped]);
    assert.strictEqual(refused.code, 1, "the override alone leaves nothing to install it");
    assert.match(refused.out, /NO {4}pnpm-workspace.yaml drops µWebSockets.js/);
});

test("verify accepts pnpm when the setting is off, the version is older, or µWebSockets.js comes from a registry", () => {
    const off = fixture({
        "package.json": "{}",
        "pnpm-lock.yaml": "",
        "pnpm-workspace.yaml": "packages:\n  - apps/*\nblockExoticSubdeps: false\n"
    });
    assert.match(run(["verify", off]).out, /ok {4}pnpm, with blockExoticSubdeps off/);

    const older = fixture({ "package.json": JSON.stringify({ packageManager: "pnpm@10.20.0" }) });
    assert.match(run(["verify", older]).out, /ok {4}pnpm 10\.20 installs a git dependency of a dependency/);

    const registry = fixture({
        "package.json": JSON.stringify({ packageManager: "pnpm@11.0.0" }),
        "pnpm-workspace.yaml": "overrides:\n  uWebSockets.js: 20.69.0\n"
    });
    assert.match(run(["verify", registry]).out, /ok {4}pnpm, with µWebSockets\.js overridden to 20\.69\.0/);
});

test("verify fails under npm 12, whose default refuses git dependencies, and says so before it", () => {
    const dir = fixture({ "package.json": "{}" });
    const refused = run(["verify", dir], "12.2.3");
    assert.strictEqual(refused.code, 1, "an install that fails stops everything after it");
    assert.match(refused.out, /NO {4}npm 12 will refuse to install this/);
    assert.match(refused.out, /EALLOWGIT/);
    assert.match(refused.out, /npx --allow-git=all fulmine\.js npm/);

    const older = run(["verify", dir], "11.21.3");
    assert.strictEqual(older.code, 0, "npm 11 installs it");
    assert.match(older.out, /note {2}npm 12 will refuse to install this/);

    // what the project declares comes before what started this
    const declared = fixture({ "package.json": JSON.stringify({ packageManager: "npm@12.0.2" }) });
    assert.strictEqual(run(["verify", declared], "11.21.3").code, 1);
});

test("verify accepts what `npx fulmine.js npm` writes, and names the npm 11 that refuses it anyway", () => {
    const dir = fixture({ "package.json": "{}" });
    assert.strictEqual(run(["npm", dir]).code, 0);
    const fixed = run(["verify", dir], "12.2.3");
    assert.strictEqual(fixed.code, 0, fixed.out);
    assert.match(fixed.out, /ok {4}npm, with µWebSockets\.js as the project's own dependency at the pin/);

    for (const version of ["11.9.0", "11.12.1"]) {
        const broken = run(["verify", dir], version);
        assert.strictEqual(broken.code, 1, version);
        assert.match(broken.out, /a bug of npm 11\.9 to 11\.12/);
    }
    for (const version of ["11.8.0", "11.13.0"]) {
        assert.strictEqual(run(["verify", dir], version).code, 0, version);
    }

    const stale = fixture({
        "package.json": JSON.stringify({
            dependencies: { "uWebSockets.js": "github:uNetworking/uWebSockets.js#v20.60.0" }
        }),
        ".npmrc": "allow-git=root\n"
    });
    const noted = run(["verify", stale], "12.2.3");
    assert.strictEqual(noted.code, 0, "an older pin installs, it is a note");
    assert.match(noted.out, /note {2}npm, with µWebSockets.js as the project's own dependency at github:.*v20.60.0/);
});

test("verify reads the npm policy from the project, then from the user, and a registry needs neither", () => {
    const rootOnly = fixture({ "package.json": "{}", ".npmrc": "allow-git=root\n" });
    const unnamed = run(["verify", rootOnly], "12.2.3");
    assert.strictEqual(unnamed.code, 1);
    assert.match(unnamed.out, /package\.json does not name µWebSockets\.js/);

    const user = fixture({ ".npmrc": "allow-git=all\n" });
    const plain = fixture({ "package.json": "{}" });
    assert.match(run(["verify", plain], "12.2.3", path.join(user, ".npmrc")).out, /ok {4}npm, with allow-git=all/);

    const off = fixture({ "package.json": "{}", ".npmrc": "allow-git=none\n" });
    assert.strictEqual(run(["verify", off], "11.21.3", path.join(user, ".npmrc")).code, 1, "the project's comes first");

    const registry = fixture({ "package.json": JSON.stringify({ overrides: { "uWebSockets.js": "20.72.0" } }) });
    assert.match(run(["verify", registry], "12.2.3").out, /ok {4}npm, with µWebSockets\.js overridden to 20\.72\.0/);
});
