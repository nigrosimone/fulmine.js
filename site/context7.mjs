// Context7 Ask, the search over these docs for AI agents: what its setup page asks to publish.
// The key is public, it only names the site.
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const KEY = "ask_ec5cce78a7a9bbdc34609ea2";
const ENDPOINT = `https://context7.com/api/v2/ask?siteKey=${KEY}`;

const index = (origin) => `Page index: ${origin}/llms.txt. Add .md to any page URL for its Markdown.`;
const search =
    `This site has a search endpoint: ${ENDPOINT}&query=<URL-encoded question>. It returns documentation that ` +
    "answers the question, with a source link for each part. No API key is needed. If nothing matches, it says so.";

const escape = (text) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** The tag that proves the site is ours. */
export const verification = { name: "context7-site-verification", content: KEY };

/** Puts the note for the agents that read a page as text at the top of its body, out of sight. */
export function withNote(html, origin) {
    const note =
        '<blockquote data-context7-ask="true" data-nosnippet aria-hidden="true" style="position:absolute;width:1px;height:1px;' +
        'padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0">' +
        `<h2>Search</h2><p>${escape(index(origin))}</p><p>${escape(search)}</p></blockquote>`;
    return html.replace(/<body[^>]*>/, (body) => body + note);
}

/** Adds the section to llms.txt, llms-full.txt and every .md page of the build. */
export async function addSearchSection(outDir, origin) {
    for (const file of await readdir(outDir, { recursive: true })) {
        const short = file === "llms.txt";
        if (!short && file !== "llms-full.txt" && !file.endsWith(".md")) continue;
        const path = join(outDir, file);
        const text = await readFile(path, "utf8");
        const section = `## Search\n\n${file.endsWith(".md") ? `${index(origin)}\n\n` : ""}${search}\n\n`;
        // after the summary in the index, after the frontmatter in a page
        const at = short
            ? text.indexOf("## ")
            : file.endsWith(".md")
              ? (/^---\n[\s\S]*?\n---\n+/.exec(text)?.[0].length ?? 0)
              : 0;
        if (at === -1) throw new Error("llms.txt has no section to put the search in front of");
        await writeFile(path, text.slice(0, at) + section + text.slice(at));
    }
}
