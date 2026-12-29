# Working on Fulmine

The README is for people using this. This is for people changing it, and for the agents that change
it too: [`AGENTS.md`](./AGENTS.md) only adds what an agent needs on top of this file.
[`ARCHITECTURE.md`](./ARCHITECTURE.md) is the map: which file owns what, and how a request goes
through them. Read it first if you have not worked here before.

The product is two things at once: answering exactly as Express does, and answering faster than
Express. A change may not lose either. Answering differently is a bug even when the new answer
reads better, since an application written for Express is what this runs; being slower than what it
replaces is a bug too, since a drop-in replacement that is not faster has no reason to exist. So a
behaviour change needs a comparison test, and a change on a path a request walks needs a number
from `npm run benchmark:ab -- --against <ref>` before it is committed. When the two pull against
each other, compatibility wins and the time is found somewhere else.

```sh
npm test                  # the comparison suite: every test runs against Express, then against
                          # Fulmine, and the two outputs have to match byte for byte
npm test middlewares      # one category
npm test tests/tests/res/res-send.js   # one file
npm test -- --self        # every file twice against this framework, the reference arm with its
                          # optimizer off, so a difference is the optimizer and not Express
npm test -- --jobs 1      # one file at a time; the default runs half the threads' worth at once
npm test -- --runtime bun # both arms on Bun, or deno, found on the PATH; the runner stays on node
npm run gates             # everything under "Before you commit", one after the other, summed up

npm run test:unit         # the pure functions, which the comparison cannot reach
npm run test:types        # the TypeScript declarations, through tsd
npm run typecheck         # checkJs over src, which is where the JSDoc types are checked

npm run lint              # eslint, including the rule that every function in src carries a JSDoc block
npm run format            # prettier
npm run cover             # the comparison, unit and Express suites under nyc, then an HTML report

npm run fuzz              # random applications, compared against Express
npm run fuzz -- --self    # the same, against itself with the optimizer off
npm run fuzz:wire         # the request bytes written by hand, compared against node's parser
npm run fuzz:headers      # every value that breaks a header block, through the methods that write one
npm run fuzz:session      # a sequence down one keep-alive connection, and down one connection each
npm run fuzz:stream       # req and res used as node streams, in any order and at any time
npm run fuzz:lite         # app.uwsLite and uwsUtils, the same handler on Express

npm run benchmark:compare -- --duration 20      # against Express, scenario by scenario
npm run benchmark:ab -- --against main          # this working tree against another revision
npm run benchmark:profile -- --scenario api-endpoint   # where the time goes, for a change ab cannot see

npm run test:express                            # Express's own test suite, run against this
npm run test:express -- res.sendFile --verbose  # one area of it, with mocha's output
npm run test:packed                             # the package as published, installed with no git (docker)

npm run integrations:install                    # the frameworks that build on Express, beside the project
npm run test:integrations                       # the same application on Express and on this
```

The comparison suite is the load-bearing one. A test is a file that prints; the runner executes it
twice, once with `express` and once with this, and fails on any difference. That is why adding a
test means writing something that prints what you want compared, and why a test that prints from
both the server and the client at once is a bug: the two orderings are a race.

Several files run at once, so a file may not depend on the machine being otherwise idle. The runner
gives each file ports of its own by rewriting the literals it names, `13333` and its neighbours,
and runs a copy beside the file; a file that writes to disk uses `fs.mkdtempSync` or its pid in the
name, never a fixed path two files could share. A file that measures time, or takes the whole
machine, says `// SERIAL: reason` and runs alone before the rest. When a disagreement shows only
in a parallel run, `--jobs 1` says whether it is the file or the change.

### Before you commit

These are expected green. Run them, do not assume:

```sh
npm test              # the comparison suite
npm run test:unit
npm run test:types    # the published types, with tsd
npm run test:express  # Express's own suite; 1153 passing, 0 failing
npm run typecheck
npm run lint
npm run format:check
```

`npm run gates` runs the seven in that order, a red one does not stop the next, and ends with one line
per gate: green, red or not run. That last line is the thing to quote.

A behaviour fix needs a comparison test under `tests/tests/`, and the test has to be checked against
the unfixed code before it can be said to cover anything. Reverting the fix and re-running is the
only proof. The same holds for any new oracle: put a known bug back and confirm it is caught, since
a check that cannot fail is worse than no check.

`npm run test:integrations` is not in that list because it needs its own install,
`npm run integrations:install`, and builds five applications the first time. Run it when you touch
anything a framework sits on: the request and response surface, the body parsers, `writeHead`, the
header methods. Both bugs it has found so far were in code the comparison suite covers well and
applications reach differently from frameworks.

If you touched the optimizer, the overlap analysis, the guards, the granted skips, anything in
`_compileOptimizedRoutes`, add `npm test -- --self` and `npm run fuzz -- --self`.

On Windows every test process asserts or hangs at exit under Node 24 and later.
`tests/win-exit-delay.cjs` is preloaded for it, and it is not a test failure.

Releases are the maintainer's: pushing a `v*` tag is what makes `.github/workflows/release.yml`
publish to npm, and `npm run release` creates that tag.

### Signing off

Every commit carries a `Signed-off-by: Name <email>` line, which is the
[Developer Certificate of Origin](https://developercertificate.org): whoever commits certifies that
they wrote the change, or have the right to contribute it, under this project's licence. Nothing to
sign anywhere else. The `prepare-commit-msg` hook writes the line for you, `git commit -s` writes
the same one, and commitlint refuses a message without it, locally and on every pull request.

### Writing a comparison test

A test file is an ordinary script. The first line is its description, the second may carry a marker,
and the rest sets up an app, makes requests and prints. `tests/helpers.js` has what to print with:

|                           |                                                                                                                                                                                                                                                             |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fetchTest(url, init)`    | `fetch`, plus a line with the status and the headers worth comparing. Returns the response untouched, so the test goes on to read the body as it would have. Lines come out in call order, never in arrival order.                                          |
| `sequential([() => ...])` | Runs requests one at a time. `Promise.all` starts them together and the two servers then answer in whatever order they scheduled, which is a difference the runner would report as a failure.                                                               |
| `// INSPECT`              | On the second line. The runner then mounts `inspectRequest` in front of every app the file makes, and each request prints its `method`, `url`, `originalUrl`, `baseUrl`, `path`, `protocol`, `secure`, `hostname`, `host`, `xhr`, `subdomains` and `query`. |
| `// OFF: reason`          | Skips the file.                                                                                                                                                                                                                                             |
| `// SERIAL: reason`       | Runs the file alone, before the parallel ones. For a file that measures time or takes the whole machine.                                                                                                                                                    |
| `// NODE: reason`         | Skipped under `--runtime bun` or `deno`: the file needs µWS, or tests something of node's own `http` that the other runtime answers differently.                                                                                                            |

`// INSPECT` is not free everywhere, which is why it is asked for rather than always on. It is a
middleware, so a route behind it stops being compiled into a declarative response and is served by
the ordinary path instead: a file whose routes do compile would quietly stop covering the compiled
one. And Express builds its router at the first `use()`, freezing `strict routing` and
`case sensitive routing` as they are at that moment, so a file that sets either one afterwards must
not ask for it. Nor may a file that fetches concurrently: the `[req]` line is printed when the
request arrives, and `Promise.all` lets the arrivals race, while `fetchTest` orders its own lines by
taking an index at call time, which nothing running server side can do. Use `sequential()` there.
Everywhere else it is worth having: it is what caught a pathless mount dropping the middleware in
front of it.

The marker is read from the comment block at the top of the file, so it can sit under a description
that runs to a paragraph rather than only on the second line.

A file written for the compiled path has to pin it, or it stops covering it without ever failing:
`etag` is on by default and a response that would carry one is never compiled, which had quietly
turned six of those files into ordinary-path tests. Set `app.set("etag", false)` and name the routes
with `expectDeclarative`, guarded by `if (express.testing)` so the Express arm skips it and both arms
still print the same thing.

```js
if (express.testing) express.testing.expectDeclarative(app, ["/compiled", "/also-compiled"]);
```

`npm run test:express` is the other kind of test: it clones Express at the version in
`devDependencies`, points its entry at this source and runs its suite against it. Locally it is a
bug mine and its exit status says nothing; with `--ci`, which is how it runs in CI, it is a gate,
red on any failing test or any file without a result. Read the header of `tools/express-suite.js`
before reading its numbers: some of what it reports is Express testing its own internals, which the
clone still has, and some is internals used as public API.

Test against the **released** Express only, the one in `devDependencies`. Master is out of scope:
its unreleased behaviour changes will fail against this project by design, and the pinned suite
asserts the current behaviour, so chasing master breaks the gate it is supposed to protect.

### A member without a declaration

Anything public this project adds to the application, the request or the response needs a line in
`src/types.d.ts`, and two tests hold that. `npm run test:types` puts tsd over the declarations,
which only checks what somebody thought to write in `tests/types/index.test-d.ts`. The other half is
`tests/unit/types-surface.test.js`: it walks what the runtime actually carries, subtracts what
Express and node carry, and fails on anything left that is neither declared nor named in its list of
internals. `app.close()`, `res.aborted` and the rest of the `http.Server` surface were in the
readme and in the runtime for months with nothing in the types, which is what that test is for.

`npm run test:integrations` is the comparison suite again, with a framework on top. Nest, Next,
Astro, SvelteKit, React Router, Apollo, tRPC, tsoa, MCP and Sentry each serve one application, once on Express and once
here, and the two outputs have to match. It lives in [`integrations/`](./integrations) rather than in
`tests/` because those dependencies are frameworks rather than middlewares: heavy, installed on their
own, five of them needing their own build to run first, and none of it something `npm test` should
ask for. Read [`integrations/README.md`](./integrations/README.md) before adding a case.

It earns its keep. Two runs, two real bugs, both in the gap a hand-written test does not reach:
`req.body` was on every request where Express has none, which broke every tRPC mutation, and missing
where Express has one, which Apollo answers with a 500; and `res.writeHead` was setting headers the
way `res.set` does, so a content-type given to it came back with a charset Express never adds, on
every page Astro and SvelteKit rendered.

### A bug that is a security bug

Read [`SECURITY.md`](./SECURITY.md) before doing anything else with it, and do not open a public
issue for something exploitable. Two things it asks for are worth repeating here, because they
decide who fixes it:

- **Find out which layer it is.** Serve the same request from a bare µWebSockets.js application,
  with nothing of this project in it. If the answer is the same, the request line, the header block
  or the chunked framing is what decided it, and that is µWS's parser: it belongs at
  [uNetworking/uWebSockets.js](https://github.com/uNetworking/uWebSockets.js/issues), and no change
  here can fix it. `npm run fuzz:wire` is the tool for telling the two apart, since its oracle is
  node's parser rather than Express. Do not add a test for it that will never pass: say so in the
  report and move on.
- **Everything above the parser is ours**: routing, the request and response API, the body parsers,
  the static files, the cookies. A request that reaches a route it must not reach, or a header of
  one request affecting another, is a bug in this repository whatever µWS did with the bytes.

`fuzz:wire` already carries two documented exceptions: a pipelined request after a
`Connection: close`, which µWS has parsed out of the buffer before this project can close anything,
and a framing value µWS reads through where node refuses it, a tab after a `Content-Length` or a
parameter after `chunked`, both gone before this project is handed the header.
Add another only with the same evidence: a bare µWS application doing the same thing.

### The fuzzers

`npm run fuzz` is the third kind of test: it builds random applications, registers them on Express
and on this, and compares the answers. It is the highest-yield bug finder here. A divergence prints
the seed that reproduces it and the case shrunk to the few lines worth keeping, and it replays with
`--seed <n> --rounds 1`. Triage a run by grouping the divergences by which fields differ: one root
cause usually accounts for most of them. `--keep-going --no-shrink` is the way to get that grouping:
shrinking one case takes longer than the round that found it, so take the seeds first and shrink the
one you mean to fix.

What it finds gets fixed, with a comparison test under `tests/tests/` like any other fix. This holds
for a divergence that has nothing to do with what you were working on: the round found it, and the
next run will only find it again. When it is not going to be fixed, open an issue with what
diverges, the seed that replays it and the reason it was left, so the decision is written down
somewhere other than a terminal that has scrolled.

**All seven run on every push**, each short and on a random seed, so CI explores different ground
every time rather than repeating: twenty rounds against Express, twenty more with `--self`, ten through the
`node:http` shim, and the wire, header, session, stream and lite fuzzers under them. Red there is usually a real, pre-existing bug that the
push merely exposed: read the shrunk case before assuming the last commit caused it.

`--self` is the fourth, and it is the only one with no oracle in it. Both `npm test -- --self` and
`npm run fuzz -- --self` serve the same application twice with this framework, the reference arm
with `native routes` off so every request walks the ordinary chain. Each native registration,
compiled response and granted skip is a claim that µWS answering by itself gives what the chain
would have given, and that claim is where the bugs have been. A divergence there is a bug by
construction: the same code answered the same request two ways. Nothing about Express bounds it,
which is why it is worth running over the whole comparison corpus and not only over generated
applications, the corpus already holds the view engines, sessions, uploads and real middleware
nobody would think to generate.

Five more fuzzers take the surfaces `fuzz.js` cannot reach through `fetch`. `fuzz:wire` writes the
request bytes by hand, since undici will not send a malformed one, and its oracle is node's parser
rather than Express: serving more requests out of the same bytes than node is the desync smuggling
is made of. `fuzz:headers` puts every value that breaks a header block through the methods that
compute one, `res.cookie` and `res.location` and the rest, since `res.set` is the only door that is
already guarded. `fuzz:session` asks the same sequence twice, down one keep-alive connection and
down one connection each, so an answer that changed for having followed another request is a finding
of its own rather than a difference from Express. `fuzz:stream` calls `write`, `cork`,
`flushHeaders`, `pipe` and `end` in any order and at any distance in time, and compares the events
too. `fuzz:lite` runs one handler on `app.uwsLite` and on Express. Run the one that sits under what you changed.

A third of the handlers `npm run fuzz` draws are written as source rather than picked from a list,
which is what reaches the declarative compiler and the usage analysis: both read a handler by
parsing it, so a fixed list of shapes asks them the same questions every round. If you change
either, that is the arm that covers you, and `--self` is where its answer is checked against the
chain it stands in for.

Two differences must never be compared, because matching them would mean copying a fault:

- **A non-ascii header value.** Express hands the string to node, whose header block turns the
  character into `U+FFFD` and writes it as latin1, so `res.attachment("caffè.txt")` leaves Express
  as one corrupt byte while µWS writes proper utf-8. Both compute the same value; only the wire
  differs. Keep generated filenames and header values ASCII.
- Whatever `tests/helpers.js` already lists: `x-powered-by`, `content-length`, `transfer-encoding`.

### Measuring

Use `npm run benchmark:ab -- --against <ref>`. Do not hand-roll an A/B by checking out `src/` and
running `run.js` twice: that measures warm-up, not the change. Read the noise floor rules in
[`benchmark/README.md`](./benchmark/README.md) before quoting a number. The tool measures the
noise floor first, the same code against itself, and its last line says whether the change sits
inside it; `--no-control` skips that, and a number taken that way is not evidence. Never run
anything else on the machine while a benchmark measures: if the Express column moved between two
runs, the machine moved and the run is void.

Some changes need no benchmark at all. If the code sits behind a guard most applications never
reach, say which guard and move on. A change of one or two lines that removes real work, a native
read skipped when the answer is already known or the cheap check moved first, is taken even at a few
nanoseconds and with no benchmark that can see it, if it changes no behavior and adds no deopt. A gain
is a gain. A bigger change, that costs complexity and maintenance, is not done inside the noise.

[`tools/README.md`](./tools/README.md) covers the tools and the release script.
[`benchmark/README.md`](./benchmark/README.md) covers measuring, including why the A/B runs
pipelined by default, why a null control matters, and how a run is compared against the last one on
the same machine.
