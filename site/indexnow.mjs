// Prints the IndexNow request for the pages that changed, empty when none did.
// Runs after the build and before the deploy, when the live sitemap is still the old one.
import { readFile } from "node:fs/promises";

const origin = "https://fulmine.sndesign.it";
// public by design, it is served at /<key>.txt
const key = "482f9151500ce9ba547fd74dbb8d16bf";

const pages = (xml) =>
    new Map(
        [...xml.matchAll(/<url><loc>([^<]+)<\/loc>(?:<lastmod>([^<]+)<\/lastmod>)?/g)].map(([, url, date]) => [
            url,
            date
        ])
    );

const built = pages(await readFile(new URL(".vitepress/dist/sitemap.xml", import.meta.url), "utf8"));
if (built.size === 0) throw new Error("No pages in the built sitemap");

// the key is not online before the first deploy, and then every page is sent
const announced = (await fetch(`${origin}/${key}.txt`)).ok;
const live = announced ? pages(await fetch(`${origin}/sitemap.xml`).then((r) => r.text())) : new Map();

const urlList = [...built].filter(([url, date]) => !live.has(url) || live.get(url) !== date).map(([url]) => url);
if (urlList.length > 0) {
    console.log(JSON.stringify({ host: new URL(origin).host, key, keyLocation: `${origin}/${key}.txt`, urlList }));
}
