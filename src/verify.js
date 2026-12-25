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

// npx fulmine verify: whether this machine and the image it deploys in can run it at all. The uWS
// binary is per platform, architecture and node ABI, glibc only, and an Alpine image or a node
// without a binary fails at require time with "missing module". Thirty seconds here instead.

"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const {
    detectManager,
    npmGitPolicy,
    pnpmOverride,
    pnpmPackageOverride,
    hidesWorkspaceOverrides,
    UWS_SPEC,
    UWS_OVERRIDE
} = require("./adopt.js");

// The oldest glibc the pinned uWS binaries are built against. A runtime older than this loads the
// file and then fails on a symbol, which is a worse error than not finding it at all.
const MIN_GLIBC = "2.38";

// The oldest node this package runs on, and the image to name when something older is found. Both
// follow engines rather than being written out here, so raising it moves every message with it.
const MIN_NODE = require("../package.json").engines.node.replace(/[^0-9.]/g, "");
const MIN_NODE_MAJOR = MIN_NODE.split(".")[0];
const SWAP_IMAGE = `node:${MIN_NODE_MAJOR}-trixie-slim`;

// Debian suites with a glibc older than MIN_GLIBC. node:22 and node:24 with no suite named are still
// bookworm (docker-library, October 2026), node:26 is the first one that defaults to trixie.
const OLD_DEBIAN = /-(bookworm|bullseye|buster|stretch)(-|$)/;
const FIRST_TRIXIE_DEFAULT = 26;

// What a project may carry that needs a different API here. Everything that just works is
// `npx fulmine migrate`'s business.
/** @type {Record<string, string>} */
const NEEDS_A_LOOK = {
    "socket.io": "attach it with io.attachApp(app.uwsApp), not io.attach(server): there is no node socket to take over",
    ws: "the websocket server is µWS's own, through app.ws(path, behavior)",
    "express-ws": "the same: app.ws(path, behavior) is built in",
    spdy: "no spdy here; HTTP/2 is http2.createSecureServer(options, app), TLS on µWS is express({ uwsOptions })",
    "http2-express-bridge": "not needed: hand the app to http2.createSecureServer(options, app) directly"
};

/**
 * One line of the report; only "no" is a failure.
 *
 * @param {"ok"|"note"|"no"} level
 * @param {string} what
 * @param {string} [detail] what to do about it
 * @returns {{level: "ok"|"note"|"no", what: string, detail: string|undefined}}
 */
function result(level, what, detail) {
    return { level, what, detail };
}

/**
 * Whether a version is at least the other, piece by piece: "2.38" is after "2.9".
 *
 * @param {string} version
 * @param {string} minimum
 * @returns {boolean}
 */
function atLeast(version, minimum) {
    const left = version.split(".").map(Number);
    const right = minimum.split(".").map(Number);
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
        const a = left[i] ?? 0;
        const b = right[i] ?? 0;
        if (a !== b) {
            return a > b;
        }
    }
    return true;
}

/**
 * The node this runs on against what the package asks; an argument, so a test can pass another.
 *
 * @param {string} [running] defaults to the node running this
 * @param {string} [required] defaults to what package.json asks for
 * @returns {ReturnType<typeof result>}
 */
function checkNode(running = process.versions.node, required = require("../package.json").engines.node) {
    const minimum = required.replace(/[^0-9.]/g, "");
    if (atLeast(running, minimum)) {
        return result("ok", `Node ${running}`);
    }
    return result("no", `Node ${running}`, `this package needs ${required}. Upgrade node, or pin an older fulmine.`);
}

/**
 * The glibc this process runs against, undefined on musl.
 *
 * @returns {string|undefined}
 */
function currentGlibc() {
    return /** @type {{header: {glibcVersionRuntime?: string}}} */ (process.report.getReport()).header
        .glibcVersionRuntime;
}

/**
 * Whether the C library is the one the binaries are linked against, on linux. No default for
 * glibc: undefined means musl, and a default would fire on it.
 *
 * @param {string} platform
 * @param {string|undefined} glibc the runtime glibc, absent on musl
 * @returns {ReturnType<typeof result>|undefined} undefined where the question does not arise
 */
function checkLibc(platform, glibc) {
    if (platform !== "linux") {
        return undefined;
    }
    if (!glibc) {
        return result(
            "no",
            "musl libc, which the µWebSockets.js binaries are not built for",
            "this is Alpine, or another musl distribution. Use a glibc image: node:22-trixie-slim, " +
                "node:24-trixie-slim\n    or node:26-slim. There is no musl build to install."
        );
    }
    if (!atLeast(glibc, MIN_GLIBC)) {
        return result(
            "no",
            `glibc ${glibc}`,
            `the binaries need ${MIN_GLIBC} or newer. A newer base image is the fix: ${SWAP_IMAGE}.`
        );
    }
    return result("ok", `glibc ${glibc}`);
}

/**
 * Whether there is a uWebSockets.js binary for this platform, architecture and node ABI. The file
 * is named rather than loaded, so the answer says which of the three does not line up.
 *
 * @param {string} [platform]
 * @param {string} [arch]
 * @param {string} [abi]
 * @param {string} [from] the directory holding the binaries, for a test that has no real one
 * @returns {ReturnType<typeof result>}
 */
function checkBinary(platform = process.platform, arch = process.arch, abi = process.versions.modules, from) {
    const name = `uws_${platform}_${arch}_${abi}.node`;
    let dir = from;
    if (dir === undefined) {
        try {
            dir = path.dirname(require.resolve("uWebSockets.js"));
        } catch {
            return result("no", "uWebSockets.js is not installed", "run npm install.");
        }
    }
    if (fs.existsSync(path.join(dir, name))) {
        // named and present, so the only thing left is whether it loads
        try {
            require("uWebSockets.js");
            return result("ok", `µWebSockets.js binary for ${platform} ${arch}, node ABI ${abi}`);
        } catch (err) {
            return result(
                "no",
                `${name} is there and will not load`,
                `${/** @type {Error} */ (err).message}\n    On linux this is nearly always the C library, see the line above.`
            );
        }
    }
    const prefix = `uws_${platform}_${arch}_`;
    const shipped = fs
        .readdirSync(dir)
        .filter((file) => file.startsWith(prefix) && file.endsWith(".node"))
        .map((file) => file.slice(prefix.length, -".node".length));
    if (shipped.length === 0) {
        return result(
            "no",
            `no µWebSockets.js binary for ${platform} ${arch}`,
            "this platform is not one the pinned build ships. Linux and macOS on x64 or arm64, and Windows on x64, are."
        );
    }
    return result(
        "no",
        `no µWebSockets.js binary for node ABI ${abi}`,
        `this build ships ABI ${shipped.join(", ")}, which is node ${shipped.map(abiToNode).join(", ")}.\n` +
            `    Run one of those, or wait for a fulmine that pins a newer µWebSockets.js.`
    );
}

/**
 * The node release an ABI number belongs to, or the number itself.
 *
 * @param {string} abi
 * @returns {string}
 */
function abiToNode(abi) {
    /** @type {Record<string, string>} */
    const known = { 108: "18", 115: "20", 127: "22", 131: "23", 137: "24", 147: "26" };
    return known[abi] ?? `ABI ${abi}`;
}

/**
 * The base images the Dockerfiles name.
 *
 * @param {string} dir the project being verified
 * @returns {ReturnType<typeof result>[]}
 */
function checkDockerfiles(dir) {
    /** @type {ReturnType<typeof result>[]} */
    const results = [];
    let names;
    try {
        names = fs.readdirSync(dir).filter((file) => file === "Dockerfile" || file.startsWith("Dockerfile."));
    } catch {
        return results;
    }
    for (const name of names) {
        const source = fs.readFileSync(path.join(dir, name), "utf8");
        for (const line of source.split("\n")) {
            const match = /^\s*FROM\s+(\S+)/i.exec(line);
            if (!match) {
                continue;
            }
            const image = match[1];
            const where = `${name}: ${image}`;
            if (/alpine|musl/i.test(image)) {
                results.push(
                    result("no", where, `musl, and there is no musl build: ${SWAP_IMAGE} is the closest swap.`)
                );
                continue;
            }
            const node = /^node:(\d+)/.exec(image);
            if (node && Number(node[1]) < Number(MIN_NODE_MAJOR)) {
                results.push(result("no", where, `this package needs node ${MIN_NODE_MAJOR} or newer: ${SWAP_IMAGE}.`));
                continue;
            }
            const suite = OLD_DEBIAN.exec(image);
            const bare = node && Number(node[1]) < FIRST_TRIXIE_DEFAULT && /^node:[\d.]+(-slim)?$/.test(image);
            if (suite || bare) {
                const swap = node ? `node:${node[1]}-trixie-slim` : SWAP_IMAGE;
                const which = suite ? suite[1] : "bookworm";
                results.push(result("no", where, `Debian ${which}, its glibc is too old for the binaries: ${swap}.`));
                continue;
            }
            results.push(result("ok", where));
        }
    }
    return results;
}

/**
 * The project's package.json, or undefined.
 *
 * @param {string} dir
 * @returns {any}
 */
function readPackage(dir) {
    try {
        return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    } catch {
        return undefined;
    }
}

/**
 * The dependencies that need a different API here, from package.json so nothing need be installed.
 *
 * @param {string} dir
 * @returns {ReturnType<typeof result>[]}
 */
function checkDependencies(dir) {
    /** @type {ReturnType<typeof result>[]} */
    const results = [];
    const pkg = readPackage(dir);
    if (!pkg) return results;
    const installed = { ...pkg.dependencies, ...pkg.devDependencies };
    for (const name of Object.keys(NEEDS_A_LOOK)) {
        if (installed[name]) {
            results.push(result("note", `${name} needs a different API here`, NEEDS_A_LOOK[name]));
        }
    }
    return results;
}

/**
 * @param {string} name `npm` or `pnpm`
 * @param {any} pkg the parsed package.json
 * @returns {{major: number, minor: number}|undefined} the project's own word first, then the manager
 *   that started this
 */
function managerVersion(name, pkg) {
    const version =
        new RegExp(`^${name}@(\\d+)\\.(\\d+)`).exec(pkg.packageManager ?? "") ??
        new RegExp(`^${name}/(\\d+)\\.(\\d+)`).exec(process.env.npm_config_user_agent ?? "");
    return version ? { major: Number(version[1]), minor: Number(version[2]) } : undefined;
}

/**
 * @param {string} file
 * @returns {string} what it holds, or "" when it is not there
 */
function readText(file) {
    try {
        return fs.readFileSync(file, "utf8");
    } catch {
        return "";
    }
}

/**
 * Whether npm will install this at all: npm 12 refuses git dependencies unless .npmrc allows them,
 * the project's or the user's, and with root only the ones package.json itself names.
 *
 * @param {string} dir
 * @param {any} pkg the parsed package.json
 * @returns {ReturnType<typeof result>}
 */
function checkNpm(dir, pkg) {
    const registry = pkg.overrides?.["uWebSockets.js"];
    if (typeof registry === "string" && /^[~^]?\d/.test(registry)) {
        return result("ok", `npm, with µWebSockets.js overridden to ${registry} from a registry`);
    }

    const userConfig = process.env.npm_config_userconfig || path.join(os.homedir(), ".npmrc");
    const policy = npmGitPolicy(readText(path.join(dir, ".npmrc"))) ?? npmGitPolicy(readText(userConfig));
    const { major, minor } = managerVersion("npm", pkg) ?? { major: undefined, minor: 0 };
    const own = pkg.dependencies?.["uWebSockets.js"];
    const fix =
        "`npx --allow-git=all fulmine.js npm` writes the two lines that let it through, see docs/deployment.md.";

    if (policy === "all") {
        return result("ok", "npm, with allow-git=all in .npmrc");
    }
    if (policy === "none") {
        return result("no", "npm will refuse to install this: .npmrc says allow-git=none", "see docs/deployment.md.");
    }
    if (policy === "root" && typeof own !== "string") {
        return result(
            "no",
            "npm will refuse to install this: allow-git=root, and package.json does not name µWebSockets.js",
            fix
        );
    }
    if (policy === "root" && major === 11 && minor >= 9 && minor <= 12) {
        return result(
            "no",
            `npm 11.${minor} refuses a git dependency even with allow-git=root`,
            "a bug of npm 11.9 to 11.12: `npm install -g npm@11` brings one without it."
        );
    }
    if (policy === "root" && own !== UWS_SPEC) {
        return result(
            "note",
            `npm, with µWebSockets.js as the project's own dependency at ${own}`,
            `this package pins ${UWS_SPEC} and was tested against it. \`npx fulmine.js npm\` writes the pin.`
        );
    }
    if (policy === "root") {
        return result("ok", "npm, with µWebSockets.js as the project's own dependency at the pin this package uses");
    }
    if (major !== undefined && major >= 12) {
        return result(
            "no",
            `npm ${major} will refuse to install this`,
            `its default is allow-git=none and µWebSockets.js comes from git: EALLOWGIT.\n        ${fix}`
        );
    }
    return result(
        "note",
        "npm 12 will refuse to install this, npm 11 and older do not",
        `from npm 12 the default is allow-git=none and µWebSockets.js comes from git: EALLOWGIT.\n        ${fix}`
    );
}

/**
 * Whether pnpm will install this at all: with `blockExoticSubdeps`, a setting of 10.26 that 11 has on
 * by default, it refuses a git dependency of a dependency unless the project has the two lines
 * `npx fulmine.js pnpm` writes.
 *
 * @param {string} dir
 * @param {any} pkg the parsed package.json
 * @returns {ReturnType<typeof result>|undefined} nothing to say for yarn and bun
 */
function checkPackageManager(dir, pkg) {
    const { manager, why } = detectManager(dir, pkg);
    if (manager === "npm") return checkNpm(dir, pkg);
    if (manager !== "pnpm") return undefined;

    // no workspace file reads as "", every setting at its default
    const workspace = readText(path.join(dir, "pnpm-workspace.yaml"));
    const version = managerVersion("pnpm", pkg);
    // a version nobody says is taken as 11, the one that refuses
    const { major, minor } = version ?? { major: 11, minor: 0 };
    const inPackage = major < 10 || (major === 10 && hidesWorkspaceOverrides(pkg));
    /** @param {string} name */
    const read = (name) => (inPackage ? pnpmPackageOverride(pkg, name) : pnpmOverride(workspace, name));

    // the recipe: the project owns the git dependency, and the copy this package asks for is dropped
    const own = pkg.dependencies?.["uWebSockets.js"];
    if (read(UWS_OVERRIDE) === "-") {
        if (typeof own !== "string") {
            return result(
                "no",
                `${inPackage ? "package.json" : "pnpm-workspace.yaml"} drops µWebSockets.js from this package, and the project does not declare it`,
                `nothing would install it. \`npx fulmine.js pnpm\` adds "uWebSockets.js": "${UWS_SPEC}" to dependencies.`
            );
        }
        if (own === UWS_SPEC) {
            return result(
                "ok",
                "pnpm, with µWebSockets.js as the project's own dependency at the pin this package uses"
            );
        }
        return result(
            "note",
            `pnpm, with µWebSockets.js as the project's own dependency at ${own}`,
            `this package pins ${UWS_SPEC} and was tested against it. \`npx fulmine.js pnpm\` writes the pin.`
        );
    }

    const registry = read("uWebSockets.js");
    if (registry !== undefined && /^[~^]?\d/.test(registry)) {
        return result("ok", `pnpm, with µWebSockets.js overridden to ${registry} from a registry`);
    }

    const setting = /^\s*blockExoticSubdeps:\s*(true|false)\b/m.exec(workspace)?.[1];
    if (setting === "false") {
        return result("ok", "pnpm, with blockExoticSubdeps off in pnpm-workspace.yaml");
    }
    // pnpm 10 reads .npmrc too, 11 does not
    const on =
        setting === "true" || /^\s*block-exotic-subdeps\s*=\s*true\s*$/m.test(readText(path.join(dir, ".npmrc")));
    if (major < 10 || (major === 10 && (minor < 26 || !on))) {
        return result("ok", `pnpm ${major}.${minor} installs a git dependency of a dependency`);
    }

    const fix =
        "        pnpm add fulmine.js fails with ERR_PNPM_EXOTIC_SUBDEP. `npx fulmine.js pnpm` writes the two\n" +
        "        lines that let it through, see docs/deployment.md.";
    if (version === undefined && !on) {
        return result(
            "note",
            "pnpm 11 will refuse to install this, pnpm 10 does not",
            `pnpm 11 blocks a git dependency of a dependency, and µWebSockets.js is one:\n${fix}`
        );
    }
    return result(
        "no",
        `pnpm (${why}) will refuse to install this`,
        `blockExoticSubdeps, on by default from pnpm 11, blocks a git dependency of a dependency:\n${fix}`
    );
}

/**
 * The overrides of pnpm-workspace.yaml this package needs and pnpm 10 does not see, since it reads
 * only the ones of package.json once there are any. With `express` there, it is Express that runs.
 *
 * @param {string} dir
 * @param {any} pkg the parsed package.json
 * @returns {ReturnType<typeof result>|undefined}
 */
function checkHiddenOverrides(dir, pkg) {
    if (detectManager(dir, pkg).manager !== "pnpm" || !hidesWorkspaceOverrides(pkg)) return undefined;
    if ((managerVersion("pnpm", pkg)?.major ?? 10) !== 10) return undefined;

    const workspace = readText(path.join(dir, "pnpm-workspace.yaml"));
    const hidden = ["express", "uWebSockets.js", UWS_OVERRIDE].filter((name) => {
        const value = pnpmOverride(workspace, name);
        // an express of somebody else is not this package's business
        if (value === undefined || (name === "express" && !value.startsWith("npm:fulmine.js"))) return false;
        return pnpmPackageOverride(pkg, name) !== value;
    });
    if (!hidden.length) return undefined;
    return result(
        "note",
        `pnpm 10 does not read this override of pnpm-workspace.yaml: ${hidden.join(", ")}`,
        "package.json has overrides of its own, and pnpm 10 then reads only those. It goes in both files:\n" +
            "        `npx fulmine.js override` does it for express, `npx fulmine.js pnpm` for µWebSockets.js."
    );
}

/**
 * Runs every check and prints the report. Anything that would stop the application from starting
 * is a failure and the command exits non-zero, so it can be a step in a pipeline.
 *
 * @param {string[]} argv
 * @returns {number} exit code
 */
function verify(argv) {
    const dir = path.resolve(argv.find((arg) => !arg.startsWith("--")) ?? ".");
    /** @type {ReturnType<typeof result>[]} */
    const results = [checkNode()];
    const libc = checkLibc(process.platform, currentGlibc());
    if (libc) {
        results.push(libc);
    }
    results.push(checkBinary(), ...checkDockerfiles(dir), ...checkDependencies(dir));
    const pkg = readPackage(dir) ?? {};
    for (const check of [checkPackageManager(dir, pkg), checkHiddenOverrides(dir, pkg)]) {
        if (check) {
            results.push(check);
        }
    }

    console.log(`\nWhether this machine and this project can run fulmine.js\n`);
    const label = { ok: "ok  ", note: "note", no: "NO  " };
    for (const { level, what, detail } of results) {
        console.log(`  ${label[level]}  ${what}`);
        if (level !== "ok" && detail) {
            console.log(`        ${detail}`);
        }
    }
    // only a blocked start is a failure, a dependency that wants a different call is not
    const blocking = results.filter((entry) => entry.level === "no").length;
    const notes = results.filter((entry) => entry.level === "note").length;
    console.log(
        blocking === 0
            ? `\nNothing in the way${notes ? `, ${notes} thing(s) worth reading` : ""}.\n`
            : `\n${blocking} thing(s) stop this from running.\n`
    );
    return blocking === 0 ? 0 : 1;
}

module.exports = {
    verify,
    checkNode,
    checkLibc,
    currentGlibc,
    checkBinary,
    checkDockerfiles,
    checkDependencies,
    checkPackageManager,
    checkHiddenOverrides
};
