"use strict";

// Build the site before rendering so the card uses the same fonts, icon and localized screenshot.
const fs = require("fs");
const path = require("path");
const { manifest, artwork } = require("./artwork");
const assert = require("assert");
const { withSite } = require("./browser");
const { content } = require("../content");
const media = path.join(__dirname, "../assets/media");

const card = (lang) => `<!doctype html><html lang="${content[lang].htmlLang}"><head><meta charset="utf-8">
<link rel="stylesheet" href="assets/site.css"><style>
body{width:1200px;height:630px;padding:40px 64px 0;overflow:hidden;background:#fff}
.title{display:flex;align-items:center;gap:12px;color:var(--ink);font-size:24px;font-weight:600}
small{margin-left:auto;color:var(--muted);font-size:18px;font-weight:400}
h1{margin:16px 0 28px;color:var(--ink);font-size:44px;font-weight:600;line-height:1.2;letter-spacing:-.02em;text-wrap:balance}
.shot{display:block;width:100%;border:1px solid var(--line);border-radius:10px}
</style></head><body><div class="title"><img src="assets/icon.png" width="36" height="36" alt="">EmberProbe<small>${content[lang].mediaNote}</small></div>
<h1>${content[lang].subtitle}</h1><img class="shot" src="assets/media/hero-${lang}.webp" alt=""></body></html>`;

withSite(async (browser, url) => {
    const page = await browser.newPage({ viewport: { width: 1200, height: 630 } });
    for (const lang of ["zh", "en"]) {
        await page.route(`${url}card.html`, (route) => route.fulfill({ contentType: "text/html", body: card(lang) }));
        await page.goto(`${url}card.html`);
        const bounds = await page.evaluate(async () => {
            await Promise.all([...document.images].map((image) => image.decode()));
            await document.fonts.ready;
            const title = document.querySelector("h1");
            if (title.scrollWidth > title.clientWidth) throw new Error("Card heading overflow");
            return {
                bottom: title.getBoundingClientRect().bottom,
                top: document.querySelector(".shot").getBoundingClientRect().top
            };
        });
        assert(bounds.top >= bounds.bottom + 24 && bounds.top <= 280, JSON.stringify(bounds));
        console.log(lang, bounds);
        await page.screenshot({ path: path.join(media, `og-${lang}.jpg`), type: "jpeg", quality: 90 });
        await page.unroute(`${url}card.html`);
    }
    fs.writeFileSync(manifest, JSON.stringify(artwork(), null, 4) + "\n");
});
