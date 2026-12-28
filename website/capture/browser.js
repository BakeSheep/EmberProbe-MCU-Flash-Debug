"use strict";

const path = require("path");
const { createSiteServer, base } = require("../serve");

function dependency(name) {
    const root = process.env.LIB;
    return root ? path.resolve(root, "node_modules", name) : name;
}

async function withSite(check, engine = "chromium") {
    const playwright = require(dependency("playwright-core"));
    const server = createSiteServer();
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    let browser;
    try {
        const executablePath = engine === "chromium" ? process.env.CHROMIUM : undefined;
        browser = await playwright[engine].launch({ executablePath });
        console.log(engine, browser.version());
        await check(browser, `http://127.0.0.1:${server.address().port}${base}`);
    } finally {
        server.close();
        await browser?.close();
    }
}

module.exports = { withSite, dependency };
