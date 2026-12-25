/*
Copyright 2026 Nigro Simone

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
*/

// The commands that edit a config file, the cases `migrate` cannot reach by rewriting a specifier:
//   override   a framework requires express in its own code, so the package manager answers it
//   angular    the esbuild server bundle cannot inline uWS's binary, two externalDependencies
//   pnpm       pnpm 11 refuses a git dependency of a dependency, the project takes it on itself
//   npm        npm 12 refuses every git dependency by default, the same and allow-git=root

"use strict";

const fs = require("fs");
const path = require("path");

const SELF = "fulmine.js";
const REPLACES = "express";

/** The major this package tracks, which is the range an override should ask for. */
const MAJOR = require("../package.json").version.split(".")[0];

const UWS = "uWebSockets.js";
/** The git spec this package pins, which is what a project taking uWS on itself has to pin too. */
const UWS_SPEC = /** @type {string} */ (require("../package.json").dependencies[UWS]);
/** The pnpm override that drops this package's own copy, so the project's direct one is the only one. */
const UWS_OVERRIDE = `${SELF}>${UWS}`;

/** What goes in .npmrc for npm 12, whose default is allow-git=none. root is what package.json itself names. */
const NPMRC = `; npm 12 refuses git dependencies by default, root allows the ones in package.json: uWebSockets.js
; npm 11.9 to 11.12 refuse those too, a bug: update npm if the install says EALLOWGIT
allow-git=root
`;

/**
 * Where each manager keeps its substitutions in package.json, and how to check it took. pnpm has
 * no keys: pnpm 11 reads overrides only from pnpm-workspace.yaml, and pnpm 10 reads them there too.
 * @type {Record<string, {keys: string[], reinstall: string, check: string}>}
 */
const MANAGERS = {
    // npm 10, 11 and 12 keep the express a package-lock.json already has, whatever the override says
    npm: {
        keys: ["overrides"],
        reinstall: "rm -rf node_modules package-lock.json && npm install",
        check: "npm ls express"
    },
    pnpm: { keys: [], reinstall: "rm -rf node_modules && pnpm install", check: "pnpm why express" },
    yarn: { keys: ["resolutions"], reinstall: "rm -rf node_modules && yarn install", check: "yarn why express" },
    // bun aliases through npm's key; the alias hides the name express, so it is asked for by its own
    bun: { keys: ["overrides"], reinstall: "rm -rf node_modules && bun install", check: `bun why ${SELF}` }
};

/** Where package.json holds pnpm 10's overrides. */
const PNPM_KEYS = ["pnpm", "overrides"];

/** A lockfile, and the manager that wrote it. */
const LOCKFILES = [
    ["pnpm-lock.yaml", "pnpm"],
    ["yarn.lock", "yarn"],
    ["package-lock.json", "npm"],
    ["npm-shrinkwrap.json", "npm"],
    ["bun.lock", "bun"],
    ["bun.lockb", "bun"]
];

/**
 * The indentation a file already uses, so rewriting it does not reformat every line.
 *
 * @param {string} source
 * @returns {string|number} what JSON.stringify takes as its third argument
 */
function indentOf(source) {
    const first = source.match(/\n([ \t]+)"/);
    if (!first) {
        return 4;
    }
    return first[1].startsWith("\t") ? "\t" : first[1].length;
}

/**
 * Reads a JSON file, or explains why it could not be read. No existence check first, a check
 * then a write is a race.
 *
 * @param {string} file
 * @returns {{data: any, source: string}|{error: string, code: string|undefined}}
 */
function readJson(file) {
    let source;
    try {
        source = fs.readFileSync(file, "utf8");
    } catch (e) {
        const err = /** @type {NodeJS.ErrnoException} */ (e);
        return { error: `${file} could not be read: ${err.message}`, code: err.code };
    }
    try {
        return { data: JSON.parse(source), source };
    } catch (e) {
        const err = /** @type {Error} */ (e);
        return { error: `${file} is not valid JSON and was left alone: ${err.message}`, code: undefined };
    }
}

/**
 * Which package manager this project uses.
 *
 * The `packageManager` field is asked first: a project that declares one is using it whatever
 * lockfiles are lying around. A project with neither gets npm, since that is what `npx` came with.
 *
 * @param {string} dir
 * @param {any} pkg the parsed package.json
 * @returns {{manager: string, why: string}}
 */
function detectManager(dir, pkg) {
    const declared = typeof pkg.packageManager === "string" ? pkg.packageManager.split("@")[0] : undefined;
    if (declared && MANAGERS[declared]) {
        return { manager: declared, why: `the packageManager field says ${declared}` };
    }
    for (const [file, manager] of LOCKFILES) {
        if (fs.existsSync(path.join(dir, file))) {
            return { manager, why: `${file} is here` };
        }
    }
    return { manager: "npm", why: "no lockfile and no packageManager field, so npm" };
}

/**
 * Reads a nested key, and answers undefined rather than throwing on a missing level.
 *
 * @param {any} object parsed JSON, so its shape is whatever the file held
 * @param {string[]} keys
 * @returns {any}
 */
function readPath(object, keys) {
    let at = object;
    for (const key of keys) {
        if (at === null || typeof at !== "object") return undefined;
        at = at[key];
    }
    return at;
}

/**
 * Writes a nested key, making the levels above it as it goes.
 *
 * @param {any} object parsed JSON, so its shape is whatever the file held
 * @param {string[]} keys
 * @param {any} value whatever belongs at that key
 * @returns {void}
 */
function writePath(object, keys, value) {
    let at = object;
    for (const key of keys.slice(0, -1)) {
        let next = at[key];
        if (next === null || typeof next !== "object") next = at[key] = {};
        at = next;
    }
    at[keys[keys.length - 1]] = value;
}

/**
 * npx fulmine.js override [dir] [--dry-run]
 *
 * Puts the substitution where this project's package manager reads it, package.json or for pnpm
 * pnpm-workspace.yaml, and says what to run next. It does not run the install itself: that throws
 * away node_modules.
 *
 * @param {string[]} argv everything after the command name
 * @returns {number} exit code
 */
function override(argv) {
    const dryRun = argv.includes("--dry-run");
    const dir = path.resolve(argv.find((arg) => !arg.startsWith("--")) ?? ".");
    const file = path.join(dir, "package.json");

    const read = readJson(file);
    if ("error" in read) {
        console.error(read.code === "ENOENT" ? `no package.json in ${dir}` : read.error);
        return 1;
    }
    const { data: pkg, source } = read;

    const { manager, why } = detectManager(dir, pkg);
    const { keys, reinstall, check } = MANAGERS[manager];
    const wanted = `npm:${SELF}@^${MAJOR}`;
    const workspaceFile = path.join(dir, "pnpm-workspace.yaml");
    let workspace = "";
    if (manager === "pnpm") {
        try {
            workspace = fs.readFileSync(workspaceFile, "utf8");
        } catch {
            // no workspace file yet, it is written below
        }
    }
    // every place this manager reads, two of them for the pnpm 10 of hidesWorkspaceOverrides()
    const inPackage = manager !== "pnpm" || hidesWorkspaceOverrides(pkg);
    const packageKeys = manager === "pnpm" ? PNPM_KEYS : keys;
    const places = [];
    if (manager === "pnpm") {
        places.push({ where: "pnpm-workspace.yaml overrides", says: pnpmOverride(workspace, REPLACES) });
    }
    if (inPackage) {
        places.push({
            where: packageKeys.join("."),
            says: manager === "pnpm" ? pnpmPackageOverride(pkg, REPLACES) : readPath(pkg, [...packageKeys, REPLACES])
        });
    }
    if (places.every(({ says }) => says === wanted)) {
        console.log(`${places[0].where}.${REPLACES} already says ${wanted}, so there is nothing to change.`);
        console.log(`Check it took: ${check}`);
        return 0;
    }
    const other = places.find(({ says }) => says !== undefined && says !== wanted);
    if (other !== undefined) {
        console.error(
            `${other.where}.${REPLACES} already says ${JSON.stringify(other.says)}, which is not this package.\n` +
                "Nothing was changed: overwriting somebody else's substitution is not this command's call."
        );
        return 1;
    }

    console.log(`${manager}, because ${why}`);
    if (manager === "pnpm") {
        const rewritten = withPnpmOverride(workspace, REPLACES, wanted);
        if (rewritten !== undefined) {
            console.log(`${dryRun ? "would add" : "added"} to pnpm-workspace.yaml:\n`);
            console.log(`  overrides:\n    ${REPLACES}: "${wanted}"\n`);
            if (!dryRun) fs.writeFileSync(workspaceFile, rewritten);
        }
        if (inPackage) {
            console.log("package.json has overrides of its own, and pnpm 10 then reads only those:\n");
        }
    }
    if (inPackage) {
        writePath(pkg, [...packageKeys, REPLACES], wanted);
        const rewritten = JSON.stringify(pkg, null, indentOf(source)) + "\n";

        // the block on its own, so what was added can be read without diffing a whole package.json
        const shown = {};
        writePath(shown, packageKeys, { [REPLACES]: wanted });
        console.log(`${dryRun ? "would add" : "added"} to package.json:\n`);
        console.log(
            JSON.stringify(shown, null, 2)
                .split("\n")
                .map((line) => `  ${line}`)
                .join("\n") + "\n"
        );
        if (!dryRun) {
            fs.writeFileSync(file, rewritten);
        }
    }

    console.log("Then reinstall, so the lockfile is written again:\n");
    console.log(`  ${reinstall}\n`);
    if (manager === "npm") {
        console.log("The lockfile has to go: npm keeps the express it finds there and ignores the override. The other");
        console.log("versions are resolved again too, so read the lockfile diff before you commit it.\n");
    }
    console.log(`It took when \`${check}\` names ${SELF}.\n`);
    if (manager === "pnpm") {
        console.log(`pnpm 11 refuses the git dependency this package has: run \`npx ${SELF} pnpm\` too.\n`);
    }
    if (manager === "npm") {
        console.log(`npm 12 refuses the git dependency this package has: run \`npx ${SELF} npm\` too.\n`);
    }
    if (manager === "bun") {
        console.log("On bun there is no µWebSockets.js, a native node addon bun does not load, so app.listen()");
        console.log("serves through bun's node:http. Plain HTTP answers as on node; WebSockets, uwsOptions and");
        console.log("app.uwsApp need node.\n");
    }
    console.log("Two things to know before you trust it:\n");
    console.log(`  The substitution reaches every dependency that asks for ${REPLACES}, including ones you have`);
    console.log("  never looked at. Run your own tests afterwards, and read `npx fulmine.js differences`:");
    console.log("  what a framework does with Express is usually more than what an application does.\n");
    console.log(`  A package that reaches into ${REPLACES}/lib/... rather than its public surface will not find`);
    console.log("  what it expects, since the files there are ours.\n");
    return 0;
}

/**
 * Every build target in an angular.json that produces a server bundle.
 *
 * A browser-only build never loads uWS. What marks a server build is `ssr`, `server` or
 * `outputMode` in its options, which is what `ng add @angular/ssr` writes.
 *
 * @param {any} config the parsed angular.json
 * @returns {{name: string, options: any}[]}
 */
function serverBuilds(config) {
    const found = [];
    for (const [name, project] of Object.entries(config.projects ?? {})) {
        const targets = readPath(project, ["architect"]) ?? readPath(project, ["targets"]);
        const options = readPath(targets, ["build", "options"]);
        if (!options || typeof options !== "object") continue;
        if (options.ssr === undefined && options.server === undefined && options.outputMode === undefined) continue;
        found.push({ name, options });
    }
    return found;
}

/**
 * npx fulmine.js angular [dir] [--dry-run]
 *
 * Declares this package and uWebSockets.js external in every server build, which stops esbuild
 * trying to inline a native binary it cannot read.
 *
 * @param {string[]} argv everything after the command name
 * @returns {number} exit code
 */
function angular(argv) {
    const dryRun = argv.includes("--dry-run");
    const given = path.resolve(argv.find((arg) => !arg.startsWith("--")) ?? ".");

    // The argument is either the file or the directory holding it, told apart by reading it and not
    // by a stat: a directory reads EISDIR, a missing path ENOENT, and in both cases the file to
    // look for is angular.json inside it. A stat followed by a write to the same path is a race.
    let file = given;
    let read = readJson(file);
    if ("error" in read && (read.code === "EISDIR" || read.code === "ENOENT")) {
        file = path.join(given, "angular.json");
        read = readJson(file);
    }
    if ("error" in read) {
        console.error(read.code === "ENOENT" ? `no angular.json at ${file}` : read.error);
        return 1;
    }
    const { data: config, source } = read;

    const builds = serverBuilds(config);
    if (!builds.length) {
        console.error(
            "no server build in angular.json: every build target here produces a browser bundle, and a\n" +
                "browser bundle never loads µWebSockets.js. Nothing to declare external, and nothing changed.\n" +
                "Run `ng add @angular/ssr` first if this application is meant to render on the server."
        );
        return 1;
    }

    let changed = 0;
    for (const { name, options } of builds) {
        const external = Array.isArray(options.externalDependencies) ? options.externalDependencies : [];
        const missing = [SELF, "uWebSockets.js"].filter((one) => !external.includes(one));
        if (!missing.length) {
            console.log(`${name}: already external, nothing to change`);
            continue;
        }
        options.externalDependencies = [...external, ...missing];
        changed++;
        console.log(`${name}: ${dryRun ? "would declare" : "declared"} ${missing.join(" and ")} external`);
    }

    if (!changed) {
        return 0;
    }
    if (!dryRun) {
        fs.writeFileSync(file, JSON.stringify(config, null, indentOf(source)) + "\n");
    }

    console.log(`\n${dryRun ? "would rewrite" : "rewrote"} ${path.relative(process.cwd(), file) || file}\n`);
    console.log("The server.ts that `ng add @angular/ssr` generates is an ordinary Express application, so");
    console.log("`npx fulmine.js migrate` is what changes the import in it. @angular/ssr's own");
    console.log("AngularNodeAppEngine and writeResponseToNodeResponse work against this unchanged.\n");
    return 0;
}

/**
 * @param {string} source a pnpm-workspace.yaml, or ""
 * @returns {string[]} its lines, without the trailing empty ones
 */
function yamlLines(source) {
    return source.length ? source.replace(/\r\n/g, "\n").replace(/\n*$/, "").split("\n") : [];
}

/**
 * Whether package.json has overrides, or yarn's resolutions, which pnpm 10 reads too. With any there
 * it ignores the overrides of pnpm-workspace.yaml, the only ones pnpm 11 reads, so both are written.
 *
 * @param {any} pkg the parsed package.json
 * @returns {boolean}
 */
function hidesWorkspaceOverrides(pkg) {
    return [readPath(pkg, PNPM_KEYS), pkg.resolutions].some(
        (one) => one !== null && typeof one === "object" && Object.keys(one).length > 0
    );
}

/**
 * One override pnpm 10 finds in package.json, where it puts its own and yarn's together.
 *
 * @param {any} pkg the parsed package.json
 * @param {string} name the key, `express` or `fulmine.js>uWebSockets.js`
 * @returns {string|undefined}
 */
function pnpmPackageOverride(pkg, name) {
    return readPath(pkg, [...PNPM_KEYS, name]) ?? readPath(pkg, ["resolutions", name]);
}

/**
 * One entry of the overrides block of a pnpm-workspace.yaml, read by hand: the block is a flat
 * map of quoted or bare keys, and nothing else in the file is looked at.
 *
 * @param {string} source the file as it is, or ""
 * @param {string} name the key, `express` or `fulmine.js>uWebSockets.js`
 * @returns {string|undefined} its value without quotes, or nothing when it is not there
 */
function pnpmOverride(source, name) {
    const lines = yamlLines(source);
    const at = lines.findIndex((one) => /^overrides:\s*$/.test(one));
    if (at === -1) return undefined;
    for (let i = at + 1; i < lines.length && /^(\s|$)/.test(lines[i]); i++) {
        const entry = lines[i].match(/^\s+(?:"([^"]+)"|'([^']+)'|([^\s"'#][^:#]*?))\s*:\s+(.*?)\s*$/);
        if (entry && (entry[1] ?? entry[2] ?? entry[3]) === name) {
            return entry[4].replace(/^(["'])(.*)\1$/, "$2");
        }
    }
    return undefined;
}

/**
 * The pnpm-workspace.yaml with an override in it. Written by hand rather than through a YAML
 * library: the file is small, the entry is one line, and what is already there is kept as is.
 *
 * @param {string} source the file as it is, or "" when there is none
 * @param {string} [name] the key, by default the one dropping this package's own uWS
 * @param {string} [value] what the key is overridden with
 * @returns {string|undefined} the new file, or nothing when the override is already there
 */
function withPnpmOverride(source, name = UWS_OVERRIDE, value = "-") {
    if (pnpmOverride(source, name) === value) {
        return undefined;
    }
    const lines = yamlLines(source);
    const at = lines.findIndex((one) => /^overrides:\s*$/.test(one));
    if (at === -1) {
        return [...lines, ...(lines.length ? [""] : []), "overrides:", `  "${name}": "${value}"`, ""].join("\n");
    }
    // the indentation the block already uses, since YAML reads another one as another level
    const indent = lines[at + 1]?.match(/^(\s+)\S/)?.[1] ?? "  ";
    lines.splice(at + 1, 0, `${indent}"${name}": "${value}"`);
    return lines.join("\n") + "\n";
}

/**
 * Makes µWebSockets.js a dependency of the project itself, at the spec this package pins.
 *
 * @param {string} file the package.json
 * @param {any} pkg it, parsed
 * @param {string} source it, as it was read
 * @param {boolean} dryRun
 * @returns {boolean} whether there was something to change
 */
function ownUws(file, pkg, source, dryRun) {
    const existing = readPath(pkg, ["dependencies", UWS]);
    if (existing === UWS_SPEC) {
        console.log(`dependencies.${UWS} already says ${UWS_SPEC}`);
        return false;
    }
    if (existing !== undefined) {
        console.log(`dependencies.${UWS} says ${JSON.stringify(existing)}, and this package pins ${UWS_SPEC}:`);
        console.log("the pin is what the code here was tested against, so it is the one written.");
    }
    writePath(pkg, ["dependencies", UWS], UWS_SPEC);
    console.log(`${dryRun ? "would add" : "added"} to package.json: "dependencies": { "${UWS}": "${UWS_SPEC}" }`);
    if (!dryRun) fs.writeFileSync(file, JSON.stringify(pkg, null, indentOf(source)) + "\n");
    return true;
}

/**
 * npx fulmine.js pnpm [dir] [--dry-run]
 *
 * Makes a pnpm project install this package: µWebSockets.js as a direct dependency at the pinned
 * spec, and an override in pnpm-workspace.yaml (the only file pnpm 11 reads) dropping the copy
 * this package asks for.
 *
 * @param {string[]} argv everything after the command name
 * @returns {number} exit code
 */
function pnpm(argv) {
    const dryRun = argv.includes("--dry-run");
    const dir = path.resolve(argv.find((arg) => !arg.startsWith("--")) ?? ".");
    const file = path.join(dir, "package.json");
    const workspaceFile = path.join(dir, "pnpm-workspace.yaml");

    const read = readJson(file);
    if ("error" in read) {
        console.error(read.code === "ENOENT" ? `no package.json in ${dir}` : read.error);
        return 1;
    }
    const { data: pkg, source } = read;

    let changed = ownUws(file, pkg, source, dryRun) ? 1 : 0;

    let workspace = "";
    try {
        workspace = fs.readFileSync(workspaceFile, "utf8");
    } catch {
        // no workspace file yet, it is written below
    }
    const rewritten = withPnpmOverride(workspace);
    if (rewritten === undefined) {
        console.log(`pnpm-workspace.yaml already overrides ${UWS_OVERRIDE}`);
    } else {
        changed++;
        console.log(`${dryRun ? "would add" : "added"} to pnpm-workspace.yaml: overrides: { "${UWS_OVERRIDE}": "-" }`);
        if (!dryRun) fs.writeFileSync(workspaceFile, rewritten);
    }
    if (hidesWorkspaceOverrides(pkg) && readPath(pkg, [...PNPM_KEYS, UWS_OVERRIDE]) !== "-") {
        changed++;
        writePath(pkg, [...PNPM_KEYS, UWS_OVERRIDE], "-");
        console.log(`${dryRun ? "would add" : "added"} it to package.json too: pnpm 10 reads only the overrides there`);
        if (!dryRun) fs.writeFileSync(file, JSON.stringify(pkg, null, indentOf(source)) + "\n");
    }

    if (!changed) {
        console.log("\nNothing to change.");
        return 0;
    }
    console.log(`\nThen \`pnpm install\`. µWebSockets.js is now the project's own dependency, so it is fetched as a`);
    console.log("direct one, which pnpm allows, and the copy this package asks for is dropped from the graph.");
    console.log(
        `When this package moves its pin, run this again: \`npx fulmine.js verify\` says when the two differ.\n`
    );
    return 0;
}

/**
 * What an .npmrc says about git dependencies.
 *
 * @param {string} source the file, or ""
 * @returns {string|undefined} all, root or none, and nothing when it does not say
 */
function npmGitPolicy(source) {
    // the last one wins, as in npm
    const found = [...source.matchAll(/^[ \t]*allow-git[ \t]*=[ \t]*["']?(\w+)/gm)];
    return found.at(-1)?.[1];
}

/**
 * npx fulmine.js npm [dir] [--dry-run]
 *
 * Makes an npm 12 project install this package: µWebSockets.js as a direct dependency at the
 * pinned spec, and allow-git=root in .npmrc. npm 10 and 11 install the result too.
 *
 * @param {string[]} argv everything after the command name
 * @returns {number} exit code
 */
function npm(argv) {
    const dryRun = argv.includes("--dry-run");
    const dir = path.resolve(argv.find((arg) => !arg.startsWith("--")) ?? ".");
    const file = path.join(dir, "package.json");
    const npmrcFile = path.join(dir, ".npmrc");

    const read = readJson(file);
    if ("error" in read) {
        console.error(read.code === "ENOENT" ? `no package.json in ${dir}` : read.error);
        return 1;
    }

    let npmrc = "";
    try {
        npmrc = fs.readFileSync(npmrcFile, "utf8");
    } catch {
        // no .npmrc yet, it is written below
    }
    const policy = npmGitPolicy(npmrc);
    if (policy === "none") {
        console.error(
            ".npmrc says allow-git=none, so somebody turned git dependencies off here. Nothing was changed.\n" +
                "Set it to root and run this again, or serve µWebSockets.js from your own registry:\n" +
                "docs/deployment.md, behind a private registry."
        );
        return 1;
    }

    let changed = ownUws(file, read.data, read.source, dryRun) ? 1 : 0;
    if (policy !== undefined) {
        console.log(`.npmrc already says allow-git=${policy}`);
    } else {
        changed++;
        console.log(`${dryRun ? "would add" : "added"} to .npmrc: allow-git=root`);
        if (!dryRun) fs.writeFileSync(npmrcFile, npmrc + (npmrc && !npmrc.endsWith("\n") ? "\n" : "") + NPMRC);
    }

    if (!changed) {
        console.log("\nNothing to change.");
        return 0;
    }
    console.log(`\nThen \`npm install ${SELF}\`. µWebSockets.js is now the project's own dependency, and root allows`);
    console.log("only the git dependencies your package.json names. Commit .npmrc, and copy it in the Dockerfile");
    console.log("before `npm ci`.");
    console.log(
        `When this package moves its pin, run this again: \`npx fulmine.js verify\` says when the two differ.\n`
    );
    return 0;
}

module.exports = {
    override,
    angular,
    pnpm,
    npm,
    npmGitPolicy,
    detectManager,
    serverBuilds,
    indentOf,
    withPnpmOverride,
    pnpmOverride,
    pnpmPackageOverride,
    hidesWorkspaceOverrides,
    UWS_SPEC,
    UWS_OVERRIDE,
    NPMRC
};
