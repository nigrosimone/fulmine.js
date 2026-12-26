---
description: Deploy Fulmine.js with Docker and behind a reverse proxy. Check Node.js, platform and native binary requirements before release.
---

# Deploying Fulmine.js

Docker, and a proxy in front. Requirements first: Node 22, 24 or 26 on x64 or arm64 (x64 only on Windows), glibc 2.38 or newer. Bun and Deno run it without µWS, plain HTTP only, see [Express on Bun](./compare.md#express-on-bun). `npx fulmine.js verify` checks all of it in one run.

## Docker

One thing makes a Dockerfile that works for Express fail here, the base image.

**No Alpine, and no Debian bookworm either.** The µWebSockets.js binaries are linked against glibc 2.38 or newer. Alpine images use musl, so the binary does not load at all; Debian bookworm has glibc 2.36 and fails at startup with `GLIBC_2.38' not found`. `node:26` and `node:26-slim` are trixie and work, but `node:22` and `node:24`, with or without `-slim`, are still bookworm: name the suite, `node:24-trixie-slim`. `npx fulmine.js verify` flags a bookworm `FROM`.

```dockerfile
FROM node:26-trixie-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
EXPOSE 3000
CMD ["node", "server.js"]
```

## Behind a proxy

`trust proxy` works as it does in Express: set it and `req.ip`, `req.ips`, `req.protocol` and
`req.hostname` are read from `X-Forwarded-*` when the connection comes from a peer you trust.

Fulmine adds the other way of being told, the one that does not use headers at all. HAProxy, AWS
NLB, nginx with `proxy_protocol` and Envoy can prepend a **PROXY protocol** preamble to the
connection, and µWebSockets.js parses it. Off by default, and one line turns it on:

```js
app.set("trust proxy protocol", true);
// req.ip, req.socket.remoteAddress and everything reading them are now the address the proxy
// declared, and fall back to the socket's own on a connection that sent no preamble
```

> [!WARNING]
> **Only turn this on when nothing but the proxy can reach the server.** µWS reads the preamble
> from whoever sends it. There is no way to say which peers may use it, so on a port open to the
> internet the first sixteen bytes of any connection are enough for a client to become `10.0.0.1`
> for your rate limiter, your allow list and your audit log. Bind to the private interface, or
> keep this off.

`trust proxy` and this can both be on. The preamble decides what the connection's address is, and
`trust proxy` then peels `X-Forwarded-For` off that, so a proxy that sends both is read the way it
meant. It is the binary v2 preamble that µWS reads, not the v1 text line, so a connection starting
with `PROXY TCP4 ...` is answered as a malformed request. Runnable, with a client that writes one:
[`examples/proxy-protocol.js`](../examples/proxy-protocol.js).
