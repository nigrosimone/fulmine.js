---
description: Review the differences between Fulmine.js and Express 5, including server behaviour, request handling, TLS and native uWebSockets.js limitations.
---

# Differences from Express

What the two servers answer on the wire, probed from outside, malformed input and smuggling
attempts included: [fulmine.js on http-probe.com](https://www.http-probe.com/servers/fulmine-js.html)
against [express](https://www.http-probe.com/servers/express.html).

## Server and headers

- `app.listen()` returns the app rather than a separate server object, and the app answers as an `http.Server`: `app instanceof http.Server` is true, which is what the graceful shutdown wrappers and the connection trackers look for. There is still no node server underneath, the socket belongs to µWS, so what is answered is the surface and not the plumbing. There: `close()`, `address()`, `listening`, `getConnections()`, `ref()`, `unref()`, `setTimeout()` and the `keepAliveTimeout` family. Not there: nothing emits `connection` or `upgrade`, `request` only while node:http's server channels have subscribers ([Monitoring](./monitoring.md)), `getConnections()` counts the requests in flight rather than sockets, and the timeouts belong to µWS, which closes an idle HTTP connection after 10 seconds and has no option to change it. Anything that wants to serve its own protocol on the socket, socket.io being the usual case, still wants `app.uwsApp`. Runnable: [`examples/graceful-shutdown.js`](../examples/graceful-shutdown.js).
- `x-powered-by` is disabled by default. Express sends `X-Powered-By: Express` unless you turn it off; Fulmine does not send it unless you turn it on with `app.set("x-powered-by", true)`. The header only tells anyone asking which framework is running.
- **Header names go out in lowercase.** `res.set("X-Custom", "a")` writes `x-custom: a`, on `app.listen()` and on `http.createServer(app)` alike, and `res.getRawHeaderNames()` returns them lowercased too. The order is not Express's either: `Date` and `Content-Length` come last, written by µWS. Header names are case insensitive and the order of different headers means nothing, so a client sees no difference; a test that compares the raw text of the head does.
- **`Keep-Alive` says `timeout=10`, not `timeout=5`.** It is µWS's idle timeout for HTTP, fixed in its C++, where node's default `keepAliveTimeout` is 5 seconds. Through `http.createServer(app)` node writes its own pair, so there it is `timeout=5` as on Express.
- **A `204` never carries a `Content-Length`.** Express sends the one the application sets, so a CORS preflight answered by `cors` has `Content-Length: 0` there and no length here. [RFC 9110](https://www.rfc-editor.org/rfc/rfc9110#section-8.6) says a server must not send it with a `204`, and a client does not need it: a `204` has no body by definition.

## Query strings and request bodies

- **`req.query` is not an `Object.create(null)`.** As on Express nothing of `Object.prototype` is reachable from it, so `req.query.toString` is `undefined` and `?__proto__=x` is a plain key, and it prints the same in `console.log`. But `Object.getPrototypeOf(req.query)` is an empty null-prototype object and not `null`, so `_.isPlainObject(req.query)` is `false`. V8 keeps such an object's properties fast where `Object.create(null)` starts in dictionary mode, and a `for...in` over the query is about 3x cheaper. The same goes for `req.body` from `express.urlencoded()`. zod, joi, yup, ajv, typebox, valibot, express-validator, celebrate, express-mongo-sanitize and hpp answer the same either way.
- request body is only read for POST, PUT, PATCH and QUERY requests by default. You can add additional methods by setting `body methods` to array with uppercased methods.

## Connection handling and errors

- **A request whose framing cannot be trusted is refused by hanging up, with no answer at all.** Node's parser refuses each of these with a `400` and Fulmine refuses the same ones: a repeated `Content-Length`; one that is not a plain count of bytes, an empty value or a count past `Number.MAX_SAFE_INTEGER` included; a `Transfer-Encoding` whose last coding is not `chunked`; and a method nobody defines, which includes a lowercase one, since methods are case sensitive. µWS accepts all of them. It frames the request on the first length, or on no body at all, and it takes any token as a method, so `{"a":1}GET /path HTTP/1.1` is a request line to it. What the client sent as a body is then read as the next request on the connection: that is request smuggling, and a proxy in front disagreeing about the framing is all it takes. The answer differs from Express because it cannot be helped. µWS only skips the request it has already queued when the response is closed rather than completed, and writing the `400` completes it, so the choice is between telling the client and stopping the smuggled request. Nothing well behaved sends any of these.
- **An error after the response was ended leaves the connection open.** Express's final handler
  destroys the socket whenever an error reaches it after the head, even when the response was
  complete, so the keep-alive connection goes. uWS forbids closing a connection after `end()`, so
  here it stays open. The client sees the difference only when the response it got was not what it
  waited for: a middleware that turned a GET into a HEAD, the handler sending and then throwing,
  leaves the client waiting for the body the HEAD does not carry where Express cuts it off.
- **A body refused for its size can close the connection.** When `express.json()`, `urlencoded()`,
  `text()`, `raw()` or `multipart()` refuse a body over the limit, Express answers and then reads the
  rest of the body, however large, to keep the connection. Fulmine does the same when 256 KB or less
  is left, as Go's `net/http`. With more left, or a chunked body where the rest is unknown, the
  answer goes out with `Connection: close` and the server closes without reading the rest. Status,
  body and the error seen by an error handler are the same. A client that is still sending can get a
  reset before it reads the answer, as with nginx or Kestrel. Reading gigabytes that nobody uses, for
  thousands of clients, fills the kernel buffers. Through `http.createServer(app)` node decides, as
  on Express.
- **`finish` and `close` come before `res.end()` returns.** On Express they come a moment later, so a
  listener added after `res.end()` still hears them there and not here. The order of all the events is
  in [Cancelled requests](./cancellation.md).
- **The error of an aborted body has no `received`.** When the client hangs up in the middle of a
  body, the error handler gets the same `400` with type `request.aborted` as on Express, but µWS does
  not say how many bytes had arrived. A compressed body is reported too, where body-parser 2.4.0
  calls nobody.
- **A compiled route answers `connection: keep-alive` to a client that sent `Connection: close`.** A handler simple enough to be read at registration time is answered by µWS from a response written once at `listen()`, and that response cannot read the request. The socket still closes, so what is wrong is the header and not the transport. A response that would carry a validator is never compiled, so conditional requests behave as on Express, with one exception: `If-None-Match: *` on a GET needs no validator, and a compiled `send()`, `json()` or `sendStatus()` answers it with the full response where Express answers 304. `app.set("declarative responses", false)` turns compiling off.
- **Informational responses go nowhere.** `res.writeEarlyHints()`, `res.writeContinue()` and `res.writeProcessing()` are all there, take what node's take and throw what node's throw once the head has gone out, but nothing reaches the wire: µWebSockets.js has no API for a `1xx`. They exist so that code written for Express keeps running rather than dying on "is not a function", which is the only thing a drop-in can honestly promise here. `res.addTrailers()` is the same story, and `res.setTimeout()` and `req.setTimeout()` register the listener without changing anything, since µWS runs its own idle timeout, a fixed 10 seconds.

## HTTPS and HTTP/2

An Express app can pass its TLS configuration to Node’s `https.createServer()`.

```js
const https = require("https");
const express = require("express");

const app = express();

https
    .createServer(
        {
            key: fs.readFileSync("path/to/key.pem"),
            cert: fs.readFileSync("path/to/cert.pem")
        },
        app
    )
    .listen(3000, () => {
        console.log("Server is running on port 3000");
    });
```

To serve HTTPS through µWS, pass `uwsOptions` to the `express()` constructor.

```js
const express = require("fulmine.js");

const app = express({
    uwsOptions: {
        // https://unetworking.github.io/uWebSockets.js/generated/interfaces/AppOptions.html
        key_file_name: "path/to/key.pem",
        cert_file_name: "path/to/cert.pem"
    }
});

app.listen(3000, () => {
    console.log("Server is running on port 3000");
});
```

Runnable: [`examples/https.js`](../examples/https.js).

- This also applies to non-SSL HTTP too. Use `app.listen()` rather than creating a server by hand. `http.createServer(app)` does work, because the app is a request listener like Express's and answers node's requests through a shim, which is what lets `supertest`, `vhost` and anything else that calls an app keep working. But it serves those requests through `node:http` rather than through µWS: on the hello world of fastify/benchmarks that is about 1.5x Express, against 4.6x through `app.listen()` ([the numbers](./compare.md#express-on-bun)). It is there for compatibility, not for speed.
- **HTTP/2 works, Express crashes there.** `http2.createSecureServer(options, app)` serves the app through the same shim, see [node:http2](./examples/node-http.md#http-2). It is node's HTTP/2, not µWS, which has none.

## Runtime requirements and limits

- **Node 22, 24 and 26, not every version above 22.** µWebSockets.js ships one prebuilt binary per Node ABI and skips the odd lines, so Node 23 and 25 have no binary to load and fail at `require`. `npx fulmine.js verify` says which binary this machine wants and whether it is there. The odd/even model ends with Node 26, so the gap closes on its own.
- **On Node 22, do not keep the user of a request with `AsyncLocalStorage.enterWith()`.** The value stays for the next requests, also on other connections, so a request without a login can see the user of another one. With Express on Node 22 this happens only on the same connection. Use `run(user, next)`, or start Node 22 with `--experimental-async-context-frame`. Node 24 and 26 do not have the problem, unless they run with `--no-async-context-frame`.
- The request line and the headers can take 16384 bytes, the same limit as Node, and `--max-http-header-size` moves it here too. More than that answers 400 and not 431. `UWS_HTTP_MAX_HEADERS_SIZE` in the environment sets it for this server only. In a worker thread it has to be set before the process starts, otherwise the limit there is 4096 bytes.
- uWebSockets drops a request whose body arrives slower than 16KB/s, and the timeout is not reachable from JavaScript, while Node.JS waits as long as the client needs. Uploads over very slow connections can therefore fail here and succeed on Express. A body stalled for 5 seconds still completes; one stalled for 12 seconds gets its socket reset at around 11.8 seconds.

## HTTP/3

There is an `http3: true` option, inherited from Ultimate Express, that asks µWebSockets.js for its experimental HTTP/3 app. **It is guarded off with the currently pinned µWS build**: asking for it throws a clear error, because the underlying `H3App` segfaults during construction on Linux, verified with µWS alone before a single request is served. On Windows the listener does come up, but nothing answers over QUIC that we could verify, and shipping an option that works on no deployable platform helps nobody. A skipped canary test probes `H3App` on every CI run and will turn red the day µWS ships working QUIC in its prebuilt binaries, which is when the guard goes and this section changes.

```js
// what it would look like, once µWS's H3 support actually works
const app = express({
    http3: true,
    uwsOptions: {
        key_file_name: "/path/to/example.key",
        cert_file_name: "/path/to/example.crt"
    }
});
```
