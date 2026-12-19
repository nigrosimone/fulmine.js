---
pageClass: fm-examples
description: "Runnable examples of what fulmine.js does beyond Express: cluster, WebSockets, socket.io, MCP, compression, pre-compressed static files, HTTPS, PROXY protocol, tracing."
---

# Examples

Pick a task to see the code and the command to run it. Each example is a single file in the
[examples directory](https://github.com/nigrosimone/fulmine.js/tree/main/examples).

## Routing and requests

- [**Test the fast path** `express.testing.expectNative()`](./fast-routes.md)
- [**Add a raw µWS route** `app.uws.get("/health", (res, req) => ...)`](./uws-route.md)
- [**Add a lite route** `app.uwsLite.get("/users/:id", (req, res) => ...)`](./uws-lite.md)
- [**Read a JSON body on DELETE** `app.set("body methods", ["DELETE"])`](./body-methods.md)

## WebSockets and MCP

- [**Add WebSockets to an Express app** `app.ws("/room/:id", { open, message })`](./websocket.md)
- [**Run Socket.IO on uWebSockets.js** `io.attachApp(app.uwsApp)`](./socket-io.md)
- [**Serve MCP over Streamable HTTP** `StreamableHTTPServerTransport`](./mcp.md)

## Deployment and scaling

- [**Run one process per core on a single port** `express({ cluster: "auto" })`](./cluster.md)
- [**Size a database pool per worker** `app.cluster.share(40)`](./cluster-pool.md)
- [**Serve HTTPS** `express({ uwsOptions })`](./https.md)
- [**Read a client IP behind a proxy** `app.set("trust proxy protocol", true)`](./proxy-protocol.md)
- [**Shut down gracefully** `app.close()`](./graceful-shutdown.md)
- [**Run on node:http, node:http2, Bun or Deno** `http.createServer(app)`](./node-http.md)

## Compression and static files

- [**Serve prebuilt .br and .gz files** `express.static(dir, { preCompressed: true })`](./static-precompressed.md)
- [**Compress responses on the fly** `app.use(express.compression())`](./compression.md)

## Monitoring

- [**Inspect routing in Server-Timing** `app.use(express.serverTiming())`](./server-timing.md)
- [**Trace requests with diagnostics_channel** <span>`express.router.request` and `http.server.*`</span>](./monitoring.md)

## Command line

- [**Migrate an Express app** `npx fulmine.js migrate`](/migrating)
- [**Inspect routing decisions** <span>`npx fulmine.js profile` and `explain`</span>](/performance)

For routers, view engines, sessions and uploads, the [Express documentation](https://expressjs.com/) also applies to Fulmine.
