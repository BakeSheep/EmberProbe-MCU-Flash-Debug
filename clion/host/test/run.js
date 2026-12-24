"use strict";

const fs = require("fs");
const path = require("path");

async function main() {
    const testDir = __dirname;
    const files = fs
        .readdirSync(testDir)
        .filter((name) => name.endsWith(".test.js"))
        .sort();

    if (!files.length) {
        console.log("No CLion host tests found.");
        return;
    }

    let passed = 0;
    for (const file of files) {
        const mod = require(path.join(testDir, file));
        const start = Date.now();
        await mod.run();
        console.log(`PASS ${file} (${Date.now() - start}ms)`);
        passed++;
    }
    console.log(`All ${passed} CLion host test suite(s) passed.`);
}

main().catch((error) => {
    console.error("FAIL:", error);
    process.exit(1);
});
