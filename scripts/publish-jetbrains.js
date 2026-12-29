"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { parseReleaseTag } = require("./validate-release");
const { CLION_VARIANTS } = require("./release-assets");

const ROOT = path.resolve(__dirname, "..");

function jetBrainsError(code, message) {
    return Object.assign(new Error(message), { code });
}

function buildJetBrainsCommand(archivePath, platform = process.platform, root = ROOT) {
    const resolvedArchive = path.resolve(root, archivePath);
    const command = path.join(root, "clion", "plugin", platform === "win32" ? "gradlew.bat" : "gradlew");
    const args = ["-p", "clion/plugin", "publishPlugin", `-PpublishArchiveFile=${resolvedArchive}`, "--no-daemon"];
    return { command, args, archivePath: resolvedArchive };
}

function buildChildEnv(baseEnv = process.env) {
    const env = { ...baseEnv };
    delete env.VSCE_PAT;
    delete env.OVSX_PAT;
    return env;
}

function assertArchiveReady(archivePath) {
    let stat;
    try {
        stat = fs.statSync(archivePath);
    } catch {
        throw jetBrainsError("MISSING_CLION_ARCHIVE", `Verified CLion plugin archive not found: ${archivePath}`);
    }
    if (!stat.isFile() || stat.size <= 0) {
        throw jetBrainsError(
            "MISSING_CLION_ARCHIVE",
            `Verified CLion plugin archive is empty or not a regular file: ${archivePath}`
        );
    }
}

// Use the same XML ID, product family and default channel as Gradle publishPlugin.
// Query as the publisher so a submission awaiting moderation can also be found.
async function hasSubmission(version, token, request = fetch) {
    const url = new URL("https://plugins.jetbrains.com/api/plugins/updates");
    url.search = new URLSearchParams({ xmlId: "com.bakesheep.emberprobe", family: "intellij", version }).toString();
    const response = await request(url, {
        headers: { Authorization: `Bearer ${token}` },
        redirect: "error",
        signal: AbortSignal.timeout(15000)
    });
    if (!response.ok)
        throw jetBrainsError("JETBRAINS_LOOKUP_FAILED", `Marketplace lookup failed (HTTP ${response.status})`);
    const updates = await response.json();
    if (
        !Array.isArray(updates) ||
        updates.some(
            (item) =>
                !Number.isSafeInteger(item?.id) ||
                item.id <= 0 ||
                typeof item.version !== "string" ||
                (item.channel !== null && typeof item.channel !== "string")
        )
    )
        throw jetBrainsError("JETBRAINS_LOOKUP_FAILED", "Invalid Marketplace update list");
    return updates.some((item) => item.version === version && !item.channel);
}

async function publishJetBrains(
    tag,
    run = (command, args, execOptions) =>
        execFileSync(command, args, { cwd: execOptions.cwd, stdio: "inherit", env: execOptions.env }),
    options = {}
) {
    const { version, prerelease } = parseReleaseTag(tag);
    if (options.rebuild === true) {
        return { target: "jetbrains", published: false, reason: "rebuild" };
    }
    if (prerelease) {
        return { target: "jetbrains", published: false, reason: "prerelease" };
    }
    const root = options.root || ROOT;
    const checkArchive = options.assertArchive || assertArchiveReady;
    for (const { asset } of CLION_VARIANTS) checkArchive(path.resolve(root, asset));

    const env = buildChildEnv(options.env);
    if (!String(env.JETBRAINS_MARKETPLACE_TOKEN || "").trim()) {
        throw jetBrainsError(
            "MISSING_JETBRAINS_TOKEN",
            "JETBRAINS_MARKETPLACE_TOKEN environment variable is required to publish the CLion plugin"
        );
    }

    const uploaded = [];
    for (const { suffix, asset } of CLION_VARIANTS) {
        const variantVersion = `${version}-${suffix}`;
        if (await hasSubmission(variantVersion, env.JETBRAINS_MARKETPLACE_TOKEN, options.fetch)) continue;
        const { command, args } = buildJetBrainsCommand(asset, options.platform, root);
        await run(command, args, { cwd: root, env });
        uploaded.push(variantVersion);
    }
    if (!uploaded.length) return { target: "jetbrains", published: false, reason: "already-submitted", version };
    return { target: "jetbrains", published: true, version, uploaded };
}

if (require.main === module) {
    const tag = process.argv[2] || process.env.RELEASE_TAG;
    publishJetBrains(tag, undefined, {
        rebuild: process.env.REBUILD_RELEASE === "true"
    })
        .then(console.log)
        .catch((error) => {
            console.error(error.stderr?.toString() || error.message || error);
            process.exitCode = 1;
        });
}

module.exports = {
    buildJetBrainsCommand,
    buildChildEnv,
    assertArchiveReady,
    publishJetBrains
};
