# Benchmark suite

Compares `express` against `fulmine` scenario by scenario. The load generator is
[autocannon](https://github.com/mcollina/autocannon).

```bash
npm run benchmark:compare -- --duration 20 --output benchmark_summary.md
```

Each scenario keeps both servers up and alternates the load between them rather than running one
uninterrupted pass per arm: a discarded warmup round for each, then four measured rounds per arm
swapping which goes first, all inside the budget the single pass had. One pass per arm put
whatever the machine did between minute N and minute N+1 straight into the ratio, which is where
the run-to-run wobble of the routing rows came from; alternation puts it on adjacent rounds of
both arms, where it cancels in the per-round ratio, the same design that makes `ab.js` readable
on a machine that drifts, and the warmup is that tool's other lesson, a first round on cold
servers far from every round after it. Four rounds is even on purpose: two rounds per order, and
the published speedup is the average of the two middle ratios, so a drift that inflates one order
and deflates the other cancels while one bad round still gets dropped. That speedup is not
exactly the quotient of the two req/sec columns, which stay plain averages of the rounds. Below
`--duration 15` the rounds would shrink under 3s, where the connection ramp eats the round, so it
falls back to a single pass per arm.

One scenario at a time:

```bash
npm run benchmark:compare -- --duration 20 --scenario hello-world
```

Declarative responses are off while measuring, so the comparison is between two frameworks doing
the work rather than between one of them and a response uWS wrote at startup. To measure what that
shortcut is worth instead, turn it on:

```bash
FULMINE_DECLARATIVE=1 npm run benchmark:compare -- --duration 20 --scenario hello-world
```

Measured on a route simple enough to be compiled, it is worth around a fifth more throughput once
the load generator is no longer the bottleneck. Without pipelining, autocannon saturates first and
both sides read the same. It is paid for with chunked framing and no `Content-Length`.

## The shim against node:http

Bun and Deno serve this framework through their `node:http`, and so does `http.createServer(app)` on
Node. `--shim 1` measures that path against `node:http` with a handler written by hand, which is the
floor: the closer the ratio is to 1.00x, the less the shim costs.

```bash
npm run benchmark:compare -- --shim 1 --duration 20
npm run benchmark:ab -- --against main --shim     # a change to the shim, against main
```

Only the scenarios with a `nodeHttp(req, res)` handler take part, since `node:http` has no router.
The handler does the same work by hand and has to answer the same status and body, which the
harness checks as for the other rows. The ratios go to `benchmark_history_shim.json`, apart from the
main ones.

## Comparing two revisions of this project

`run.js` answers "how does this compare to Express". `ab.js` answers a different question: "did
the change I just made move anything".

```bash
npm run benchmark:ab -- --against main
npm run benchmark:ab -- --against main --scenario routes-1000 --rounds 9
npm run benchmark:ab -- --null           # same code on both sides
npm run benchmark:ab -- --against main --no-control   # the change alone, twice as fast, not evidence
```

It puts the other revision in a `git worktree` inside the repo, so both trees can be loaded at
once and node_modules still resolves, starts a server from each, and then **alternates the load
between them round by round**, swapping which one goes first. The figure to read is the median of
the per-round ratios.

Measuring one revision and then the other does not work on a machine that warms up or throttles,
and the tool can show you why: `--null` puts the same code on both sides, so whatever it reports
is noise. On the laptop this was written on, `--null` lands within about 2% of 1.0 once the two
warmup rounds are discarded, and reported 0.65x per-round before they were. **If a change moves
the median less than `--null` does on your machine, it did not move anything this can see.**
`--against` runs that `--null` itself, first, and its last line says which side of the floor the
change landed on: "within the noise" is the answer more often than not.

Two rounds are run and thrown away first. Whichever server is hit first is hit cold, and without
that the first recorded round came out 60% away from every round after it.

**Nine rounds do not resolve one percent.** A change measured at 0.98 over nine rounds, which read
as a real regression next to a `--null` median of 0.999, came back at 0.996 over fifteen. The median
of nine per-round ratios still wanders a percent or two on its own, so a result under about 3% needs
`--rounds 15` before it is worth believing, and a `--null` run from the same sitting to read it
against. Nine is for telling 1.2x from 1.0.

**"From the same sitting" is the load-bearing part.** The floor is not a property of the machine, it
is a property of the machine right now. The same laptop, the same command, the same day: `--null`
over fifteen rounds read 0.999 with a spread of 0.96 to 1.05 in the morning, and 1.020 with a spread
of 0.61 to 1.20 in the evening, with the absolute throughput swinging between 20k and 54k inside a
single run. A -3.5% measured in that second sitting says nothing at all. So a `--null` is not a
number to look up once and quote later; it is run next to the thing being measured, or the thing
being measured is not evidence.

When the machine is like that, throughput is the wrong instrument entirely. `profile.js` reports the
CPU microseconds the server spends per request, and a noisy neighbour stealing cycles lowers
throughput without changing how much work a request costs, so it survives conditions that make this
harness useless.

### When the load generator is the limit

autocannon is one thread, and on a fast route it runs out before the server does even with
pipelining. `--workers` gives it more:

```bash
npm run benchmark:ab -- --null --workers 2
npm run benchmark:ab -- --against main --workers 2
```

Measured on 2026-12-27 on `routing/hello-world`, on a four-core Linux container: with one thread the
generator was at 103% of a core and the server at 71%, and a handler slowed down on purpose read 16%
slower. With two threads the same handler read 63% slower and throughput went from 129k to 263k.

It takes a ceiling away, it does not quiet the machine: a slowdown of about ten percent stayed inside
the noise with one thread and with two. The default is one, since the threads need free cores: run
`--null` with each and keep the one that spreads less.

How many to use depends on the machine, so try it on yours. If one more thread gives more req/s, the
generator was the limit: keep adding until the req/s stop growing, and leave a core for the server.
As an example, one laptop with Windows, 4 cores and 8 threads, on 2026-12-28, `routing/hello-world`,
nine rounds, with a handler slowed down by 5 microseconds on purpose:

| threads |  req/s | slowed handler read | same code, middle half of the rounds |
| ------- | -----: | ------------------: | -----------------------------------: |
| 1       |  77.7k |                 +7% |                          -1% to +10% |
| 2       | 123.1k |                -22% |                           -2% to +2% |
| 3       | 147.0k |                -36% |                           -1% to +2% |

With one thread the slowdown was not visible at all, so there three is the number to use. More than
three was not tried.

`run.js` takes `--workers` too, and CI passes 2. One run of each on 2026-12-27, on GitHub's four-core
runners, against the earlier one-thread runs of main on the same cpu type:

| threads | cpu       | eight cheap rows, ratio against one thread | `routing/hello-world` | median spread of the rounds |
| ------- | --------- | -----------------------------------------: | --------------------: | --------------------------: |
| 1       | EPYC 9V45 |                                      1.00x |        1.21x to 1.20x |                        4.1% |
| 2       | EPYC 9V74 |                                      1.65x |        1.24x to 2.13x |                        9.4% |
| 3       | 8573C     |                                      1.66x |        1.21x to 2.44x |                        6.9% |

The eight rows are `hello-world`, `api-endpoint`, `api-mixed`, `query-string`, `nested-routers`,
`json-small`, `json-plain` and `body-json-echo`. The server did not get faster: it had room that one
thread could not fill, and a regression that fitted in that room did not show. A third thread added
nothing on those rows. With two, the rounds spread wider than the 6% to 7% of the one-thread runs on
that cpu. The history keeps runs made with a different number of threads apart, and the table says
the number next to the runner.

### A unix socket for a small change

`--socket` puts both arms of `ab.js` on a unix socket, on Linux and macOS:

```bash
npm run benchmark:ab -- --against main --workers 3 --socket
```

The transport costs less there, so the same change is a bigger part of each request. In WSL on
2026-12-28, on `routing/hello-world` with three threads, the server spent 6.9 us of CPU per request
over TCP and 5.0 us over the socket. It gives more signal, not less noise: the same code against
itself did not clearly spread less. Both arms are Fulmine, so the reason `run.js` stays on the port,
in [a unix socket instead of a port](#a-unix-socket-instead-of-a-port), is not a problem here.

### A node flag instead of a revision

`--node-options` starts the candidate server with flags of its own and leaves the baseline alone, so
the same code runs on both sides and only the flag differs. The control is the same command without
it.

```bash
npm run benchmark:ab -- --null --rounds 15 --node-options "--max-semi-space-size=64"
```

There is nothing in that flag, the one usually suggested for a server that allocates a lot, measured
on 2026-08-20 on `routing/api-endpoint`: `=64` read 1.0105 between controls of 0.9952 and 0.9853 from
the same sitting, and `=1`, which should have hurt, read 0.9918. The profiler says why, and it is the
reading to keep: the garbage collector is 381 us per thousand requests against 15.0 us of CPU per
request, 2.5% of it, on a row that is 62% idle. Collecting on both servers between the warmup and the
measured rounds was tried in the same sitting and did not narrow the spread either.

### Allocation regression tests

`npm run test:performance` gates allocation budgets in CI on Linux x64, Node 26.11.1.
It checks retained heap, temporary allocations, and native abort-handler handles.
`request-allocations.test.js` does it for whole requests on a real server, the HttpArena routes
included: heap read in the µWS handler every thousand requests, a client in another process.
Heap probes run without JIT or coverage, with fixed young-generation bounds; GC inside
an allocation sample invalidates it. Budgets do not measure throughput. Runtime upgrades
require recalibration and a failing check against the previous implementations.
`v8-steady-state.test.js` warms a server on a mix of requests, then turns `--trace-deopt` on: a
deopt in `src/` after that, or a hot function that is not TurboFan code, fails it.
`young-generation.test.js` keeps the young generation under 12 MB under keep-alive load through
compression, with brotli and without.

## Where the time goes

```bash
npm run benchmark:profile -- --scenario api-endpoint
npm run benchmark:profile -- --scenario api-endpoint --against main --rounds 5
```

Self time by function, in microseconds of CPU per thousand requests, for one revision or for two side
by side. Work that stops happening shows up here as a number falling even where `ab.js` reads the
change as noise, which is what the ETag change of 2026-08-02 did: 0.9871 through `ab.js`, and the
hashing path visibly smaller here.

Idle is left out of the total, since a change that removes work leaves the server idle for longer and
every untouched function would otherwise look as though it had got faster with it. What is reported
is the median of several rounds, with the spread beside it: between two runs of the same code,
functions nobody had touched moved on their own, so anything smaller than that spread is not a
result. Samples have been weighted by the profiler's own timeDelta since 2026-08-15, and a number
printed before that date does not compare with a new one.

`--allocations` reports bytes per request instead, by the function that allocated them and with what
the collector already took included. It takes the same options:

```bash
npm run benchmark:profile -- --scenario api-endpoint --allocations
npm run benchmark:profile -- --scenario api-endpoint --allocations --against main
```

Read the total first. It is steadier than time, while a row can move to its caller when V8 inlines
the function. And it is not time: fewer bytes are not always a faster request, so a change
found here still has to be measured for speed. It sees JavaScript's heap and not uWS's buffers. The
budgets CI enforces are `test:performance`'s, see above, this is for finding out who allocates.

The settings are `benchmark/server.js`'s, the same ones `run.js` measures under: the ETag,
`x-powered-by` and the declarative compiler are off on both arms, so what is measured is the
framework doing the work rather than what a default application would pay.

## Lite JSON responses

The `lite-json-*` scenarios register `app.uwsLite` routes on Fulmine and the same handler on
Express, with compression middleware where enabled. They reuse `json-list`'s dataset and build
the response objects on every request. These are HTTP scenarios, without TLS or clustering.

| Scenario             | Payload  | Compression                                                 |
| -------------------- | -------- | ----------------------------------------------------------- |
| `lite-json-plain`    | One item | Disabled; control for the response path without compression |
| `lite-json-identity` | One item | Enabled, with no Accept-Encoding header                     |
| `lite-json-small`    | One item | Brotli negotiated; below the default compression threshold  |
| `lite-json-gzip`     | 25 items | gzip, default options                                       |
| `lite-json-brotli`   | 25 items | Brotli, default options                                     |

`lite-text-unicode` sends a fixed string of 768 UTF-16 code units but 1216 UTF-8 bytes with
Brotli requested. It isolates the byte-length check: the response crosses the 1024-byte
compression threshold even though its JavaScript string length does not.

The 25-item responses are above the compression threshold and below the synchronous compression
limit. Compare revisions on each scenario; the rows have different payloads and are not a comparison
of encodings. For example:

```bash
node benchmark/ab.js --against HEAD --scenario lite-json-identity --rounds 15
node benchmark/ab.js --against HEAD --scenario lite-json-gzip --rounds 15
```

Each command runs its null control first. Run them one at a time, with no other load. These rows
exercise the lite response path; the `arena-baseline-*` and `json-list-*` scenarios use ordinary
Express-style routes.

## HttpArena workloads

`arena-baseline-get` and `arena-baseline-post` isolate the GET and Content-Length POST
arms of HttpArena's baseline. The published profile also rotates chunked POST requests, so neither
scenario alone reproduces its score. `json-list-identity` adds compression middleware to the JSON
list with no Accept-Encoding, the application path exercised by JSON TLS; this local scenario uses
plain HTTP and the suite's fixed dataset, so it does not measure TLS or reproduce the published load.

Use `node benchmark/ab.js --against HEAD --scenario json-list-identity --rounds 15` for a change
with its same-sitting null control. Compare GET and POST separately when changing a shared path.
Published HttpArena results from different runs are a target for investigation, not an A/B result.

The identity middleware's retained heap can be isolated from the HTTP workload:

```bash
node --expose-gc benchmark/identity-allocation.js --null
node --expose-gc benchmark/identity-allocation.js --against HEAD
```

`--against` defaults to `HEAD`; `--null` uses the working tree on both arms. Each arm installs the
middleware on 50,000 synthetic GET responses without Accept-Encoding, retaining those responses
until after explicit GC. Two warmup rounds are discarded, then fifteen rounds alternate which arm
runs first. Run this by itself: it shares the A/B harness's temporary worktree with the other tools.

`bytesPerPendingResponse` is the heap retained by the synthetic request, response and middleware
hooks after GC. A reduction here is fewer bytes kept alive by that path, not the percentage saved
on a complete response or the server's total RAM. The script also reports installation time and CPU
per operation, their per-round values and `allocationSpeedup`; those timings need the same-sitting
null control and do not establish HTTP throughput or latency gains. Use the `json-list-identity`
scenario above to measure the application path.

## Writing a scenario

A scenario module exports the route setup and, when the request is anything other than a plain GET,
the request itself:

```js
module.exports = {
    name: "middlewares/body-json-4kb",
    path: "/abc",
    load: {
        connections: 200, // default 200
        workers: 2 // generator threads, at least this many whatever --workers says, default 1
    },
    request: {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ n: 1 })
        // or bodyRepeat: { char: "a", count: 4 * 1024 * 1024 }
    },
    bound: {
        // only for rows whose ratio is capped by work neither server performs
        by: "JSON.parse of a 512 KiB body",
        ceiling: "~1.02x"
    },
    setup(app, express, context) {
        app.post("/abc", (req, res) => res.send("ok"));
    },
    // optional: the same answer on node:http by hand, for --shim
    nodeHttp(req, res) {
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end("ok");
    }
};
```

`request` is deliberately one definition rather than two. It used to be a `verify` block here and a
separate `wrk` lua script, and when one of the scripts was renamed the load run quietly fell back to
`GET /` and measured a 404 for 34 published runs while validation kept passing.

## What the harness checks before it measures

- Both servers must answer the scenario's request with the same status and the same body hash.
  A mismatch marks the row and is reported under the table.
- A run that produces any non-2xx/3xx response fails rather than publishing a number.
- Socket errors and timeouts are reported under the table. Throughput measured alongside them
  reflects the generator as much as the server.
- Rows declaring `bound` are marked, with the reason and the arithmetic ceiling, so a ratio near
  1.0x reads as "this scenario cannot show a difference" rather than "these servers are the same".

## Reading the output

`NODE_ENV=production` matters: without it template engines run in debug mode and recompile the view
on every request, and `engines/art` ends up measuring the template compiler rather than either
server. Every benchmark server gets it unless `NODE_ENV` is already set in the shell.

Absolute req/sec are not comparable across runs. GitHub's runners vary enough that the same code
measures 15k or 28k req/sec on the same row, so never read two runs' throughput against each other.

The speedup is the one figure that travels, because both arms ran on the same machine in the same
run: a slow neighbour or a warm cache moves them together and the ratio holds still.

## Comparing against the last run

Each run writes its ratios to `benchmark_history.json` and, if a previous run's file is there,
reports what moved since. In CI the file travels as the `benchmark-history` artifact: the workflow
downloads it from the last green run **on main**, so every run is read against the same baseline
rather than against whatever ran before it.

```bash
npm run benchmark:compare -- --duration 20            # reads and writes benchmark_history.json
npm run benchmark:compare -- --history none           # off
npm run benchmark:compare -- --history /tmp/mine.json # somewhere else
```

Runs are filed under machine and major node version, and only compared against one filed under the
same key. Both halves of that key have moved a ratio on their own before: the jump from node 22 to
24 was Express roughly tripling on some rows, which read as a regression here and was not one. When
no run exists for this exact cpu, the most recent one on a machine of the same shape is used and the
report says so, since a hosted runner pool holds more than one cpu and they do not agree.

The raw req/sec of both arms are kept next to the ratio. They are not comparable across runs, but
when a ratio does move they say which arm moved, which is the difference between a regression here
and Express getting faster.

Only rows that clear the ±10% noise floor are marked: :eyes: for a ratio that fell that far,
:trophy: for one that rose. Anything under it is weather: a table of a dozen ratios always has one
that moved a few percent. When the previous run was on another cpu no row is marked at all: on
2026-12-28 a commit that changed only this file came out with five :eyes:, and the only thing that had
changed was the cpu.

A ratio is two numbers and only one of them is this project, so a mark also asks fulmine's own
req/sec to have moved that far the same way. On the rows where the load generator sets the pace,
which is every routing row on a four-core runner, this arm cannot move at all and the ratio is
reporting express's wobble upside down: the 5.15.1 run flagged four routing rows 9 to 14% down
while express had risen 6 to 10% on those same rows, and the profiler read the code as flat or
faster on all four. That arm is judged against what the whole table's fast arm did, the same
division the ratio gets and with the same limit past the floor, since a change that slows every
scenario looks exactly like a slower runner.

The floor is applied after dividing out what the whole table moved against the window of the last
5 runs, when enough rows exist to measure that. A hosted runner's sessions cap the fast arm at
different heights, which moves every capped ratio together, and that shared shift says nothing
about the code: the run on `5f5fc98` flagged six routing rows 11 to 19% down on a table-wide
shift of -4.8%, while a local A/B read the change itself at 1.00. The comment prints the shift it
divided out. The division stops at the floor itself: a table that moved 10% or more as a whole is
just as easily a change every scenario pays, so those rows flag raw and the comment says only an
A/B against the previous commit can attribute the move. Each run's record in
`benchmark_history.json` also keeps the spread of its round ratios next to the speedup, so a
reader can tell a stable measurement from one that straddled two levels.

## A unix socket instead of a port

```bash
npm run benchmark:compare -- --duration 20 --socket 1     # linux and macOS only
```

Both arms move together: µWS listens through `listen_unix` and node's server does it natively, and
autocannon dials the socket instead of the port. It is there to answer one question, whether the
loopback TCP stack is part of what makes a row move ten percent between two runs of the same code,
and it is asked rather than assumed because the answer is not free either way: the two arms need not
pay the same for a change of transport, and a ratio that moves because µWS and `node:net` differ on
AF_UNIX has stopped saying anything about the frameworks.

So run it both ways and compare the **ratios**. If they agree, the socket is a cheaper transport and
the noise it removes is real. If they do not, the transport is part of what the benchmark measures
and the port stays. The Benchmark workflow can be dispatched either way from the Actions tab.

### What running it both ways answered

Both ways on the same commit (`ac5272d`), on the same runner pool, minutes apart. They do not agree,
so the port stays and the socket is kept as a diagnostic rather than made the default.

| Test                                 | over TCP | over the socket |
| ------------------------------------ | -------: | --------------: |
| routing/routes-1000-params           |    9.83x |          16.49x |
| routing/routes-1000                  |    9.60x |          15.91x |
| routing/router-mounted-params        |    7.03x |          10.86x |
| middlewares/body-urlencoded          |    4.34x |           6.27x |
| routing/hello-world                  |    2.68x |           2.60x |
| routing/middlewares-100              |    1.85x |           1.61x |
| streaming/writable-no-content-length |    1.01x |           0.93x |

Over TCP, Fulmine lands in a 42k-49k band on every row that is only routing, whatever the row asks
it to route, while Express sits at 4.5k-16k and never approaches it. A band that tight on one arm
only is a limiter rather than a result: the loopback stack and the load generator cap the fast side,
and a ratio measured under a cap is partly a measurement of the cap. Over the socket the band opens
to 61k-87k and those rows separate by how much work each one actually saves.

It moves the other way too. `middlewares-100` and the streaming rows lose ratio on the socket, and
for the same reason read from the other end: there Fulmine is already spending its budget on its own
chain or on per-byte copying, so a cheaper transport is worth more to the arm that had room to gain.

The transport is therefore part of what these rows measure, in both directions. The published
numbers stay on TCP because that is the transport a client uses, with the caveat this run makes
concrete: on routes cheap enough to reach the cap, the published ratio is a floor. These tables were
measured with one generator thread. CI now uses two, see
[when the load generator is the limit](#when-the-load-generator-is-the-limit).
