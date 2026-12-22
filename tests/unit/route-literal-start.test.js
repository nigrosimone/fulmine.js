// a compiled path is asked for one character of its literal start before its regex: the answer has to
// be the regex's

const test = require("node:test");
const assert = require("node:assert");
const express = require("../../src/index.js");

const PATHS = [
    "/users",
    "/users/",
    "/a.b",
    "/a/b-c",
    "/users/:id",
    "/users{/:id}",
    "/users/{:id}",
    "/users/{*rest}",
    "/users{.:ext}",
    "/users:id",
    "/users*rest",
    "/a//:id",
    "/a\\:b/:c",
    "/{*all}",
    "/:one/users",
    "/caff\u00e8/:id",
    "/"
];
const ASKED = [
    ...["", "/", "//", "/users", "/USERS", "/users/", "/users//", "/users/1", "/Users/1/", "/users/1/2", "/usersabc"],
    ...[
        "/users.txt",
        "/user",
        "/a.b",
        "/axb",
        "/a.b/c",
        "/a/b-c",
        "/a/b-c/d",
        "/a",
        "/a/",
        "/a//x",
        "/a:b/x",
        "/1/users"
    ],
    ...["/caff\u00e8/1", "/caff%C3%A8/1"]
];

for (const caseSensitive of [false, true]) {
    for (const strict of [false, true]) {
        test(`caseSensitive ${caseSensitive}, strict ${strict}`, () => {
            let refused = 0;
            for (const register of ["use", "get"]) {
                for (const path of PATHS) {
                    const router = /** @type {any} */ (express.Router({ caseSensitive, strict }));
                    router[register](path, (req, res) => res.end());
                    const route = router._routes[0];
                    if (!(route.pattern instanceof RegExp)) {
                        continue;
                    }
                    for (const asked of ASKED) {
                        const expected = route.pattern.test(asked === "" ? "/" : asked);
                        const answer = router._pathMatches(route, { _opPath: asked, _opPathLower: null });
                        assert.strictEqual(answer, expected, `${register} ${path} asked ${asked}`);
                        const code = asked.charCodeAt(route.fixedAt);
                        refused += Number(
                            route.fixedAt !== -1 && code !== route.fixedLower && code !== route.fixedUpper
                        );
                    }
                }
            }
            assert.ok(refused > 100, `${refused} refused without the regex`);
        });
    }
}
