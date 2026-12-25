// npx fulmine override and npx fulmine angular, driven as a user drives them.
//
// Both edit a config file in somebody's project, so what matters as much as the line they add is
// what they refuse to touch: a substitution already pointing somewhere else, a file that is not
// valid JSON, an angular.json with no server build in it. Each of those has a case here.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const cli = path.join(__dirname, "../../src/cli.js");
const { version } = require("../../package.json");
const MAJOR = version.split(".")[0];
const WANTED = `npm:fulmine.js@^${MAJOR}`;

/**
 * @param {string[]} args
 * @returns {{code: number, out: string}}
 */
function run(args) {
    try {
        return { code: 0, out: execFileSync(process.execPath, [cli, ...args], { encoding: "utf8" }) };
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
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fulmine-adopt-"));
    for (const [name, content] of Object.entries(files)) {
        fs.writeFileSync(path.join(dir, name), content);
    }
    test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

/** @param {string} dir @param {string} name @returns {any} */
function readJson(dir, name) {
    return JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
}

test("override writes npm's overrides when there is a package-lock", () => {
    const dir = fixture({
        "package.json": JSON.stringify({ name: "demo" }, null, 2) + "\n",
        "package-lock.json": "{}"
    });
    const { code, out } = run(["override", dir]);
    assert.strictEqual(code, 0);
    assert.match(out, /npm, because package-lock\.json is here/);
    assert.deepStrictEqual(readJson(dir, "package.json").overrides, { express: WANTED });
    // with the lockfile left there npm installs express again
    assert.match(out, /rm -rf node_modules package-lock\.json && npm install/);
});

test("override writes pnpm-workspace.yaml for pnpm, which pnpm 11 reads and package.json it does not", () => {
    const pnpm = fixture({
        "package.json": "{}\n",
        "pnpm-lock.yaml": "",
        "pnpm-workspace.yaml": "packages:\n  - apps/*\n"
    });
    const { code, out } = run(["override", pnpm]);
    assert.strictEqual(code, 0, out);
    assert.strictEqual(
        fs.readFileSync(path.join(pnpm, "pnpm-workspace.yaml"), "utf8"),
        `packages:\n  - apps/*\n\noverrides:\n  "express": "${WANTED}"\n`
    );
    assert.strictEqual(fs.readFileSync(path.join(pnpm, "package.json"), "utf8"), "{}\n");
    assert.match(out, /npx fulmine\.js pnpm/);
    assert.match(out, /rm -rf node_modules && pnpm install/);
    assert.match(run(["override", pnpm]).out, /already says npm:fulmine\.js/);
});

// pnpm 10 ignores the workspace overrides as soon as package.json has any, pnpm 11 reads only them
test("override writes both files for pnpm when package.json has overrides or resolutions of its own", () => {
    for (const own of [{ pnpm: { overrides: { ms: "2.1.3" } } }, { resolutions: { ms: "2.1.3" } }]) {
        const dir = fixture({ "package.json": JSON.stringify(own) + "\n", "pnpm-lock.yaml": "" });
        const { code, out } = run(["override", dir]);
        assert.strictEqual(code, 0, out);
        assert.strictEqual(readJson(dir, "package.json").pnpm.overrides.express, WANTED);
        assert.match(fs.readFileSync(path.join(dir, "pnpm-workspace.yaml"), "utf8"), /"express": "npm:fulmine\.js/);
        assert.match(out, /pnpm 10 then reads only those/);
        assert.match(run(["override", dir]).out, /nothing to change/);
    }
});

test("override finds the half that is missing for pnpm, and somebody else's express in package.json", () => {
    const half = fixture({
        "package.json": JSON.stringify({ pnpm: { overrides: { ms: "2.1.3" } } }) + "\n",
        "pnpm-lock.yaml": "",
        "pnpm-workspace.yaml": `overrides:\n  "express": "${WANTED}"\n`
    });
    const { code, out } = run(["override", half]);
    assert.strictEqual(code, 0, out);
    assert.doesNotMatch(out, /added to pnpm-workspace/);
    assert.deepStrictEqual(readJson(half, "package.json").pnpm.overrides, { ms: "2.1.3", express: WANTED });

    const theirs = fixture({
        "package.json": JSON.stringify({ resolutions: { express: "^5.1.0" } }) + "\n",
        "pnpm-lock.yaml": ""
    });
    const refused = run(["override", theirs]);
    assert.strictEqual(refused.code, 1);
    assert.match(refused.out, /which is not this package/);
    assert.strictEqual(fs.existsSync(path.join(theirs, "pnpm-workspace.yaml")), false);
});

test("override writes resolutions for yarn", () => {
    const yarn = fixture({ "package.json": "{}\n", "yarn.lock": "" });
    assert.strictEqual(run(["override", yarn]).code, 0);
    assert.deepStrictEqual(readJson(yarn, "package.json").resolutions, { express: WANTED });
});

test("override believes the packageManager field over any lockfile lying around", () => {
    const dir = fixture({
        "package.json": JSON.stringify({ packageManager: "pnpm@9.0.0" }) + "\n",
        "package-lock.json": "{}"
    });
    const { out } = run(["override", dir]);
    assert.match(out, /pnpm, because the packageManager field says pnpm/);
    assert.match(fs.readFileSync(path.join(dir, "pnpm-workspace.yaml"), "utf8"), /"express": "npm:fulmine\.js/);
});

test("override keeps the indentation the file already used", () => {
    const dir = fixture({ "package.json": '{\n\t"name": "demo"\n}\n' });
    run(["override", dir]);
    assert.match(fs.readFileSync(path.join(dir, "package.json"), "utf8"), /\n\t"resolutions|\n\t"overrides/);
});

test("override changes nothing on --dry-run", () => {
    const before = JSON.stringify({ name: "demo" }) + "\n";
    const dir = fixture({ "package.json": before });
    const { code, out } = run(["override", dir, "--dry-run"]);
    assert.strictEqual(code, 0);
    assert.match(out, /would add to package\.json/);
    assert.strictEqual(fs.readFileSync(path.join(dir, "package.json"), "utf8"), before);
});

test("override says there is nothing to do when it is already there", () => {
    const dir = fixture({ "package.json": JSON.stringify({ overrides: { express: WANTED } }) + "\n" });
    const { code, out } = run(["override", dir]);
    assert.strictEqual(code, 0);
    assert.match(out, /already says npm:fulmine\.js/);
});

test("override refuses to overwrite somebody else's substitution", () => {
    const dir = fixture({ "package.json": JSON.stringify({ overrides: { express: "^5.1.0" } }) + "\n" });
    const { code, out } = run(["override", dir]);
    assert.strictEqual(code, 1);
    assert.match(out, /which is not this package/);
    assert.deepStrictEqual(readJson(dir, "package.json").overrides, { express: "^5.1.0" });
});

test("override writes npm's overrides for bun, which reads that key, and says what bun serves without", () => {
    const dir = fixture({ "package.json": "{}\n", "bun.lock": "" });
    const { code, out } = run(["override", dir]);
    assert.strictEqual(code, 0, out);
    assert.deepStrictEqual(readJson(dir, "package.json").overrides, { express: WANTED });
    assert.match(out, /bun why fulmine\.js/);
    assert.match(out, /through bun's node:http/);
});

test("pnpm overrides are read from the block alone, quoted or bare, in the indentation it already has", () => {
    const { pnpmOverride, withPnpmOverride } = require("../../src/adopt.js");
    assert.strictEqual(pnpmOverride("overrides:\n  express: 'npm:fulmine.js@^5'\n", "express"), "npm:fulmine.js@^5");
    assert.strictEqual(pnpmOverride('catalog:\n  express: "^5"\n', "express"), undefined);
    assert.strictEqual(
        withPnpmOverride('overrides:\n    "left-pad": "1.3.0"\n', "express", "^5"),
        'overrides:\n    "express": "^5"\n    "left-pad": "1.3.0"\n'
    );
});

test("override says which file it could not read, and throws no parser error", () => {
    const dir = fixture({ "package.json": "{ not json" });
    const { code, out } = run(["override", dir]);
    assert.strictEqual(code, 1);
    assert.match(out, /is not valid JSON and was left alone/);
});

test("override reports a directory with no package.json in it", () => {
    const dir = fixture({});
    const { code, out } = run(["override", dir]);
    assert.strictEqual(code, 1);
    assert.match(out, /no package\.json in/);
});

const SSR_CONFIG = {
    projects: {
        demo: {
            architect: {
                build: { options: { browser: "src/main.ts", ssr: { entry: "src/server.ts" } } }
            }
        },
        widget: { architect: { build: { options: { browser: "src/main.ts" } } } }
    }
};

test("angular declares both names external in the server build and leaves the browser one alone", () => {
    const dir = fixture({ "angular.json": JSON.stringify(SSR_CONFIG, null, 2) + "\n" });
    const { code, out } = run(["angular", dir]);
    assert.strictEqual(code, 0);
    assert.match(out, /demo: declared fulmine\.js and uWebSockets\.js external/);
    const config = readJson(dir, "angular.json");
    assert.deepStrictEqual(config.projects.demo.architect.build.options.externalDependencies, [
        "fulmine.js",
        "uWebSockets.js"
    ]);
    assert.strictEqual(config.projects.widget.architect.build.options.externalDependencies, undefined);
});

test("angular keeps what was already declared external", () => {
    const config = JSON.parse(JSON.stringify(SSR_CONFIG));
    config.projects.demo.architect.build.options.externalDependencies = ["sharp"];
    const dir = fixture({ "angular.json": JSON.stringify(config, null, 2) + "\n" });
    run(["angular", dir]);
    assert.deepStrictEqual(readJson(dir, "angular.json").projects.demo.architect.build.options.externalDependencies, [
        "sharp",
        "fulmine.js",
        "uWebSockets.js"
    ]);
});

test("angular is idempotent", () => {
    const dir = fixture({ "angular.json": JSON.stringify(SSR_CONFIG, null, 2) + "\n" });
    run(["angular", dir]);
    const { code, out } = run(["angular", dir]);
    assert.strictEqual(code, 0);
    assert.match(out, /already external, nothing to change/);
});

test("angular reads the newer targets key as well as architect", () => {
    const dir = fixture({
        "angular.json":
            JSON.stringify({ projects: { demo: { targets: { build: { options: { outputMode: "server" } } } } } }) + "\n"
    });
    assert.strictEqual(run(["angular", dir]).code, 0);
    assert.deepStrictEqual(readJson(dir, "angular.json").projects.demo.targets.build.options.externalDependencies, [
        "fulmine.js",
        "uWebSockets.js"
    ]);
});

test("angular changes nothing on --dry-run", () => {
    const before = JSON.stringify(SSR_CONFIG, null, 2) + "\n";
    const dir = fixture({ "angular.json": before });
    const { code, out } = run(["angular", dir, "--dry-run"]);
    assert.strictEqual(code, 0);
    assert.match(out, /would declare/);
    assert.strictEqual(fs.readFileSync(path.join(dir, "angular.json"), "utf8"), before);
});

test("angular says so when every build target is a browser bundle", () => {
    const dir = fixture({
        "angular.json": JSON.stringify({ projects: { a: { architect: { build: { options: {} } } } } }) + "\n"
    });
    const { code, out } = run(["angular", dir]);
    assert.strictEqual(code, 1);
    assert.match(out, /no server build in angular\.json/);
});

test("angular takes the file itself as well as the directory holding it", () => {
    const dir = fixture({ "angular.json": JSON.stringify(SSR_CONFIG, null, 2) + "\n" });
    const { code, out } = run(["angular", path.join(dir, "angular.json")]);
    assert.strictEqual(code, 0);
    assert.match(out, /demo: declared/);
    assert.deepStrictEqual(readJson(dir, "angular.json").projects.demo.architect.build.options.externalDependencies, [
        "fulmine.js",
        "uWebSockets.js"
    ]);
});

test("angular reports a directory with no angular.json in it", () => {
    const dir = fixture({});
    const { code, out } = run(["angular", dir]);
    assert.strictEqual(code, 1);
    assert.match(out, /no angular\.json at/);
});

test("angular reports a path that is not there at all", () => {
    const { code, out } = run(["angular", path.join(fixture({}), "nowhere")]);
    assert.strictEqual(code, 1);
    assert.match(out, /no angular\.json at/);
});

test("the usage text names both commands", () => {
    const { out } = run([]);
    assert.match(out, /npx fulmine\.js override \[dir\]/);
    assert.match(out, /npx fulmine\.js angular \[dir\]/);
});

test("pnpm writes the direct dependency and the override, and leaves what is already there alone", () => {
    const { UWS_SPEC } = require("../../src/adopt.js");
    const dir = fixture({
        "package.json": JSON.stringify({ name: "demo", dependencies: { "fulmine.js": "^5" } }, null, 2) + "\n",
        "pnpm-workspace.yaml": "packages:\n  - apps/*\n"
    });
    const first = run(["pnpm", dir]);
    assert.strictEqual(first.code, 0, first.out);
    assert.strictEqual(readJson(dir, "package.json").dependencies["uWebSockets.js"], UWS_SPEC);
    const workspace = fs.readFileSync(path.join(dir, "pnpm-workspace.yaml"), "utf8");
    assert.strictEqual(workspace, 'packages:\n  - apps/*\n\noverrides:\n  "fulmine.js>uWebSockets.js": "-"\n');
    assert.match(first.out, /Then `pnpm install`/);

    // a second run changes nothing, and says so
    const again = run(["pnpm", dir]);
    assert.strictEqual(again.code, 0);
    assert.match(again.out, /Nothing to change/);
    assert.strictEqual(fs.readFileSync(path.join(dir, "pnpm-workspace.yaml"), "utf8"), workspace);
});

test("pnpm writes its override in package.json too when pnpm 10 reads only that one", () => {
    const dir = fixture({ "package.json": JSON.stringify({ pnpm: { overrides: { ms: "2.1.3" } } }) + "\n" });
    assert.strictEqual(run(["pnpm", dir]).code, 0);
    assert.deepStrictEqual(readJson(dir, "package.json").pnpm.overrides, {
        ms: "2.1.3",
        "fulmine.js>uWebSockets.js": "-"
    });
    assert.match(run(["pnpm", dir]).out, /Nothing to change/);
});

test("pnpm inserts under an existing overrides block, writes the file when there is none, and dry-run writes nothing", () => {
    const { withPnpmOverride } = require("../../src/adopt.js");
    assert.strictEqual(
        withPnpmOverride('overrides:\n  "left-pad": "1.3.0"\n'),
        'overrides:\n  "fulmine.js>uWebSockets.js": "-"\n  "left-pad": "1.3.0"\n'
    );
    assert.strictEqual(withPnpmOverride(""), 'overrides:\n  "fulmine.js>uWebSockets.js": "-"\n');
    assert.strictEqual(withPnpmOverride("overrides:\n  fulmine.js>uWebSockets.js: '-'\n"), undefined);

    const dir = fixture({ "package.json": "{}\n" });
    const { code, out } = run(["pnpm", dir, "--dry-run"]);
    assert.strictEqual(code, 0);
    assert.match(out, /would add to package\.json/);
    assert.match(out, /would add to pnpm-workspace\.yaml/);
    assert.strictEqual(fs.existsSync(path.join(dir, "pnpm-workspace.yaml")), false);
    assert.strictEqual(fs.readFileSync(path.join(dir, "package.json"), "utf8"), "{}\n");
});

test("npm writes the direct dependency and allow-git=root, and leaves what is already there alone", () => {
    const { UWS_SPEC } = require("../../src/adopt.js");
    const dir = fixture({
        "package.json": JSON.stringify({ name: "demo", dependencies: { "fulmine.js": "^5" } }, null, 2) + "\n",
        ".npmrc": "registry=https://registry.internal/"
    });
    const dry = run(["npm", dir, "--dry-run"]);
    assert.strictEqual(dry.code, 0, dry.out);
    assert.match(dry.out, /would add to package\.json/);
    assert.match(dry.out, /would add to \.npmrc/);
    assert.strictEqual(fs.readFileSync(path.join(dir, ".npmrc"), "utf8"), "registry=https://registry.internal/");
    assert.strictEqual(readJson(dir, "package.json").dependencies["uWebSockets.js"], undefined);

    const first = run(["npm", dir]);
    assert.strictEqual(first.code, 0, first.out);
    assert.strictEqual(readJson(dir, "package.json").dependencies["uWebSockets.js"], UWS_SPEC);
    const npmrc = fs.readFileSync(path.join(dir, ".npmrc"), "utf8");
    assert.match(npmrc, /^registry=https:\/\/registry\.internal\/\n/);
    assert.match(npmrc, /^allow-git=root$/m);

    const again = run(["npm", dir]);
    assert.strictEqual(again.code, 0);
    assert.match(again.out, /Nothing to change/);
    assert.strictEqual(fs.readFileSync(path.join(dir, ".npmrc"), "utf8"), npmrc);
});

test("npm does not overrule an .npmrc that turned git off, and needs a package.json", () => {
    const off = fixture({ "package.json": "{}\n", ".npmrc": "allow-git=none\n" });
    const { code, out } = run(["npm", off]);
    assert.strictEqual(code, 1);
    assert.match(out, /allow-git=none/);
    assert.strictEqual(fs.readFileSync(path.join(off, "package.json"), "utf8"), "{}\n");
    assert.strictEqual(fs.readFileSync(path.join(off, ".npmrc"), "utf8"), "allow-git=none\n");

    const none = run(["npm", fixture({})]);
    assert.strictEqual(none.code, 1);
    assert.match(none.out, /no package\.json/);
});

test("the git policy is the last one an .npmrc names, a comment is not one", () => {
    const { npmGitPolicy } = require("../../src/adopt.js");
    assert.strictEqual(npmGitPolicy(""), undefined);
    assert.strictEqual(npmGitPolicy("; allow-git=all\n# allow-git=all\n"), undefined);
    assert.strictEqual(npmGitPolicy("allow-git = all\r\nregistry=x\r\n"), "all");
    assert.strictEqual(npmGitPolicy("allow-git=all\nallow-git=root\n"), "root");
});
