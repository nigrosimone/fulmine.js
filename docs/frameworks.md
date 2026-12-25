---
description: Run Medusa, Bull Board, Parse Server, Keystone 6 and Feathers on Fulmine.js. What changes in each, the override for Medusa and Keystone, the LiveQuery adapter for Parse, socket.io for Feathers.
---

# Medusa, Bull Board, Parse Server, Keystone and Feathers

These five ship their own Express application, build one inside, or take one from you. None of them needs a plugin
for Fulmine: what to change is below, one section each.

Bull Board is in the [integration suite](./compatibility.md#tested-frameworks), so CI runs it on
every commit. Medusa, Parse Server, Keystone and Feathers were run by hand, the same requests on Express and on
Fulmine with the same answers, with the versions written in each section. They need a database to
start, or an older Express, which is why they are not in the suite.

## Medusa

Tried with Medusa 2.25.5 on PostgreSQL. Medusa uses Express 5 from 2.23. It builds its Express app inside
`medusa start` and `medusa develop`, and has no option to hand it one. So the way in is the package
manager: an [override](./migrating.md#when-express-is-somebody-elses-dependency) makes Medusa load
Fulmine where it asks for Express. No source file of your project changes.

Run it where the lockfile is, which in the Medusa starter is the root of the workspace:

```sh
npx fulmine.js override
```

It writes the override for npm, pnpm, yarn or bun, and prints the command that reinstalls. The starter
uses pnpm 10: if you move it to pnpm 11 run [`npx fulmine.js pnpm`](./deployment.md#pnpm) too.

The answers were the same on Express and on Fulmine for the store and the admin API, a cart up to the
order, login and sessions, uploads and static files, compression, server-sent events and the admin
dashboard, in production and with `medusa develop`. The OpenTelemetry instrumentation of Medusa reads the
route names from `app.router.stack`, and finds the same ones.

Three things to know:

- Medusa puts a node server around the app, with `http.createServer`, so Fulmine answers
  [through `node:http`](./differences.md), the slower of its two ways in.
- Most of the time of a Medusa request goes in its own work and in the database. The server under it is
  a small part, so do not expect there the ratios of a benchmark that measures the server alone.
- With the experimental `MEDUSA_FF_BACKEND_HMR` flag, off by default, a route you add or change is
  reloaded, but one you delete answers until you restart.

## Bull Board

`@bull-board/express` builds its own `express()` app, and you mount its router. On Fulmine you mount
it the same way, nothing else changes:

```js
const express = require("fulmine.js");
const { createBullBoard } = require("@bull-board/api");
const { BullMQAdapter } = require("@bull-board/api/bullMQAdapter");
const { ExpressAdapter } = require("@bull-board/express");

const serverAdapter = new ExpressAdapter();
serverAdapter.setBasePath("/admin/queues");
createBullBoard({ queues: [new BullMQAdapter(queue)], serverAdapter });

const app = express();
app.use("/admin/queues", serverAdapter.getRouter());
app.listen(3000);
```

The router is a real Express application, so Express stays installed as Bull Board's dependency.
Fulmine mounts it the way Express mounts a sub-app. That needs Fulmine 5.33.1 or later: before it,
the first request to a mounted Express application crashed the process. The Bull Board docs say the
same in their [Express adapter page](https://felixmosh.github.io/bull-board/server-adapters/express).

## Parse Server

Tried with parse-server 9.11. `new ParseServer(options).app` is an Express application, and you
mount it the same way:

```js
const express = require("fulmine.js");
const { ParseServer } = require("parse-server");

const api = new ParseServer({ databaseURI, appId, masterKey, serverURL: "http://localhost:1337/parse" });
await api.start();

const app = express();
app.use("/parse", api.app);
app.listen(1337);
```

Objects, queries, users and sessions, Cloud Code functions, files and batch requests answered the
same on Express and on Fulmine. `ParseServer.startApp()` builds its own Express app and node
server, so use the code above instead of it. Fulmine 5.33.1 or later, for the same reason as Bull
Board.

### LiveQuery

LiveQuery listens for the WebSocket upgrade on a node server. On Fulmine the upgrade is answered by
µWS and never reaches node, so `createLiveQueryServer(app)` starts without an error and then never
sees a connection. Parse lets you replace the WebSocket server with `wssAdapter`, and this one is on
[`app.ws()`](./websockets.md):

```js
const { EventEmitter } = require("events");

// what Parse calls on a socket, over a µWS socket
class Socket extends EventEmitter {
    constructor(ws) {
        super();
        this.ws = ws;
        this.open = true;
    }
    send(message) {
        if (this.open) this.ws.send(message);
    }
    ping() {
        if (this.open) this.ws.ping();
    }
    terminate() {
        if (this.open) this.ws.close();
    }
    close() {
        if (this.open) this.ws.end(1000);
    }
}

class FulmineWSAdapter {
    constructor(options) {
        this.options = options;
    }
    onListen() {}
    onConnection() {}
    onError() {}
    start() {
        const sockets = new WeakMap();
        this.options.server.ws("/", {
            open: (ws) => {
                const socket = new Socket(ws);
                sockets.set(ws, socket);
                this.onConnection(socket);
            },
            message: (ws, message) => sockets.get(ws).onmessage?.({ data: Buffer.from(message).toString() }),
            pong: (ws) => sockets.get(ws).emit("pong"),
            close: (ws) => {
                const socket = sockets.get(ws);
                socket.open = false;
                socket.onclose?.();
            }
        });
        this.onListen();
    }
    close() {}
}
```

Create the LiveQuery server before `app.listen()`, so the WebSocket route is there when µWS starts,
and give it the app:

```js
await ParseServer.createLiveQueryServer(app, { wssAdapter: FulmineWSAdapter });
app.listen(1337);
```

Connect, subscribe, the create, update and leave events and the errors were the same as with
Parse's own adapter on Express, and the connection stayed up across Parse's ping and pong.

## Keystone 6

Tried with @keystone-6/core 8.3. Keystone builds its Express app inside `keystone start`, and has no
option to hand it one. So, as for Medusa, the way in is the package manager: an
[override](./migrating.md#when-express-is-somebody-elses-dependency) makes every `require("express")`
in the project load Fulmine, Keystone's own included.

```sh
npx fulmine.js override
```

or by hand, for npm:

```json
{
    "overrides": {
        "express": "npm:fulmine.js@^5"
    }
}
```

The GraphQL API answered the same on Express and on Fulmine: queries and mutations, filters,
validation errors, Apollo's CSRF check, and the 404s.

Keystone still puts a node server around the app, with `http.createServer(app)`. Fulmine answers
that too, but [through `node:http`](./differences.md), which is the slower of its two ways in: the
fast one is the app listening by itself, and Keystone has no option for that yet. One difference
from Express shows in the headers: Fulmine does not send `X-Powered-By` unless asked with
`app.set("x-powered-by", true)`.

## Feathers

Tried with Feathers 5.0.54. `@feathersjs/express` takes the Express app as second argument, so you
give it a Fulmine app and the rest of the code is the usual Feathers code:

```js
const { feathers } = require("@feathersjs/feathers");
const { default: express, json, urlencoded, rest, notFound, errorHandler } = require("@feathersjs/express");
const socketio = require("@feathersjs/socketio");
const fulmine = require("fulmine.js");

const app = express(feathers(), fulmine());
app.use(json());
app.use(urlencoded({ extended: true }));
app.configure(rest());
app.configure(socketio());
app.use("messages", new MessageService());
app.use(notFound());
app.use(errorHandler());

app.listen(3030);
```

REST calls, socket.io calls, the realtime events through channels and the errors were the same on
Express and on Fulmine. socket.io needs `@feathersjs/socketio` 5.0.54 or later: from that version
it sees the app is on µWS and attaches with `io.attachApp()` (see [WebSockets](./websockets.md#socket-io)).
Before it, `app.listen()` fails with "attach socket.io to an express request handler function".

Feathers 5 depends on Express 4, so Express stays installed next to Fulmine, but it is not used to
answer requests. Feathers 6 drops `@feathersjs/express` and is not covered here.
