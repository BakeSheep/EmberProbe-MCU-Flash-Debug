"use strict";

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const { JSDOM } = require("jsdom");
const { buildSite } = require("./build");
const { origin } = require("./template");
const { links } = require("./content");
const { manifest, artwork } = require("./capture/artwork");

function checkSite(directory) {
    assert.deepStrictEqual(
        artwork(),
        JSON.parse(fs.readFileSync(manifest, "utf8")),
        "Review the artwork and rerun website/capture/og.js"
    );
    const base = new URL(origin);
    let references = 0;
    const documents = new Map();
    const files = fs.readdirSync(directory, { recursive: true }).map((file) => file.split(path.sep).join("/"));
    const read = (name) => fs.readFileSync(path.join(directory, name), "utf8");
    const pages = new Map([
        ["zh-CN", origin],
        ["en", origin + "en/"],
        ["x-default", origin]
    ]);
    function documentFor(name) {
        if (!documents.has(name)) documents.set(name, new JSDOM(read(name)));
        return documents.get(name).window.document;
    }

    function reference(name, link) {
        if (!link || link.startsWith("data:") || link.startsWith("about:")) return;
        const url = new URL(link, new URL(name, base));
        const source = links.github + "/blob/master/";
        if (url.href.startsWith(source)) {
            const file = decodeURIComponent(url.href.slice(source.length).split("#")[0]);
            assert.ok(fs.existsSync(path.join(__dirname, "..", file)), `${name}: missing repository file ${link}`);
            if (url.hash && file.endsWith(".md")) {
                const heading = decodeURIComponent(url.hash.slice(1));
                const markdown = fs.readFileSync(path.join(__dirname, "..", file), "utf8");
                assert(
                    markdown
                        .split("\n")
                        .some(
                            (line) =>
                                /^#+ /.test(line) &&
                                line.replace(/^#+ /, "").toLowerCase().replace(/ /g, "-") === heading
                        ),
                    `${name}: missing guide heading ${link}`
                );
            }
            return;
        }
        if (url.origin !== base.origin) return;
        assert(url.pathname.startsWith(base.pathname), `${name}: resource escapes project base: ${link}`);
        let relative = decodeURIComponent(url.pathname.slice(base.pathname.length));
        if (!relative || relative.endsWith("/")) relative += "index.html";
        assert(files.includes(relative), `${name}: missing resource ${link}`);
        if (url.hash && relative.endsWith(".html"))
            assert(
                documentFor(relative).getElementById(decodeURIComponent(url.hash.slice(1))),
                `${name}: missing anchor ${link}`
            );
        references++;
    }
    const media = ["src", "href", "poster", "data-poster", "data-poster-narrow", "data-src", "data-src-narrow"];
    for (const name of files) {
        if (name.endsWith(".css")) {
            for (const [, link] of read(name).matchAll(/url\(\s*["']?([^"'()\s]+)["']?\s*\)/g)) reference(name, link);
        }
        if (!name.endsWith(".html")) continue;
        const document = documentFor(name);
        assert(document.title, `${name}: missing title`);
        const home = name === "index.html" || name === "en/index.html";
        assert.equal(document.querySelector('meta[name="robots"]')?.content, home ? undefined : "noindex", name);
        if (home) {
            for (const [lang, href] of pages)
                assert.equal(document.querySelector(`link[hreflang="${lang}"]`)?.href, href, name);
            assert.equal(
                document.querySelector('link[rel="canonical"]')?.href,
                pages.get(document.documentElement.lang),
                name
            );
            const image = document.querySelector('meta[property="og:image"]')?.content;
            assert.equal(image, origin + "assets/media/og-" + (name.startsWith("en/") ? "en" : "zh") + ".jpg");
            reference(name, image);
        }
        for (const attribute of media)
            for (const node of document.querySelectorAll(`[${attribute}]`))
                reference(name, node.getAttribute(attribute));
        for (const attr of ["srcset", "imagesrcset"]) {
            for (const node of document.querySelectorAll(`[${attr}]`))
                for (const candidate of node.getAttribute(attr).split(","))
                    reference(name, candidate.trim().split(/\s+/)[0]);
        }
        for (const img of document.querySelectorAll("img"))
            assert(img.hasAttribute("alt"), `${name}: missing image alternative`);
        const ids = [...document.querySelectorAll("[id]")].map((node) => node.id);
        assert.equal(new Set(ids).size, ids.length, `${name}: duplicate ids`);
    }
    const sitemap = new JSDOM(read("sitemap.xml"), { contentType: "application/xml" });
    assert.deepEqual([...sitemap.window.document.querySelectorAll("loc")].map((loc) => loc.textContent).sort(), [
        origin,
        origin + "en/"
    ]);
    assert(read("robots.txt").includes("Sitemap: " + origin + "sitemap.xml"));
    assert(read("credits.txt").includes("Adobe"));
    sitemap.window.close();
    for (const dom of documents.values()) dom.window.close();
    const videos = files.filter((file) => file.endsWith(".mp4"));
    const sizes = videos.map((file) => fs.statSync(path.join(directory, file)).size);
    assert(
        sizes.every((size) => size > 0 && size <= 2000000),
        "Clip exceeds the 2 MB budget or is empty"
    );
    assert(sizes.reduce((sum, n) => sum + n, 0) <= 60000000, "Clips exceed the 60 MB budget");
    return references;
}

if (require.main === module) console.log(`Website checked: ${checkSite(buildSite())} local references`);
module.exports = { checkSite };
