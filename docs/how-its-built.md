---
description: How Fulmine.js is built, where its speed comes from, and the fixes made in Node.js, µWebSockets and other libraries when the problem was there.
---

# How it's built

**Measured at every layer, fixed where the problem is.**

Most of Fulmine's speed is not ours. [µWebSockets.js](https://github.com/uNetworking/uWebSockets.js) does the network work and matches routes in C++. Fulmine's part is to give it every route it can, and to answer the simple ones without going back to JavaScript. This is where the big numbers on the [performance page](./performance.md) come from.

A request also goes through Node.js, the µWS binding and the µWS server. When a measure found a problem in one of them, we fixed it there, with a pull request and its benchmark. Below there is one fact for each layer, with the link to check it.

## Node.js

- A call from native code into JavaScript (`MakeCallback`, Node-API, `AsyncWrap`) went from 202-208 ns to 155-159 ns. [nodejs/node#66316](https://github.com/nodejs/node/pull/66316), landed on 29 September 2026.
- From Node 24, `AsyncLocalStorage` lost its store in the callbacks of `node::AsyncResource`. Now it keeps it, and the call is 29% to 36% faster. [nodejs/node#66326](https://github.com/nodejs/node/pull/66326), merged on 14 October 2026.
- `node::MakeCallback` skips some work that the common case does not need: about 15 ns less per call, 9% to 13% faster in the Node-API benchmark. [nodejs/node#66395](https://github.com/nodejs/node/pull/66395), merged on 20 October 2026.
- On Windows and macOS every callback freed the stack of async resources and allocated it again. With the same pattern in a small program on Windows, a callback went from 136-147 ns to 6 ns. Linux did not have the problem. [nodejs/node#66344](https://github.com/nodejs/node/pull/66344), merged on 17 November 2026.
- When no async hook and no `executionAsyncResource()` reads the stack of async ids, a callback swaps the two ids in place instead of pushing and popping them. `MakeCallback` from 128.0 ns to 119.3 ns. [nodejs/node#66511](https://github.com/nodejs/node/pull/66511), merged on 23 November 2026.
- From Node 26.11 a flowing pipe skipped a `write()` replaced on the destination, so a compression middleware sent a gzip body with plain chunks in it. Now the replaced `write()` runs again. [nodejs/node#66596](https://github.com/nodejs/node/pull/66596), merged on 23 November 2026.
- `napi_make_callback`, the call from a Node-API addon into JavaScript, finds the Environment once: from 200 ns to 174 ns. [nodejs/node#66509](https://github.com/nodejs/node/pull/66509), merged on 25 November 2026.
- A new `node::MakeCallback()` overload takes the Environment, so an addon that calls into JavaScript many times, as µWS does for every request, takes it once instead of on every call: from 133 ns to 119 ns. [nodejs/node#66510](https://github.com/nodejs/node/pull/66510), merged on 26 November 2026.
- `AsyncResource::MakeCallback()` and the call that runs `setImmediate` use the Environment they already have, instead of looking it up again every time. [nodejs/node#67833](https://github.com/nodejs/node/pull/67833), merged on 18 December 2026.

## µWebSockets.js

Fulmine pins the release [`v20.72.0`](https://github.com/uNetworking/uWebSockets.js/releases/tag/v20.72.0).
Its [`source_commit`](https://github.com/uNetworking/uWebSockets.js/blob/v20.72.0/source_commit)
identifies source `42aee84b3677747ec7417c406c593898e81f2100`, from 22 November 2026, with the µWebSockets core at `v20.81.0` plus five later commits.
The measurements below belong to the linked upstream changes, not to a comparison of Fulmine builds.

Seventeen pull requests merged. Some of them:

- `res.onAborted` from 91 ns to 45 ns per call: [#1330](https://github.com/uNetworking/uWebSockets.js/pull/1330), [#1331](https://github.com/uNetworking/uWebSockets.js/pull/1331).
- Strings written as UTF-8 in one pass: a 200 KB ASCII body from 12.0 µs to 6.9 µs. [#1335](https://github.com/uNetworking/uWebSockets.js/pull/1335), [#1337](https://github.com/uNetworking/uWebSockets.js/pull/1337).
- A crash when a string filled the 128 KB pool and the next one was empty, also in v20.71.0. [#1338](https://github.com/uNetworking/uWebSockets.js/pull/1338).
- Every pull request is now benchmarked against its base branch in CI. [#1326](https://github.com/uNetworking/uWebSockets.js/pull/1326).

## µWebSockets

Six fixes to HTTP/1.1 conformance. In the version Fulmine pins: a `Host` header with a path is refused, a bare LF in the trailers is a 400, a request target that is not visible ASCII is a 400, and `OPTIONS *` is accepted. [#1949](https://github.com/uNetworking/uWebSockets/pull/1949), [#1950](https://github.com/uNetworking/uWebSockets/pull/1950), [#1951](https://github.com/uNetworking/uWebSockets/pull/1951), [#1952](https://github.com/uNetworking/uWebSockets/pull/1952).

Merged on 26 December 2026, after that version: an empty line before the request line is ignored, and `Expect: 100-Continue` is accepted also with the capital C, as Java's `HttpClient` writes it. [#1989](https://github.com/uNetworking/uWebSockets/pull/1989), [#1993](https://github.com/uNetworking/uWebSockets/pull/1993).

And one crash: with a `dropped` handler that calls `ws->end()`, a client that floods PINGs and never reads got `dropped` again after `close`, a segfault in µWebSockets.js. [#1972](https://github.com/uNetworking/uWebSockets/pull/1972).

µWebSockets and µWebSockets.js are the work of Alex Hultman ([uNetworking](https://github.com/uNetworking)), who reviewed and merged these changes.

## Libraries

- `fast-zlib`, which Fulmine uses to decompress request bodies, does not copy a big output twice: 4% to 12% less time from 32 KB to 1 MB. [fast-zlib#2](https://github.com/timotejroiko/fast-zlib/pull/2), released in 2.0.2.
- `express-session` kept every request in memory until a full GC, because of how V8 in Node 24 and 26 allocates a function assigned to a property. We found it first in Fulmine's own `compression`. With Express 5 and a logged in user, memory goes from 212 to 104 MB on Node 24, and from 167 to 109 MB on Node 26. [expressjs/session#1165](https://github.com/expressjs/session/pull/1165), merged on 28 December 2026, after the 1.19.0 release.

## Fulmine

Here is where the multiples are. Routes go to µWS's router and are matched in C++, so the gap with Express grows with the route table instead of shrinking. A handler simple enough is compiled into a µWS declarative response, and µWS answers it without entering JavaScript. Every change on the request path comes with a CPU profile against the commit before it, see [`benchmark/README.md`](https://github.com/nigrosimone/fulmine.js/blob/main/benchmark/README.md).

## Who

Fulmine is maintained by Simone Nigro. The rest of the open source work is on [sndesign.it](https://www.sndesign.it).
