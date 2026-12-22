// On Linux and macOS a pipe holds about 64 KB, and process.exit() drops what is still queued after it. A test that
// prints more than that was cut at the end when the runner was busy (set-content-type-lookup, node 26, 2026-12-22).
// Preloaded by tests/index.js everywhere but on Windows, where node already writes to a pipe this way.

const { _handle: handle } = /** @type {any} */ (process.stdout);
handle?.setBlocking?.(true);
