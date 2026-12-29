# tools

Ten programs that are not the library and not its tests. Seven of them look for compatibility bugs
from the outside, one runs every check a commit needs, one guards a commit, and one publishes.

Each file's own header carries the detail, including what it got wrong before it was fixed. This is
the map.

|                                                              | what it is                                                | run it                  |
| ------------------------------------------------------------ | --------------------------------------------------------- | ----------------------- |
| [`fuzz.js`](fuzz.js)                                         | random applications, compared against Express             | `npm run fuzz`          |
| [`wire-fuzz.js`](wire-fuzz.js)                               | raw bytes, compared against node's parser                 | `npm run fuzz:wire`     |
| [`header-fuzz.js`](header-fuzz.js)                           | hostile values through the response API                   | `npm run fuzz:headers`  |
| [`session-fuzz.js`](session-fuzz.js)                         | several requests down one connection                      | `npm run fuzz:session`  |
| [`stream-fuzz.js`](stream-fuzz.js)                           | the request and the response used as node streams         | `npm run fuzz:stream`   |
| [`lite-fuzz.js`](lite-fuzz.js)                               | `app.uwsLite()` and `uwsUtils`, compared against Express  | `npm run fuzz:lite`     |
| [`express-suite.js`](express-suite.js)                       | Express's own test suite, run against this                | `npm run test:express`  |
| [`vendor-uws.js`](vendor-uws.js)                             | puts µWebSockets.js in the package, `npm pack` runs it    | `npm pack`              |
| [`packed-install.js`](packed-install.js)                     | installs the packed package in containers with no git     | `npm run test:packed`   |
| [`release-local.js`](release-local.js)                       | publishing by hand, when the workflow cannot              | `npm run release:local` |
| [`gates.js`](gates.js)                                       | the checks under "Before you commit", summed up           | `npm run gates`         |
| [`check-differential-tests.js`](check-differential-tests.js) | refuses a test left pointing at src/ by tests/singular.js | lint-staged             |

## fuzz.js

Builds a random application, registers it on real Express and on Fulmine, throws hostile URLs at
both, and compares status, headers and body. A disagreement is a compatibility bug in one of them,
and it is usually ours.

```bash
npm run fuzz                        # a few hundred rounds on a seed nobody chose
npm run fuzz -- --rounds 500        # longer
npm run fuzz -- --seed 12345 --rounds 1   # replay exactly what a past run did
npm run fuzz -- --keep-going        # do not stop at the first divergence
npm run fuzz -- --no-shrink         # every request a round disagreed on, and the round as drawn
npm run fuzz -- --port 17000        # where the arms bind, for a second run beside the first
npm run fuzz -- --self              # against itself with the optimizer off, not against Express
npm run fuzz -- --shim              # served by http.createServer(app), the path supertest takes
```

`--no-shrink` is for triage rather than for a case: shrinking one divergence takes longer than the
round that found it, and a run with `--keep-going` is easier to read grouped by what differs. Take
the seed from it and replay that one round with shrinking on.

`--self` swaps the Express arm for a second copy of this framework with `native routes` off, so
every request there walks the ordinary chain. Every native registration, compiled response and
granted skip is a claim that µWS answering by itself gives the answer the chain would have given,
and that claim is where the bugs have been: an analysis reading a pattern as narrower than it is, a
route that never gets its turn, a guard that does not fire. A divergence in this mode is a bug by
construction, the same code answered the same request two ways, and it needs no oracle, so it
also reaches the shapes Express has no opinion about. Checked by putting a known bug back and
confirming it is caught: with the wildcard fix reverted, `--self --seed 220496 --rounds 1` reports
the mounted route answering where the earlier one should have.

`--shim` serves the arm under test with `http.createServer(app)` instead of `app.listen`, so every
request and response goes through `node-shim.js` and nothing compiled can answer: there is no uWS
app to hang a native route on. It is the path supertest and `vhost` ride, and it is the one where
the hand written tests cannot compare against Express, since the corpus serves both arms the same
way. It found an error thrown after the head was out being dropped instead of closing the
connection, which the native path already did right.

Two things make it a tool rather than a lucky script. Every round is drawn from a seeded generator,
so a failure prints the seed that reproduces it. And the failure is then **shrunk**: routes and
settings are dropped one at a time for as long as the divergence survives, which turns a forty route
accident into the two lines worth pasting into `tests/`.

It runs in CI on every push, twenty rounds on a random seed, and turns that job red when it finds
something. Nothing is blocked by it: read the seed, replay it locally, and decide whether it is a
bug or something the fuzzer needs taught. Every divergence it has reported so far was a real bug.

What it draws from: route shapes including the 161 patterns lifted from `path-to-regexp`'s own test
cases, routes written as a `RegExp`, mounted routers three deep, sub-apps, `app.route()`, settings,
body parsers, static mounts, view engines, ranges, proxies, declarative-compiled routes, and the
routes the usage analysis can grant skips to, `Route` objects built by hand and dispatched from a
middleware. Every round asks `GET` and `HEAD` plus one drawn verb,
`QUERY` and `PATCH` included, since those two are the ones whose body handling is least like the
rest. A round that puts a body parser in front draws its options too, the limit, the strict mode,
the type matcher, the verify hook and the inflate switch, and one body from several shapes per
parser, the empty one, the one that cannot be parsed, a charset nobody can decode and a type the
parser must leave alone among them. A body also rides on some rounds that have no parser at all,
and goes out under a drawn `Content-Encoding`, one nobody can inflate and one that lies about the
bytes under it included. Handlers cover the response methods as well as the routing: `append`,
`attachment`, cookies with options, `clearCookie`, arrays through `res.set`, buffers, `204`, and a
body written in chunks.

**A third of the handlers are drawn as source rather than picked from that list**, statement by
statement, and built with `new Function` so the two arms run the same text. That is what reaches
the declarative compiler and the usage analysis, both of which read a handler by parsing it: a
fixed list of six literal shapes only ever asked them the same six questions. The statements are
drawn from where those two have their borders, a destructured `({ query, params }, res)`, a
template or a concatenation with a piece of the request in it, a header set twice in two casings,
a number where a string was expected, a status after the body, an `end` with an encoding, a call
after the one that answered. They shrink one statement at a time, so a printed case carries only
the calls the divergence needs. Two shapes are never drawn, because Express dies of them instead
of answering: a body written after `end()`, and an `end()` with an encoding node does not know.

A few rounds ask their requests **in flight together** rather than one after another. It is the
only way here to two requests sharing a server at the same instant, which is what a file read in
flight, a cache filling and a response pending while another answers all need.

A third of the rounds also install one or two third-party middlewares in front of everything: `cors`,
`helmet`, `cookie-parser`, `method-override`, `compression`, `response-time`, `morgan` and
`express-basic-auth`, with their options drawn too, and with the request headers each of them needs
to do anything. Both arms get the same npm package, so there is no second implementation to compare
and a divergence is our request and response surface behaving differently under code neither
framework wrote. That is the gap `integrations/` covers for whole frameworks, one layer down, and it
reaches what a generated handler cannot: `on-headers`, `on-finished`, a middleware that answers
instead of calling `next`, and a response stream somebody else writes. The headers they add,
`access-control-*`, helmet's set and `www-authenticate`, are compared here on top of the suite's
list, since injecting a middleware whose whole output is headers nobody looks at would prove
nothing.

What is compared, beyond the status and the body: **every response header** except the four that
differ by design, `x-powered-by`, `content-length`, `transfer-encoding` and `x-response-time`. It
used to be a fixed list, and the headers the generated handlers wrote themselves were never looked
at. `date` and `keep-alive` are compared by presence, as in the suite.

Three things that are not a header comparison and each hid a bug:

- **No answer is an answer.** A hang, a reset, or a response the client cannot parse is a line
  like any other now, so it is compared instead of being skipped as a request nobody could read.
  One retry absorbs the reset that belongs to keep-alive rather than to the answer.
- **The framing is checked rather than compared**, since `content-length` cannot be compared: a
  length on a 204 or a 304, a length and a chunked framing together, a length over the bytes that
  came. Those are what a client reads as the start of the next answer.
- **The default error page is compared**, on the rounds with no error handler of ours. Both arms
  run under `env` `test` and the stack is masked down to its first line, which is what the suite
  does with the same page. That is how the status and the headers Express's own final handler
  decides came under comparison at all.

An exception nobody caught is kept and named. Express dies of one, so a run that died with it lost
every round after: one from this framework is a finding, one from Express is a shape the generator
must stop drawing, and the round is skipped since its server may be wedged.

What it deliberately does not: aborted requests, TLS, and pipelined connection reuse. Nor the
middleware whose answer cannot be the same twice: `express-session` and `cookie-session` draw a
session id and an expiry from the clock, `express-rate-limit` counts across rounds, `errorhandler`
writes a stack whose frames belong to each project, `express-mongo-sanitize` throws on Express 5 with
the request class in the message, the two proxies want an upstream, and `multer` and
`express-fileupload` want a multipart body that nothing here generates.

One difference must stay out of the comparison, because matching it would mean copying a fault.
**A non-ascii header value.** Express hands the string to node, whose header block turns the
character into `U+FFFD` and writes it as latin1, so `res.attachment("caffè.txt")` leaves Express as
one corrupt byte while µWS writes proper utf-8. Both compute the same value; only the wire differs.
Keep generated filenames and header values ASCII. The rest of what is not compared is in
`tests/helpers.js`: `x-powered-by`, `content-length` and `transfer-encoding`.

Three more are differences this project has looked at and decided to keep, the way `fuzz:wire` keeps
`closeThenPipelined`. Each is narrow and one named function, so a reader can see what it excludes:

- **A header set after `res.write()`**, `headerAfterWrite`, decided on 2026-09-11. Express flushes
  the head inside `write()`, so a header written after one throws there and the socket goes. Here
  the head is queued and leaves on the next tick, so the same header is taken and the request is
  answered. It takes a handler that writes and then sets a header, Express answering nothing at all,
  and this framework answering.
- **A throw after a finished send, behind a method override**, `errorAfterFinished`, decided on
  2026-09-20. A middleware turns the GET into a HEAD, the handler sends and throws: the answer went
  out without a body, and Express's final handler destroys the socket, so the client fails at once.
  Here the response is complete, and uWS forbids closing a connection after `end()`, so the client
  waits for a body the HEAD never carries. It takes that pair of callbacks, Express with no answer
  and this framework with a timeout. Seeds 2370023460 and 2482457560.
- **A 205 cut after `res.write()`**, `resetContentCut`, decided on 2026-12-25. The handler writes and
  then fails, and both destroy the socket. Node's cork decides whether Express's head had left, which
  the fuzzer takes as one answer because the body then fails, but fetch reads no body on a 205, so the
  head alone looks like an answer. It takes a write and then a failure, Express with a 205 and this
  framework with the connection dropped. Seed 2772073349.

It was checked the way the rest of this file is: with the exception in, three fixed bugs put back
one at a time were still reported, so it does not blind the tool. A second exception, a missing
query value written by a compiled response, went when `declarative request values` made those
bodies opt in: the fuzzer runs the default, so it never draws one.

## wire-fuzz.js

Fuzzes the bytes rather than the API. Every other tool here speaks through `fetch`, and undici will
not send a malformed request: it normalises the header block, refuses two Content-Lengths, writes
its own chunked framing. Nothing generated could reach the HTTP parser at all, which is why the
framing bug of 2026-08-16 had to be found by writing sockets by hand.

```bash
npm run fuzz:wire                        # a few hundred cases on a seed nobody chose
npm run fuzz:wire -- --rounds 2000       # longer
npm run fuzz:wire -- --seed 12345 --rounds 1   # replay
npm run fuzz:wire -- --verbose           # every case, not only the findings
```

The oracle is node's own parser rather than Express: the question is framing, and llhttp is the
reference this project is a drop-in for. Both servers get the same routes and record what they were
asked to serve, then the same bytes go to each.

The verdict is asymmetric on purpose. Serving **more** requests out of the same bytes than node, or
serving a request node refused, is reported: that is the desync smuggling is made of. Serving fewer
is µWS refusing something, which is safe, and is only listed under `--verbose`. A blind diff would
drown in the third case, since µWS is a different parser and is allowed to be stricter.

Two things beside the count. The log records **how many body bytes each handler was given**, so the
same requests framed with different bodies is a finding too: one parser gave the handler bytes the
other gave to nobody, or to the next request. Only where both bodies ended, since a request this
framework answers nothing for never ends its body either, and that is the refusing direction. And
some cases go out as **two writes with a pause between**, cut anywhere, inside a header name or one
byte into a chunk size: everything else here arrives in one packet, and a parser keeps state only
across a cut. The literal paths are registered on their own ahead of the catch-all, so the refusals
a native handler makes before any routing are reached as well.

Checked by putting a known bug back: with the framing refusal reverted, `--seed 5000 --rounds 120`
reports the appended request being served where node reads one message.

Two shapes are µWS's and stay out, each one named function so a reader can see what it excludes.
`closeThenPipelined`: a `Connection: close` and a second request in the same packet, which µWS has
parsed out of the buffer before this project can close anything. `canonicalisedByUws`, decided
2026-09-13: a framing value spelled a way µWS reads through and llhttp refuses. `Content-Length:
11\t` and `Transfer-Encoding: chunked;a=b` are both of it. `HttpParser.h` trims the OWS around
every header value before anything looks at it, and reads a Transfer-Encoding by the coding name
alone, so by the time either reaches this project the tab and the parameter are gone and the value
in hand is the one a clean request carries: there is no byte left here to refuse on, and a bare µWS
application serves the same requests out of the bytes. uNetworking keeps header handling on the
caller's side ([uWebSockets.js#1299](https://github.com/uNetworking/uWebSockets.js/issues/1299)),
and the caller never sees these.

It is checked rather than assumed, every time it fires: the same bytes written the way µWS reads
them go back to node, which has to read the requests this framework read, or differ only by
`closeThenPipelined`, which is the same parser's doing and already excluded on its own. Anything µWS
made of the bytes beyond that fails the control and is reported as before, and the widened exception
was checked the way the rest of this file is: with the framing refusal reverted, `--seed 5000
--rounds 120` still reports its ten findings.

The `chunked;a=b` half is already gone upstream. µWS answers 400 to anything but `chunked` since
v20.70.0, deliberately — _"that entirely eliminates all forms of transfer-encoding obfuscation
tricks"_, says the comment beside the check — so with the v20.71.0 pin in `package.json`
that case does not reach this exception any more. The trimming is not version bound and stays.

What µWS decides before any of this can see it, measured against node with
[Http11Probe](https://github.com/MDA2AV/Http11Probe) on 2026-08-18: a request line it cannot parse
answers 505 rather than 400, an HTTP/1.0 or HTTP/0.9 request the same, a header with an empty name
is dropped rather than refused, and chunk framing node rejects, a leading space in the size, OWS
after it, a missing final CRLF, is accepted. Express scored 147/157 there and this scored 125/157;
the two of those 27 differences that were reachable from JavaScript, a non-ascii and an overlong
target, are refused here now and the score is 128/159. The rest is the parser: SECURITY.md puts it
out of scope and explains how to check which layer a finding is in.

## header-fuzz.js

Hands every value that breaks a header block to every response method that computes one, and
compares the bytes against Express.

```bash
npm run fuzz:headers                        # every value against every writer
npm run fuzz:headers -- --filter cookie     # only the writers whose name contains this
npm run fuzz:headers -- --verbose           # every case, not only the disagreements
```

`res.set()` refuses a value that would split the response, and tests cover it. The other door is the
methods that write a header nobody typed: `res.cookie`, `res.location`, `res.redirect`,
`res.attachment`, `res.download`, `res.vary`, `res.links`, `res.type` and the jsonp callback name
all compute one out of something the request carried. A CRLF getting through any of them ends the
header and writes what follows as a header of its own.

The **name** side is swept too, which nothing did while the values were: the same values through
`res.set`, `res.append`, `res.setHeader`, `res.removeHeader`, the object form of `res.set` and
`res.writeHead`, as the name rather than the value. A name that is not a token has to be refused by
node's rule whichever method carries it, and nothing under a refused name may reach the block. A
chunked body is read back as the bytes it carried, since a length against chunks is the one framing
difference `tests/helpers.js` records as by design.

Raw sockets on both sides, because `fetch` parses the answer and an injected line is a header to
undici rather than a finding. The cross product is a few hundred cases, so it sweeps rather than
samples: no seed, no shrinking, every case is already one line. Every value is ASCII, for the reason
`fuzz.js` gives above.

Checked by putting a known bug back: with the value check and the unwritable-header drop both taken
off for one header name, `--filter set` reports `INJECTED` and prints the `x-injected` header on the
wire. It found the cookie package's 1.x wording reaching an application where Express's 0.7 wording
would, which is what pinned that dependency to the version Express uses.

## session-fuzz.js

Several requests down one connection, which is the thing every other tool here throws away.

```bash
npm run fuzz:session                          # a few hundred sequences on a seed nobody chose
npm run fuzz:session -- --rounds 500          # longer
npm run fuzz:session -- --seed 12345 --rounds 1   # replay
npm run fuzz:session -- --keep-going          # do not stop at the first finding
```

Each round draws a small application and a sequence of requests, and asks them twice: once down one
keep-alive connection in order, once a connection each. That gives two verdicts, and they are not
the same question. `express.shared[i]` against `fulmine.shared[i]` is an ordinary compatibility bug.
`fulmine.shared[i]` against `fulmine.fresh[i]`, where express agrees with itself, is **state**: an
answer that changed for having followed another request, which is a header map, a parsed query, a
set of matched verbs or a response's locals kept one request too long.

The connection really is one: an agent with `maxSockets: 1` and keep-alive on, and the sockets are
counted, so a round that quietly opened a second one is reported rather than passed.

What the plan carries beside the routes: a **router mounted on a prefix** holding some of them,
since the base url and the stack of prefixes a mount leaves behind are the kind of thing kept one
request too long; the npm **compression**, which patches `write` and `end` and keeps a stream of
its own per answer; and **headers sent twice**, `x-dup` and `cookie` and now and then
`content-type`, which node joins by its own rules, with a comma for most and a semicolon for
cookie, and keeps the first for `content-type`.

Checked by putting a known bug back: with `res.locals` made one object for the whole process,
`--rounds 20` reports STATE in three of them. It found `res.sendStatus(204)` answering with a
body and a Content-Length of ten on a compiled route, which a client frames as bodiless: those ten
bytes were read as the start of the next answer on the connection.

## stream-fuzz.js

The request and the response used as node streams, which the handlers of the other fuzzers do in one
or two known ways only.

```bash
npm run fuzz:stream                          # a thousand programs on a seed nobody chose
npm run fuzz:stream -- --rounds 5000         # longer
npm run fuzz:stream -- --seed 12345 --rounds 1   # replay
npm run fuzz:stream -- --keep-going          # do not stop at the first finding
npm run fuzz:stream -- --shim                # served by http.createServer(app)
```

Each round draws one request and one handler. The handler is a list of calls: `write` with a string, a
Buffer, an encoding or a callback, `cork`, `flushHeaders`, `writeHead`, and one of the ways to finish,
`end` with or without data, called twice, `pipe` or `pipeline`. Between a call and the next there is
nothing, a tick, a `setImmediate` or a timer, since most of the bugs here are about time. The request
body is read in nine ways, comes with a length or chunked, and in one packet or two. Some rounds have a
`Content-Length`, some a `compression()`, and in some the client waits before it reads.

What is compared: the status, the headers, the body, whether **a second request down the same
connection is answered**, and **the events**: `finish`, `close`, `error`, the callbacks, and
`headersSent` and `writableEnded` after each call. A program that disagrees runs again alone, so a
difference that only the load makes is printed but is not a finding, and then it is made smaller.

What it does not compare:

- **The order of the events.** Here `finish` and `close` are emitted inside `end()`, in node after it.
- **Callbacks and `writableEnded` under `compression()`.** The npm package calls no callback, ours
  does, and ours can have the whole answer done inside `end()`.
- **An `uncork()` without its `cork()`**, which is never drawn: node's own response never ends after it.
- **The callback of a second `end()` called later.** Node gives it an error, here it gets none.

It needs a node whose own `end()` sends what `cork()` holds: 22 and the first 24 lose it, and there the
Express arm is the wrong one.

Checked with the source of 5.35.1: 370 programs of 1500 disagreed. Eight bugs were found writing it, and
the first was a `cork()` followed by `end()`, which sent an empty 200.

## lite-fuzz.js

`app.uwsLite()` and `express.uwsUtils`, which no other fuzzer reaches: Express has neither, so nothing
was comparing them.

```bash
npm run fuzz:lite                          # a thousand programs on a seed nobody chose
npm run fuzz:lite -- --rounds 5000         # longer
npm run fuzz:lite -- --seed 12345 --rounds 1   # replay
npm run fuzz:lite -- --keep-going          # do not stop at the first finding
npm run fuzz:lite -- --trace               # print each seed, for the ones that end the process
```

The docs say that the handler of a lite route works as it is on an Express route, so each round draws one
route and one handler and runs it three times: over µWS, on the same route behind
`http.createServer(app)`, and on real Express with the parser the route declares. What is drawn is the
part of Express the docs list: the seven bodies, `limit`, `compress`, `headers`, `use`, the methods of
`req` and `res`, one of the ways to answer, and a request with odd parameters, queries and bodies. One
round in four is a raw route that reads the body and answers with `uwsUtils`. The status, the headers, the
body, what the handler read and a second request down the same connection are compared.

What it does not compare:

- **`ETag` and `X-Powered-By`**, which a lite route does not write.
- **What follows a 413.** Here the connection closes, and that can take the answer with it.
- **A repeated or an empty request header** on a route that does not keep all of them.
- **A compressed 204, 205 or 304** that `write()` or `end()` give a body. The compression module describes it.

The first runs found about twenty differences. The worst were `res.end(5)`, which ended the process,
`req.url` written as `/r?undefined` without a query, and the body of a `204` from `uwsUtils.send()` read
as the next answer.

## express-suite.js

Clones `expressjs/express` at the tag matching the installed `express` devDependency, swaps its
`index.js` for one that requires `src/index.js` from here, and runs mocha one file at a time.

```bash
npm run test:express                    # every file
npm run test:express -- res.sendFile    # only the files whose name contains this
npm run test:express -- --express       # the same run against Express itself, as a control
npm run test:express -- --verbose       # print mocha's output for the files that failed
npm run test:express -- --ci            # red on any failure
npm run test:express -- --refresh       # throw the clone away and take it again
```

It was a bug mine first and became a gate second. With `--ci` it is red on any failing test, any
file without a result, or a moved Express tag, which is possible only because the count reached
1130 passing and **zero** failing (1153 now, at Express 5.3.0): a nonzero floor would need a list of expected failures, and that
rots the moment either project moves.

Two caveats keep their marks in the table. Rows marked `lib` are tests that import Express's own
`lib/`, so they exercise Express as much as us. Rows marked `exit` hung at exit on Windows, which is
a libuv bug in Node 24 and later rather than a test failure: the summary had already been printed,
and the counts are good.

## release-local.js

**Not how releases are made.** `.github/workflows/release.yml` does that, either dispatched from the
Actions tab or triggered by a pushed tag, and that is the path to use.

This is for the case the workflow cannot fix by itself: a release that got half way, with the
version bumped and the tag pushed and then npm refusing the package. Rerunning the workflow will not
republish a tag it has already seen, and `npm publish` by hand skips every check.

```bash
node tools/release-local.js 5.3.0 --dry-run      # rehearse, change nothing
node tools/release-local.js 5.3.0
node tools/release-local.js 5.3.0 --skip-tests   # after a publish that failed at the end
```

Everything that can fail happens before anything becomes public, and the tag is pushed only once npm
has accepted the package.
