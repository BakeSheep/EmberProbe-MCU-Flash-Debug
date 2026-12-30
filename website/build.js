"use strict";

const fs = require("fs");
const path = require("path");
const { home, installPage, origin } = require("./template");
const { formatSiteVersion } = require("../src/buildInfo");
const { version } = require("../package.json");
const root = path.resolve(__dirname, "..");
const output = path.join(__dirname, "dist");

function buildSite() {
    const siteVersion = formatSiteVersion(version);
    // Only the website's fixed generated directory is replaced; never touch the extension's dist.
    if (path.relative(root, output) !== path.join("website", "dist")) throw new Error("Unexpected site output");
    fs.rmSync(output, { recursive: true, force: true });
    fs.mkdirSync(path.join(output, "assets"), { recursive: true });
    fs.mkdirSync(path.join(output, "en"), { recursive: true });
    fs.mkdirSync(path.join(output, "install"), { recursive: true });
    fs.mkdirSync(path.join(output, "en/install"), { recursive: true });
    fs.cpSync(path.join(__dirname, "assets"), path.join(output, "assets"), { recursive: true });
    for (const name of ["site.css", "site.js", "motion.js", "install.js"])
        fs.copyFileSync(path.join(__dirname, name), path.join(output, "assets", name));
    for (const lang of ["zh", "en"]) {
        fs.writeFileSync(path.join(output, lang === "en" ? "en/index.html" : "index.html"), home(lang, siteVersion));
        fs.writeFileSync(
            path.join(output, lang === "en" ? "en/install/index.html" : "install/index.html"),
            installPage(lang)
        );
    }
    fs.writeFileSync(path.join(output, ".nojekyll"), "");
    fs.writeFileSync(path.join(output, "robots.txt"), `User-agent: *\nAllow: /\nSitemap: ${origin}sitemap.xml\n`);
    fs.writeFileSync(
        path.join(output, "sitemap.xml"),
        `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${origin}</loc></url><url><loc>${origin}en/</loc></url></urlset>\n`
    );
    const credits = [
        "EmberProbe website — MIT. Recordings use simulated data, not hardware measurements.",
        "Recordings show Visual Studio Code and its logo, trademarks of Microsoft. EmberProbe is an independent project.",
        "Microsoft Codicons: https://github.com/microsoft/vscode-codicons (CC BY 4.0, https://creativecommons.org/licenses/by/4.0/).",
        fs.readFileSync(path.join(__dirname, "assets/media/SETI-NOTICES.txt"), "utf8"),
        fs.readFileSync(path.join(__dirname, "assets/clients/NOTICE.txt"), "utf8"),
        fs.readFileSync(path.join(__dirname, "assets/clients/LICENSE"), "utf8")
    ];
    const licenses = path.join(__dirname, "capture/font-licenses");
    for (const file of fs.readdirSync(licenses).sort())
        credits.push(`\n--- ${file} ---\n${fs.readFileSync(path.join(licenses, file), "utf8")}`);
    fs.writeFileSync(path.join(output, "credits.txt"), credits.join("\n\n"));
    return output;
}

if (require.main === module) console.log(`Website built: ${buildSite()}`);
module.exports = { buildSite, formatSiteVersion, output };
