"use strict";

const path = require("path");
const { createSiteServer, base } = require("../serve");

function dependency(name) {
    const root = process.env.LIB;
    return root ? path.resolve(root, "node_modules", name) : name;
}

async function withSite(check) {
    const { chromium } = require(dependency("playwright-core"));
    const server = createSiteServer();
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    let browser;
    try {
        browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined });
        await check(browser, `http://127.0.0.1:${server.address().port}${base}`);
    } finally {
        server.close();
        await browser?.close();
    }
}

module.exports = { withSite, dependency };
