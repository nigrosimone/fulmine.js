// Which handlers the usage analysis trusts and with what, pinned so a verdict quietly
// flipping is a failing test in both directions: a handler wrongly trusted would see a
// request with its headers or query missing, and one wrongly distrusted costs the work the
// skip was meant to save.
//
// The comparison suite cannot see this: a skipped copy answers with the same bytes, only
// faster, and a wrongly granted skip only shows on the exact thing a handler happens to read.

const test = require("node:test");
const assert = require("node:assert");

const { callbackUsage, chainUsage, UNKNOWN, NEXT_PLAIN, NEXT_ERROR, QUERY } = require("../../src/usage.js");
const express = require("../../src/index.js");

test("what a single callback is allowed to do", () => {
    // the plain benchmark shapes
    assert.equal(
        callbackUsage((req, res) => res.send("hi")),
        0
    );
    assert.equal(
        callbackUsage((req, res) => res.status(200).json({ id: req.params.id, q: req.query.name })),
        QUERY
    );
    assert.equal(
        callbackUsage(function (req, res) {
            res.type("text/plain");
            res.end(req.method + " " + req.path);
        }),
        0
    );
    // reading the url carries the query with it
    assert.equal(
        callbackUsage((req, res) => res.send(req.url)),
        QUERY
    );
    // advancing the chain is fine, mid-chain
    assert.equal(
        callbackUsage((req, res, next) => next()),
        NEXT_PLAIN
    );
    assert.equal(
        callbackUsage((req, res, next) => next(new Error("boom"))),
        NEXT_ERROR
    );

    // everything below must keep the copies
    const distrusted = [
        (req, res) => res.send(req.get("x-a")), // reads a header
        (req, res) => res.send(req.headers["x-a"]), // reads them all
        (req, res) => res.format({ json: () => res.json({}) }), // negotiates against accept
        (req, res) => res.redirect("/elsewhere"), // negotiates the redirect body
        (req, res) => res.send(req.fresh ? "f" : "s"), // freshness is headers
        (req, res, next) => next("route"), // leaves the chain for unanalyzed routes
        (req, res, next) => setTimeout(next, 1), // aliases the continuation
        (req, res) => res.send(JSON.stringify(req)), // aliases the request
        ({ query }, res) => res.json(query), // destructuring aliases it too
        (req, res) => req.res.send("hi"), // reaches res through req, and vice versa
        (req, res) => res.req && res.send("hi"),
        (req, res) => res.send(req["hea" + "ders"]), // computed access is unreadable
        // the same methods reached through a chain: what res.status() returns is res
        (req, res) => res.status(200).sendFile("/x"),
        (req, res) => res.set("x-a", "b").redirect("/elsewhere"),
        (req, res) =>
            res
                .status(200)
                .type("json")
                .format({ json: () => res.json({}) }),
        (req, res) => res.status(200)["send" + "File"]("/x"),
        // a rewrite re-enters routing and lands on routes nobody analyzed
        (req, res, next) => {
            req.url = "/elsewhere";
            next();
        },
        (req, res, next) => {
            req.method = "POST";
            next();
        },
        (req, res) => {
            delete req.path;
            res.end();
        }
    ];
    for (const fn of distrusted) {
        assert.ok(callbackUsage(fn) & UNKNOWN, fn.toString());
    }

    // a chain of trusted methods stays trusted, and a chain off req is not judged: req.query.x
    // is not req, and no trusted req member answers req
    assert.equal(
        callbackUsage((req, res) => res.status(201).set("x-a", "b").type("json").send(req.params.id.toString())),
        0
    );
    assert.equal(
        callbackUsage((req, res) => res.json(req.query.list.split(",").map(Number))),
        QUERY
    );

    // the response methods that read nothing off the request
    assert.equal(
        callbackUsage((req, res) => {
            res.cookie("a", "1", { httpOnly: true }).clearCookie("b").attachment("x.pdf").location("/y");
            if (!res.hasHeader("x-a") && res.getHeader("x-b") === undefined) {
                res.removeHeader("x-c");
            }
            res.write("a");
            res.end();
        }),
        0
    );

    // writing a value member is not a rewrite
    assert.equal(
        callbackUsage((req, res) => {
            req.body = { seeded: true };
            res.end();
        }),
        0
    );

    // shapes the walk cannot even read: a native function has no source, and a lying toString
    // parses to something that is not a function
    assert.ok(callbackUsage(((req, res) => res.send("hi")).bind(null)) & UNKNOWN);
    assert.ok(
        callbackUsage(
            Object.getOwnPropertyDescriptor(
                {
                    get handle() {
                        return 1;
                    }
                },
                "handle"
            ).get
        ) & UNKNOWN
    );
    const lying = (req, res) => res.send("hi");
    lying.toString = () => "42";
    assert.ok(callbackUsage(lying) & UNKNOWN);

    // arguments could reach anything
    assert.ok(
        callbackUsage(function (req, res) {
            res.send(String(arguments.length));
        }) & UNKNOWN
    );

    // names that merely look like the parameters are not uses: a property on another object,
    // a key in a literal, an inner binding of its own
    assert.equal(
        callbackUsage((req, res, next) => res.json({ req: 1, next: "label", held: { next: 2 } })),
        0
    );
    assert.equal(
        callbackUsage((req, res) => {
            const state = { req: "not the request" };
            res.send(state.req);
        }),
        0
    );

    // the body parsers carry the mark instead of being read
    assert.equal(callbackUsage(express.json()), NEXT_PLAIN);
    assert.equal(callbackUsage(express.urlencoded({ extended: false })), NEXT_PLAIN);
    // a type function sees the request itself, so the mark is withheld
    assert.ok(callbackUsage(express.json({ type: (req) => true })) & UNKNOWN);
});

test("a method is read as a function is", () => {
    const secret = "x";
    class Controller {
        #count = 0;

        list(req, res) {
            res.json({ id: req.params.id, n: this.#count });
        }

        async search(req, res) {
            res.json(await this.find(req.query.q));
        }

        static async *stream(req, res) {
            yield res.send("hi");
        }

        [secret](req, res, next) {
            next();
        }

        #hidden(req, res) {
            res.send("hi");
        }

        get hidden() {
            return this.#hidden;
        }

        agent(req, res) {
            res.send(req.headers["user-agent"]);
        }

        parent(req, res) {
            return super.toString(req);
        }
    }
    const controller = new Controller();
    assert.equal(callbackUsage(controller.list), 0);
    assert.equal(callbackUsage(controller.search), QUERY);
    assert.equal(callbackUsage(Controller.stream), 0);
    assert.equal(callbackUsage(controller[secret]), NEXT_PLAIN);
    // no name for it outside a class: not read, so not vouched for
    assert.ok(callbackUsage(controller.hidden) & UNKNOWN);
    assert.ok(callbackUsage(controller.agent) & UNKNOWN);
    assert.ok(callbackUsage(controller.parent) & UNKNOWN);
    // a method named as a keyword, and one whose brace is on its own line
    assert.equal(callbackUsage({ get: (0, eval)("({ get(req, res)\n{ res.send('hi') } })").get }.get), 0);
    assert.equal(callbackUsage({ delete(req, res) { res.end(); } }.delete), 0); // prettier-ignore
});

test("a destructured req is the members it takes", () => {
    assert.equal(
        callbackUsage((req, res) => {
            const { body, params: p, method = "GET" } = req;
            res.json({ body, p, method });
        }),
        0
    );
    assert.equal(
        callbackUsage((req, res) => {
            const {
                query: { q }
            } = req;
            res.json(q);
        }),
        QUERY
    );
    for (const reads of [
        (req, res) => {
            const { headers } = req;
            res.json(headers);
        },
        (req, res) => {
            const { body, ...rest } = req;
            res.json([body, rest]);
        },
        (req, res) => {
            const { ["head" + "ers"]: h } = req;
            res.json(h);
        },
        (req, res) => {
            const { body = req.headers } = req;
            res.json(body);
        },
        (req, res) => {
            let body;
            const alias = ({ body } = req);
            res.json([body, alias]);
        },
        (req, res) => {
            const [first] = req;
            res.json(first);
        }
    ]) {
        assert.ok(callbackUsage(reads) & UNKNOWN, String(reads));
    }
});

test("an error handler is read with err in front", () => {
    assert.equal(
        callbackUsage((err, req, res, next) => res.status(500).send(err.message)),
        0
    );
    assert.equal(
        callbackUsage((err, req, res, next) => res.status(500).send(req.url)),
        QUERY
    );
    // next(err) passes the error on, err.status = 500 is not a rebinding
    assert.equal(
        callbackUsage((err, req, res, next) => {
            if (res.headersSent) {
                return next(err);
            }
            err.status = 500;
            res.sendStatus(500);
        }),
        NEXT_ERROR
    );
    assert.equal(
        callbackUsage((err, req, res, next) => next()),
        NEXT_PLAIN
    );

    const distrusted = [
        (err, req, res, next) => res.send(req.get("accept")), // reads a header
        (err, req, res, next) => res.render("error"), // not a known method
        // err could be anything once rebound, "route" included
        (err, req, res, next) => {
            err = "route";
            next(err);
        },
        (err, req, res, next) => {
            const e = err;
            next(e);
        },
        (err, req, res, next) => [1].forEach((err) => next(err)),
        (err, req, res, next) => {
            try {
                res.end();
            } catch (err) {
                next(err);
            }
        }
    ];
    for (const fn of distrusted) {
        assert.ok(callbackUsage(fn) & UNKNOWN, fn.toString());
    }
});

test("the analyzer survives any source a function can carry, and never throws at registration", () => {
    // a lying toString that throws: reading it is the first thing the analyzer does
    const throwing = (req, res) => res.send("hi");
    throwing.toString = () => {
        throw new Error("no source for you");
    };
    assert.ok(callbackUsage(throwing) & UNKNOWN);

    // a toString answering something that is not even a string
    const numeric = (req, res) => res.send("hi");
    numeric.toString = () => /** @type {any} */ (42);
    assert.ok(callbackUsage(numeric) & UNKNOWN);

    // a Proxy over a function: Function.prototype.toString refuses it
    const proxied = new Proxy((req, res) => res.send("hi"), {});
    assert.doesNotThrow(() => callbackUsage(proxied));

    // a bound function's source is [native code]
    const bound = function (req, res) {
        res.send("hi");
    }.bind(null);
    assert.ok(callbackUsage(bound) & UNKNOWN);

    // a default parameter is an aliasing shape the walk refuses rather than misreads
    assert.ok(callbackUsage((req, res, next = () => {}) => next()) & UNKNOWN);

    // a generator does not parse as a bare expression, and unknown is the right answer
    assert.doesNotThrow(() => callbackUsage(function* (req, res) {}));

    // the dangerous names inside strings and comments are data, not uses
    assert.equal(
        callbackUsage((req, res) => {
            // req.headers written in a comment is not a read
            res.send("the string req.headers['x'] is not a read either");
        }),
        0
    );

    // a large generated body neither crashes nor times the walk out
    const lines = [];
    for (let i = 0; i < 2000; i++) {
        lines.push(`const v${i} = ${i};`);
    }

    const big = new Function("req", "res", lines.join("\n") + "\nres.send(String(v1999));");
    assert.doesNotThrow(() => callbackUsage(big));
});

test("a chain is judged whole, and the terminal next needs a clear path behind it", () => {
    const safe = { callbacks: [(req, res) => res.send("x")], paramCallbacks: new Map() };
    const mid = { callbacks: [(req, res, next) => next()], paramCallbacks: new Map() };
    const reads = { callbacks: [(req, res) => res.send(req.get("h"))], paramCallbacks: new Map() };
    const query = { callbacks: [(req, res) => res.json(req.query)], paramCallbacks: new Map() };

    assert.deepEqual(chainUsage([mid, safe], false), { skipHeaders: true, skipQuery: true });
    assert.deepEqual(chainUsage([mid, reads], false), { skipHeaders: false, skipQuery: false });
    // a query read anywhere keeps the query and only the query
    assert.deepEqual(chainUsage([mid, query], false), { skipHeaders: true, skipQuery: false });
    // a terminal that calls next may fall through, so it needs the all-clear
    assert.deepEqual(chainUsage([safe, mid], false), { skipHeaders: false, skipQuery: false });
    assert.deepEqual(chainUsage([safe, mid], true), { skipHeaders: true, skipQuery: true });
    // a middleware in front of the handler of the same route calls next() into that handler, not
    // past the route: app.get("/x", auth, handler) keeps the skip whatever is registered after it
    const guarded = { callbacks: [(req, res, next) => next(), (req, res) => res.send("x")], paramCallbacks: new Map() };
    assert.deepEqual(chainUsage([guarded], false), { skipHeaders: true, skipQuery: true });
    const trailing = {
        callbacks: [(req, res) => res.send("x"), (req, res, next) => next()],
        paramCallbacks: new Map()
    };
    assert.deepEqual(chainUsage([trailing], false), { skipHeaders: false, skipQuery: false });
    // a param callback is code nobody analyzed
    const withParam = { callbacks: [(req, res) => res.send("x")], paramCallbacks: new Map([["id", []]]) };
    assert.deepEqual(chainUsage([withParam], false), { skipHeaders: false, skipQuery: false });

    // the error handlers a throw reaches: their query read counts, an unknown or a bare next() forbids
    assert.deepEqual(chainUsage([safe], false, NEXT_ERROR), { skipHeaders: true, skipQuery: true });
    assert.deepEqual(chainUsage([safe], false, QUERY), { skipHeaders: true, skipQuery: false });
    assert.deepEqual(chainUsage([safe], true, NEXT_PLAIN), { skipHeaders: false, skipQuery: false });
    assert.deepEqual(chainUsage([safe], true, UNKNOWN), { skipHeaders: false, skipQuery: false });

    // malformed entries answer no rather than throwing: no callback list, or a non-function in it
    assert.deepEqual(chainUsage([{ callbacks: null }], true), { skipHeaders: false, skipQuery: false });
    assert.deepEqual(chainUsage([{ callbacks: [42], paramCallbacks: new Map() }], true), {
        skipHeaders: false,
        skipQuery: false
    });
});

/**
 * Starts an app and answers how many native presets were granted a skip.
 *
 * @param {(app: any) => void} setup
 * @returns {Promise<{app: any, granted: number, close: () => void}>}
 */
function granted(setup) {
    return new Promise((resolve) => {
        const app = express();
        setup(app);
        app.listen(0, () => {
            resolve({ app, granted: app._skipPresets ? app._skipPresets.size : 0, close: () => app.close() });
        });
    });
}

test("the app grants skips whatever the etag setting, and takes them back on late registrations", async () => {
    // etag defaults on, and that no longer forbids the skip: the branch reads the conditional
    // trio by name, and tests/tests/res/freshness-with-skips.js answers every shape of a
    // conditional request on a route that has one
    const def = await granted((app) => {
        app.get("/a", (req, res) => res.send("a" + req.path));
    });
    assert.equal(def.granted, 4);
    def.close();

    const off = await granted((app) => {
        app.set("etag", false);
        // not declarative-eligible on purpose, so all four registrations carry presets
        app.get("/a", (req, res) => res.send("a" + req.path));
    });
    assert.equal(off.granted, 4);
    for (const preset of off.app._skipPresets) {
        assert.equal(preset.skipHeaders, true);
        assert.equal(preset.skipQuery, true);
    }

    // anything registered after listen could catch a throw or a fall-through
    off.app.use((req, res) => res.status(404).end());
    assert.equal(off.app._skipPresets.size, 0);
    off.close();

    // a query reader keeps the query fetch and sheds only the header copy
    const q = await granted((app) => {
        app.set("etag", false);
        app.get("/q", (req, res) => res.send("q" + (req.query.x || "")));
    });
    assert.equal(q.granted, 4);
    for (const preset of q.app._skipPresets) {
        assert.equal(preset.skipHeaders, true);
        assert.equal(preset.skipQuery, false);
    }
    q.close();

    // an error middleware is judged as the routes are, a sub-app's too
    const withErr = await granted((app) => {
        app.set("etag", false);
        app.get("/a", (req, res) => res.send("a" + req.path));
        app.use((err, req, res, next) => res.status(500).end());
    });
    assert.equal(withErr.granted, 4);
    withErr.close();
    const readsHeader = await granted((app) => {
        app.set("etag", false);
        app.get("/a", (req, res) => res.send("a" + req.path));
        const sub = express();
        sub.use((err, req, res, next) => res.status(500).send(req.get("accept")));
        app.use(sub);
    });
    assert.equal(readsHeader.granted, 0);
    readsHeader.close();

    // turning etags on after listen leaves them alone: freshness is answered from headers the
    // skip branch reads by name, so nothing the skip dropped is needed for it
    const late = await granted((app) => {
        app.set("etag", false);
        app.get("/a", (req, res) => res.send("a" + req.path));
    });
    assert.equal(late.granted, 4);
    late.app.set("etag", true);
    assert.equal(late.app._skipPresets.size, 4);
    late.close();

    // a parameterised native route has no preset, so the skip rides a holder of its own:
    // one for the shared GET handler and one per HEAD twin
    const params = await granted((app) => {
        app.set("etag", false);
        app.get("/u/:id", (req, res) => res.json({ id: req.params.id }));
    });
    assert.equal(params.granted, 3);
    params.close();
});

test("a method put on app.response costs the skip only where it can be reached", () => {
    const { routeReport } = require("../../src/testing.js");
    const Response = require("../../src/response.js");
    const skips = (setup) => {
        const app = express();
        setup(app);
        app.get("/plain", (req, res) => res.json({ a: 1 }));
        return Object.fromEntries(routeReport(app).map((entry) => [entry.path, entry.skipHeaders]));
    };

    // added: only a handler naming it reaches it, and usage.js refuses that handler
    const added = skips((app) => {
        app.response.ok = function (body) {
            return this.json({ ok: body, auth: this.req.get("authorization") });
        };
        app.get("/ok", (req, res) => res.ok(1));
    });
    assert.deepEqual(added, { "/plain": true, "/ok": false });

    // replaced: every route may run it through res.json
    const replaced = skips((app) => {
        const json = app.response.json;
        app.response.json = function (body) {
            return json.call(this, { ...body, auth: this.req.get("authorization") });
        };
    });
    assert.deepEqual(replaced, { "/plain": false });

    // replaced, by a library that declares the method reads nothing of the request
    const declared = skips((app) => {
        const json = app.response.json;
        app.response.json = function (body) {
            return json.call(this, body);
        };
        app.response.json[Symbol.for("fulmine.readsNoRequest")] = true;
    });
    assert.deepEqual(declared, { "/plain": true });

    // a declaration on one method does not cover another
    const partly = skips((app) => {
        const json = app.response.json;
        app.response.json = Object.assign(
            function (body) {
                return json.call(this, body);
            },
            { [Symbol.for("fulmine.readsNoRequest")]: true }
        );
        const send = app.response.send;
        app.response.send = function (body) {
            return send.call(this, body);
        };
    });
    assert.deepEqual(partly, { "/plain": false });

    // on the shared prototype, replacing counts and adding does not
    const json = Response.prototype.json;
    try {
        Response.prototype.json = function (body) {
            return json.call(this, body);
        };
        assert.deepEqual(
            skips(() => {}),
            { "/plain": false }
        );
    } finally {
        Response.prototype.json = json;
    }
    try {
        Response.prototype.ok = function () {};
        assert.deepEqual(
            skips(() => {}),
            { "/plain": true }
        );
    } finally {
        delete Response.prototype.ok;
    }
    // shadowing what the base class gives counts as replacing
    assert.ok(!Object.prototype.hasOwnProperty.call(Response.prototype, "setDefaultEncoding"));
    try {
        Response.prototype.setDefaultEncoding = function () {};
        assert.deepEqual(
            skips(() => {}),
            { "/plain": false }
        );
    } finally {
        delete Response.prototype.setDefaultEncoding;
    }
});
