"use strict";

// Installs the package as npm publishes it, in containers with no git, asks it one request and one
// WebSocket message, and compiles against its types. Every other suite runs the checkout, which
// takes µWebSockets.js from node_modules, so nothing else sees what is in the package. Needs docker.
//
//   node tools/packed-install.js

const { execFile, execSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const IMAGE = "node:24-trixie-slim";
const TARBALL = "/pkg/fulmine.tgz";

// the error is expected: with types that do not resolve there is none, and tsc complains
const TYPES = `
import express from "fulmine.js";
const app = express({ uwsOptions: {} });
export const subscribers: number = app.uwsApp.numSubscribers("a");
// @ts-expect-error
export const wrong: string = app.uwsApp.numSubscribers("a");
`;
const CHECK_TYPES =
    "npm install typescript@6 @types/node@24 && cp /pkg/types.ts . && " +
    "npx tsc --strict --noEmit --module nodenext --types node types.ts && " +
    "npx tsc --strict --noEmit --module preserve --moduleResolution bundler --types node types.ts";

// the managers that refuse a git dependency by default, and the npm that comes with node
const MANAGERS = {
    "npm of the image, and the types": `npm install ${TARBALL} && ${CHECK_TYPES}`,
    "npm 12": `npm install -g npm@12 && npm install ${TARBALL}`,
    "pnpm 11": `npm install -g pnpm@11 && pnpm add ${TARBALL}`,
    "yarn 4": `npm install -g --force @yarnpkg/cli-dist@4 && echo 'nodeLinker: node-modules' > .yarnrc.yml && yarn add fulmine.js@file:${TARBALL}`
};

const APP = `
const express = require("fulmine.js");
const app = express();
app.get("/hi/:n", (req, res) => res.json({ n: req.params.n }));
app.ws("/ws", { message: (ws, message, isBinary) => ws.send(message, isBinary) });
app.listen(3000, async () => {
    const body = await (await fetch("http://127.0.0.1:3000/hi/7")).text();
    const socket = new WebSocket("ws://127.0.0.1:3000/ws");
    socket.onopen = () => socket.send("echo");
    socket.onmessage = ({ data }) => {
        const vendored = Object.keys(require.cache).some((file) => file.includes("fulmine.js/vendor/uWebSockets.js"));
        let refused;
        try {
            require("fulmine.js/vendor/uWebSockets.js/index.js");
        } catch (error) {
            refused = error.code;
        }
        console.log(["answered", body, data, vendored, refused].join(" "));
        process.exit(0);
    };
});
`;

// served by the copy in the package, that nobody else can require
const ANSWER = 'answered {"n":"7"} echo true ERR_PACKAGE_PATH_NOT_EXPORTED';

/**
 * @param {string} dir what is mounted at /pkg
 * @param {string} install
 * @returns {Promise<{ok: boolean, out: string}>}
 */
function installIn(dir, install) {
    const script = `! command -v git && mkdir /app && cd /app && echo '{}' > package.json && ${install} && cp /pkg/app.js . && node app.js`;
    return new Promise((resolve) => {
        execFile(
            "docker",
            ["run", "--rm", "-v", `${dir}:/pkg:ro`, IMAGE, "sh", "-c", script],
            { timeout: 300000 },
            (error, stdout, stderr) => resolve({ ok: !error && stdout.includes(ANSWER), out: stdout + stderr })
        );
    });
}

async function main() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fulmine-packed-"));
    try {
        execSync(`npm pack --silent --pack-destination "${dir}"`, {
            cwd: path.join(__dirname, ".."),
            stdio: "inherit"
        });
        const [tarball] = fs.readdirSync(dir);
        fs.renameSync(path.join(dir, tarball), path.join(dir, "fulmine.tgz"));
        fs.writeFileSync(path.join(dir, "app.js"), APP);
        fs.writeFileSync(path.join(dir, "types.ts"), TYPES);
        execSync(`docker pull --quiet ${IMAGE}`);

        const results = await Promise.all(
            Object.entries(MANAGERS).map(async ([name, install]) => ({ name, ...(await installIn(dir, install)) }))
        );
        for (const { name, ok, out } of results) {
            console.log(ok ? `ok    ${name}` : `FAIL  ${name}\n${out}`);
        }
        process.exitCode = results.every(({ ok }) => ok) ? 0 : 1;
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

main();
