"use strict";

// Puts µWebSockets.js inside the package npm publishes, so nobody needs git to install it. npm runs
// it on `npm pack` and `npm publish`, and removes the copy when it is done. The files are copied as
// they are, and every one is compared with the commit package-lock.json pins before that: npm keeps
// no integrity for a git dependency.
//
//   node tools/vendor-uws.js            # prepack: check, then copy to vendor/uWebSockets.js
//   node tools/vendor-uws.js --clean    # postpack: remove the copy

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const NAME = "uWebSockets.js";
const FROM = path.join(ROOT, "node_modules", NAME);
const VENDOR = path.join(ROOT, "vendor");

/**
 * The id git gives to a file with this content.
 *
 * @param {Buffer} content
 * @returns {string}
 */
function blobId(content) {
    return crypto.createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
}

/**
 * What differs between a directory and the files of a commit, a missing or an added file included.
 *
 * @param {string} dir
 * @param {{path: string, sha: string}[]} tree the commit's files, as GitHub lists them
 * @returns {string[]} one line per difference
 */
function differences(dir, tree) {
    const here = new Set(fs.readdirSync(dir));
    const wrong = [];
    for (const { path: name, sha } of tree) {
        if (!here.delete(name)) wrong.push(`${name} is missing`);
        else if (blobId(fs.readFileSync(path.join(dir, name))) !== sha)
            wrong.push(`${name} is not the one of the commit`);
    }
    for (const name of here) wrong.push(`${name} is not in the commit`);
    return wrong;
}

/** @returns {string} the commit package-lock.json pins */
function pinnedCommit() {
    const lock = JSON.parse(fs.readFileSync(path.join(ROOT, "package-lock.json"), "utf8"));
    const commit = /#([a-f\d]{40})$/.exec(lock.packages[`node_modules/${NAME}`]?.resolved ?? "")?.[1];
    if (!commit) throw new Error(`package-lock.json pins no commit for ${NAME}`);
    return commit;
}

async function main() {
    fs.rmSync(VENDOR, { recursive: true, force: true });
    if (process.argv.includes("--clean")) return;

    const commit = pinnedCommit();
    const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
    const answer = await fetch(`https://api.github.com/repos/uNetworking/${NAME}/git/trees/${commit}`, {
        headers: { "user-agent": "vendor-uws", ...(token ? { authorization: `Bearer ${token}` } : {}) }
    });
    if (!answer.ok) throw new Error(`GitHub answered ${answer.status} for the files of ${commit}`);
    const { tree } = /** @type {{tree: {path: string, sha: string}[]}} */ (await answer.json());

    const wrong = differences(FROM, tree);
    if (wrong.length) {
        throw new Error(`node_modules/${NAME} is not ${commit}:\n  ${wrong.join("\n  ")}\nRun npm ci and try again.`);
    }
    fs.cpSync(FROM, path.join(VENDOR, NAME), { recursive: true });
    // npm pack --json owns stdout
    console.error(`vendor/${NAME}: ${tree.length} files, the ones of ${commit}`);
}

if (require.main === module) {
    main().catch((err) => {
        console.error(err.message);
        process.exitCode = 1;
    });
}

module.exports = { blobId, differences };
