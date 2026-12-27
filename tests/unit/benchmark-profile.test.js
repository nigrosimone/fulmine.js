"use strict";

// How benchmark/profile.js --allocations reads what V8's sampling heap profiler hands over.

const test = require("node:test");
const assert = require("node:assert/strict");

const { bytesPerRequest } = require("../../benchmark/profile.js");

const node = (functionName, url, selfSize, children = []) => ({ callFrame: { functionName, url }, selfSize, children });

test("--allocations bills the function that allocated, and a builtin to its caller", () => {
    const push = () => node("push", "", 300);
    const { costs } = bytesPerRequest(
        {
            head: node("(root)", "", 0, [
                node("(V8 API)", "", 100),
                // the same function on two stacks is one row, and what it called is not its own
                node("dispatch", "file:///app/src/walk.js", 1000, [push(), node("apply", "", 0, [push()])]),
                node("dispatch", "file:///app/src/walk.js", 500),
                node("morgan", "file:///app/node_modules/morgan/index.js", 200, [push()])
            ])
        },
        10
    );
    assert.deepEqual(Object.fromEntries(costs), {
        "(V8 API) @ (native)": 10,
        "dispatch @ src/walk.js": 150,
        "push @ (native) <- dispatch @ src/walk.js": 60,
        "morgan @ node_modules/morgan": 20,
        "push @ (native) <- morgan @ node_modules/morgan": 30
    });
});
