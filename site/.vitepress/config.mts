import { defineConfig, type HeadConfig, type PageData } from "vitepress";
import llmstxt from "vitepress-plugin-llms";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { addSearchSection, verification, withNote } from "../context7.mjs";
import arena from "./theme/arena.json";
import realapps from "./theme/realapps.json";

const repo = "https://github.com/nigrosimone/fulmine.js";
const origin = "https://fulmine.sndesign.it";

const author = { "@type": "Person", name: "Simone Nigro", url: "https://www.sndesign.it/" };

const websiteJsonLd = {
    "@context": "https://schema.org",
    "@type": "WebSite",
    name: "Fulmine.js",
    url: `${origin}/`,
    inLanguage: "en",
    publisher: author
};

const softwareJsonLd = {
    "@context": "https://schema.org",
    "@type": "SoftwareSourceCode",
    name: "Fulmine.js",
    description: "Drop-in Express 5 replacement for Node.js on uWebSockets.js.",
    url: `${origin}/`,
    codeRepository: repo,
    programmingLanguage: "JavaScript",
    runtimePlatform: "Node.js",
    license: "https://www.apache.org/licenses/LICENSE-2.0",
    author
};

// The pages are the repository's own docs/, read in place, so there is one copy of everything.
// A link there that climbs out of docs/ (../examples/x.js, ../README.md) is a file on GitHub
// and not a page here, so it is pointed at the repository instead.
export default defineConfig({
    srcDir: "../docs",
    title: "Fulmine.js",
    // the best HttpArena ratio, see arena.mjs
    description: `Drop-in Express 5 replacement on uWebSockets.js, up to ${arena.best}x Express on HttpArena. Your middleware keeps working.`,
    lang: "en",
    appearance: "dark",
    cleanUrls: true,
    // Load documentation when requested instead of downloading every visible homepage link.
    router: { prefetchLinks: false },
    lastUpdated: true,
    sitemap: { hostname: origin },
    // Store page-specific tags in page data so they also update on client-side navigation.
    transformPageData(pageData) {
        if (pageData.relativePath === "real-apps.md") pageData.description = realAppsDescription();
        // VitePress writes the description meta without escaping, a double quote breaks the HTML
        if (pageData.description?.includes('"'))
            throw new Error(`${pageData.relativePath}: no double quotes in description`);
        // the search engines cut a longer one
        if (pageData.description?.length > 160)
            throw new Error(`${pageData.relativePath}: description over 160 characters`);
        const pathname = pageData.relativePath.replace(/(^|\/)index\.md$/, "$1").replace(/\.md$/, "");
        const url = new URL(pathname, `${origin}/`).href;
        const title = pageData.titleTemplate === false ? pageData.title : `${pageData.title} | Fulmine.js`;
        const head: HeadConfig[] = [
            ["link", { rel: "canonical", href: url }],
            ["meta", { property: "og:title", content: title }],
            ["meta", { property: "og:description", content: pageData.description }],
            ["meta", { property: "og:url", content: url }],
            ["meta", { name: "twitter:title", content: title }],
            ["meta", { name: "twitter:description", content: pageData.description }]
        ];
        // structured data for the search engines
        for (const data of structuredData(pageData, pathname, url))
            head.push(["script", { type: "application/ld+json" }, JSON.stringify(data).replaceAll("<", "\\u003c")]);
        pageData.frontmatter.head = [...(pageData.frontmatter.head ?? []), ...head];
    },
    transformHtml: (html) => withNote(html, origin),
    buildEnd: ({ outDir }) => addSearchSection(outDir, origin),
    // llms.txt (the index) and llms-full.txt (every page in one file), for the models that read docs
    vite: {
        plugins: [llmstxt({ domain: origin })],
        // the pages live outside this directory, so vue has to be found from here and not from docs/
        resolve: { alias: { vue: fileURLToPath(new URL("../node_modules/vue", import.meta.url)) } }
    },
    head: [
        ["link", { rel: "icon", href: "/favicon.svg", type: "image/svg+xml" }],
        // the agent skill, for AI agents and registries (docs/public/.well-known/ard.json)
        ["link", { rel: "ard", href: "/.well-known/ard.json" }],
        ["meta", verification],
        ["meta", { name: "theme-color", content: "#ff6b2c" }],
        ["meta", { property: "og:type", content: "website" }],
        ["meta", { property: "og:site_name", content: "Fulmine.js" }],
        // drawn from site/og.html
        ["meta", { property: "og:image", content: `${origin}/og.png` }],
        ["meta", { property: "og:image:width", content: "1200" }],
        ["meta", { property: "og:image:height", content: "630" }],
        ["meta", { property: "og:image:alt", content: "Fulmine.js, the drop-in Express 5 replacement" }],
        ["meta", { name: "twitter:card", content: "summary_large_image" }],
        // GoatCounter, the visit count with no cookies and nothing that names the visitor
        [
            "script",
            { "data-goatcounter": "https://fulmine.goatcounter.com/count", async: "", src: "//gc.zgo.at/count.js" }
        ]
    ],
    markdown: {
        // the default github themes paint comments too light for the contrast audit
        theme: { light: "github-light-high-contrast", dark: "github-dark-high-contrast" },
        config(md) {
            // Repeat column names next to their values when a narrow screen stacks the cells.
            md.core.ruler.after("inline", "column-labels", ({ tokens }) => {
                let columns: string[] = [];
                let column = 0;
                tokens.forEach((token, i) => {
                    if (token.type === "table_open") columns = [];
                    if (token.type === "tr_open") column = 0;
                    if (token.type === "th_open") columns.push(tokens[i + 1].content.replaceAll("`", ""));
                    if (token.type === "td_open") token.attrSet("data-label", columns[column++]);
                });
            });
            // Leave the GitHub checklist intact and give each status an accessible name on the site.
            const renderText = md.renderer.rules.text!;
            const states = {
                "✅": ["full", "Full support", "✓"],
                "🚧": ["partial", "Partial support", "◐"],
                "❌": ["none", "Not supported", "×"]
            };
            md.renderer.rules.text = (tokens, i, options, env, self) => {
                const text = renderText(tokens, i, options, env, self);
                if (env.relativePath !== "compatibility.md") return text;
                return text.replace(/^(✅|🚧|❌) /u, (_, symbol: keyof typeof states) => {
                    const [state, label, icon] = states[symbol];
                    return `<span class="fm-support ${state}" role="img" aria-label="${label}">${icon}</span> `;
                });
            };
            const render =
                md.renderer.rules.link_open ??
                ((tokens, i, options, env, self) => self.renderToken(tokens, i, options));
            md.renderer.rules.link_open = (tokens, i, options, env, self) => {
                const href = tokens[i].attrGet("href");
                if (href && href.startsWith("../")) {
                    const target = href.slice(3);
                    tokens[i].attrSet(
                        "href",
                        `${repo}/${target.endsWith("/") || !target.includes(".") ? "tree" : "blob"}/main/${target}`
                    );
                }
                return render(tokens, i, options, env, self);
            };
            // A page's <script setup> sits in an HTML comment so GitHub does not print it as text,
            // here it comes out of the comment and Vue gets it as usual.
            const block = md.renderer.rules.html_block!;
            md.renderer.rules.html_block = (tokens, i, options, env, self) => {
                const script = /^<!--\s*(<script\b[\s\S]*<\/script>)\s*-->\s*$/.exec(tokens[i].content);
                if (script) tokens[i].content = script[1];
                return block(tokens, i, options, env, self);
            };
        }
    },
    themeConfig: {
        logo: { src: "/logo-mark.svg", alt: "", width: 36, height: 36 },
        nav: [
            { text: "Guide", link: "/migrating" },
            { text: "Benchmarks", link: "/#benchmarks" },
            { text: "Performance", link: "/performance" },
            { text: "Compare", link: "/compare" },
            { text: "Examples", link: "/examples/" }
        ],
        sidebar: [
            {
                text: "Getting started",
                items: [
                    { text: "Why Fulmine", link: "/why" },
                    { text: "Migrating from Express", link: "/migrating" },
                    { text: "How it's built", link: "/how-its-built" }
                ]
            },
            {
                text: "Comparisons",
                items: [
                    { text: "Performance", link: "/performance" },
                    { text: "Express alternatives", link: "/compare" },
                    { text: "Real applications", link: "/real-apps" }
                ]
            },
            {
                text: "Guides",
                items: [
                    { text: "Deploying", link: "/deployment" },
                    { text: "Monitoring", link: "/monitoring" },
                    { text: "WebSockets", link: "/websockets" },
                    { text: "Raw µWS routes", link: "/uws-routes" },
                    { text: "Cancelled requests", link: "/cancellation" },
                    { text: "NestJS", link: "/nest" },
                    { text: "Framework integrations", link: "/frameworks" }
                ]
            },
            {
                text: "Examples",
                collapsed: true,
                items: [
                    { text: "All examples", link: "/examples/" },
                    { text: "Fast path in tests", link: "/examples/fast-routes" },
                    { text: "Cluster on one port", link: "/examples/cluster" },
                    { text: "Pool per worker", link: "/examples/cluster-pool" },
                    { text: "WebSockets", link: "/examples/websocket" },
                    { text: "Raw µWS route", link: "/examples/uws-route" },
                    { text: "Lite route", link: "/examples/uws-lite" },
                    { text: "socket.io", link: "/examples/socket-io" },
                    { text: "MCP server", link: "/examples/mcp" },
                    { text: "Pre-compressed static", link: "/examples/static-precompressed" },
                    { text: "Compression", link: "/examples/compression" },
                    { text: "Server-Timing", link: "/examples/server-timing" },
                    { text: "HTTPS", link: "/examples/https" },
                    { text: "PROXY protocol", link: "/examples/proxy-protocol" },
                    { text: "Graceful shutdown", link: "/examples/graceful-shutdown" },
                    { text: "Tracing channels", link: "/examples/monitoring" },
                    { text: "node:http, Bun, Deno", link: "/examples/node-http" },
                    { text: "DELETE with a body", link: "/examples/body-methods" }
                ]
            },
            {
                text: "Reference",
                items: [
                    { text: "Differences from Express", link: "/differences" },
                    { text: "Compatibility", link: "/compatibility" },
                    { text: "Attribution", link: "/attribution" },
                    { text: "Changelog", link: `${repo}/blob/main/CHANGELOG.md` }
                ]
            }
        ],
        socialLinks: [
            { icon: "github", link: repo },
            { icon: "npm", link: "https://www.npmjs.com/package/fulmine.js" }
        ],
        editLink: { pattern: `${repo}/edit/main/docs/:path`, text: "Edit this page on GitHub" },
        search: { provider: "local" },
        footer: {
            message: 'Apache-2.0. <a href="/attribution">Attribution</a>. Not affiliated with the Express.js project.',
            copyright: "Nigro Simone"
        }
    }
});

// the real-apps page description, from the compat summary that realapps.mjs copies
function realAppsDescription() {
    const cut = (name: string, arm: string) => {
        const day = realapps.projects.find((p) => p.name === name)!.day as Record<string, { cpuMs: number }>;
        return Math.round((1 - day[arm].cpuMs / day.express.cpuMs) * 100);
    };
    return (
        "LibreChat, n8n and Actual Budget on Fulmine: own tests pass, " +
        `${cut("actual", "fulmine")}% less CPU for Actual, ${cut("librechat", "fulmine + patch")}% for LibreChat with Fulmine's compression and static files.`
    );
}

// the schema.org objects of a page: the home is the site and the software, the others are articles
function structuredData(pageData: PageData, pathname: string, url: string): object[] {
    if (pathname === "") return [websiteJsonLd, softwareJsonLd];
    const trail = [{ name: "Home", item: `${origin}/` }];
    if (/^examples\/./.test(pathname)) trail.push({ name: "Examples", item: `${origin}/examples/` });
    trail.push({ name: pageData.title, item: url });
    const breadcrumb = {
        "@context": "https://schema.org",
        "@type": "BreadcrumbList",
        itemListElement: trail.map((step, i) => ({ "@type": "ListItem", position: i + 1, ...step }))
    };
    // a list of links, not an article
    if (pathname === "examples/") return [breadcrumb];
    const article = {
        "@context": "https://schema.org",
        "@type": "Article",
        headline: pageData.title,
        description: pageData.description,
        image: `${origin}/og.png`,
        url,
        mainEntityOfPage: url,
        inLanguage: "en",
        // undefined, so left out, for a page not committed yet
        datePublished: firstCommitted(pageData.filePath),
        dateModified: pageData.lastUpdated ? new Date(pageData.lastUpdated).toISOString() : undefined,
        author,
        publisher: author
    };
    return [article, breadcrumb];
}

// when the page was added to docs/, needs the full history as lastUpdated does
function firstCommitted(filePath: string) {
    const docs = fileURLToPath(new URL("../../docs", import.meta.url));
    const args = ["log", "--diff-filter=A", "--format=%ct", "--", filePath];
    const seconds = execFileSync("git", args, { cwd: docs, encoding: "utf8" }).trim().split("\n").at(-1);
    return seconds ? new Date(Number(seconds) * 1000).toISOString() : undefined;
}
