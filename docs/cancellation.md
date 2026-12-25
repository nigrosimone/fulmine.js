---
description: What happens in Fulmine.js when the client goes away before the answer. The order of the aborted, close and finish events, res.destroy(), req.signal, and the body limits with their 413 and 400 errors.
---

# Cancelled requests and body limits

The client can close the connection before you answer: a tab is closed, a proxy timeout expires. The events are the ones of Express, in the same order, so the code you have works as it is.

## Stop the work when the client goes

Listen to `close` on the response, and check that you did not answer yet:

```js
app.get("/report", async (req, res) => {
    const controller = new AbortController();
    res.on("close", () => {
        if (!res.writableEnded) controller.abort();
    });

    try {
        const upstream = await fetch("https://api.example.com/report", { signal: controller.signal });
        res.json(await upstream.json());
    } catch (error) {
        if (!controller.signal.aborted) throw error;
    }
});
```

`close` comes for every response, also the good ones: `writableEnded` tells the two cases apart. It is `true` after `res.end()`, `res.send()` or `res.json()`, and `false` if the client went first.

**Up to 5.34.7** `res.writableEnded` and `res.writableFinished` were `true` also after an abort, so this check never cancelled. On those versions read `res.aborted`, which only Fulmine has.

`req.signal` does the same with less code, on every Node.js version that Fulmine supports:

```js
app.get("/report", async (req, res) => {
    const upstream = await fetch("https://api.example.com/report", { signal: req.signal });
    res.json(await upstream.json());
});
```

When the client goes, `fetch` rejects with an `AbortError`, and it arrives to your error handler.

If you answer after the client went, nothing breaks: `res.send()` does nothing and does not throw.

## Which events, in which order

| What happens                                   | Events                                                     | `res.writableEnded` |
| ---------------------------------------------- | ---------------------------------------------------------- | ------------------- |
| You answer                                     | `finish` on `res`, `close` on `res`                        | `true`              |
| The client goes, and the request had no body   | `aborted` on `req`, `close` on `res`, `close` on `req`     | `false`             |
| The client goes, and the body was already read | `close` on `req`, `close` on `res`, no `aborted`           | `false`             |
| The client goes in the middle of the body      | `aborted` on `req`, the 400 of the parser, `close` on both | `false`             |
| You call `res.destroy()` before `res.end()`    | `aborted` on `req`, `close` on `res`, `close` on `req`     | `false`             |

After a body that was read, `aborted` does not come: for Node.js that request is complete. This is why `close` on `res` is the event to use, it comes in all the cases.

If you call `res.destroy()` directly in the handler, before it returns or awaits, only `close` on `res` comes.

`req.aborted` follows the `aborted` event. If you read the request as a stream, it also emits an `error` with code `ECONNRESET`, only if something listens to it.

## `finish` and `close` are not the socket

- `finish` says that the whole answer was given to µWebSockets.js. It does not say that the client received it.
- `close` on `res` says that this response is over. The TCP connection stays open for the next request, as with every keep-alive connection.
- `req.socket` is made for one request, it is not the real socket. Its `close` comes with the end of the response, where on Express it comes when the connection closes.
- `finish` and `close` come before `res.end()` returns. On Express they come a moment later. Add the listeners before you answer, not after.

## `res.destroy()`

It closes the connection without finishing the answer. Use it when the source of a download fails after the head went out, so the client sees a broken download and not a short file:

```js
app.get("/download", (req, res) => {
    const file = fs.createReadStream(path);
    file.on("error", () => {
        if (res.headersSent) res.destroy();
        else res.status(500).end();
    });
    file.pipe(res);
});
```

There is no `finish` after it, only `close`. After `res.end()` it does not touch the connection, that stays open for the next request.

## Body limits

`express.json()`, `urlencoded()`, `text()` and `raw()` keep the body in memory up to `limit`, 100 KB by default as in Express. The option is `limit`, there is no `maxBodyLength`:

```js
app.use(express.json({ limit: "1mb" }));
```

| What happens                         | `err.status` | `err.type`         |
| ------------------------------------ | ------------ | ------------------ |
| The body is over the limit           | 413          | `entity.too.large` |
| The client goes before the last byte | 400          | `request.aborted`  |

Both arrive to your error handler, and the route does not run. For an aborted body there is nobody to answer:

```js
app.post("/orders", express.json({ limit: "10kb" }), (req, res) => {
    res.json({ received: req.body });
});

app.use((err, req, res, next) => {
    if (err.type === "request.aborted") return; // the client is gone
    if (err.type === "entity.too.large") return res.status(413).json({ error: "too large", limit: err.limit });
    next(err);
});
```

A refused body can close the connection, see [the differences](./differences.md#connection-handling-and-errors).

## In a raw µWS route

[`app.uws()`](./uws-routes.md) has no `req` and `res` of Express, so no events. µWebSockets.js calls `res.onAborted()` when the client goes, and after that the response can not be touched. `express.uwsUtils` does it for you:

- `guard(res)` registers `onAborted` and keeps the result in `res.aborted`. The read functions already call it.
- `send(res, ...)` does nothing after an abort.
- `readJson(res, callback, { limit: "1mb" })` and the other read functions answer 413 by themselves over the limit, 100 KB by default.

```js
app.uws("post", "/orders", (res, req) => {
    const { readJson, send } = express.uwsUtils;
    readJson(res, (order) => {
        save(order).then(
            (saved) => send(res, 200, null, saved), // does nothing if the client went in the meantime
            () => send(res, 500)
        );
    });
});
```
