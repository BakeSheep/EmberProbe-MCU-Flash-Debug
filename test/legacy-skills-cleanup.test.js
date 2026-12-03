"use strict";
const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs/promises");
const path = require("path");
const { LegacySkillsCleanup, CLEANUP_COMMAND } = require("../src/services/legacySkillsCleanup");
const { NoticeService } = require("../src/services/noticeService");
const { createFixture } = require("./helpers/service-fixture");
const { loadModule } = require("./helpers/load-module");
const { scenario } = require("./helpers/scenario");

async function write(root, relative, text) {
    const file = path.join(root, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
    return file;
}

async function install(root, name) {
    const marker = await write(
        root,
        path.join(".agents", "skills", name, ".emberprobe-skill.json"),
        JSON.stringify({ name, version: "1.0.0" })
    );
    return path.dirname(marker);
}

function setup(roots, { visible = true, approve = async () => false } = {}) {
    const messages = [];
    const warnings = [];
    const vscode = {
        workspace: {
            isTrusted: true,
            workspaceFolders: roots.map((fsPath) => ({ uri: { scheme: "file", fsPath } }))
        },
        window: {
            showWarningMessage: async (message, options, button) => {
                warnings.push({ message, options, button });
                return options?.modal && (await approve(options)) ? button : undefined;
            }
        }
    };
    const t = (key) => key;
    const view = { visible, webview: { postMessage: (message) => messages.push(message) } };
    const notices = new NoticeService({ vscode, t, view: () => view });
    return {
        service: new LegacySkillsCleanup({ vscode, t, notices: () => notices }),
        messages,
        warnings,
        vscode,
        view
    };
}

(async () => {
    await scenario("Offer deletion across all roots and keep same-named user content", async () => {
        const fixture = createFixture();
        const root = await fs.realpath(fixture.temp);
        try {
            const first = path.join(root, "first");
            const second = path.join(root, "second");
            const third = path.join(root, "third");
            const backup = await write(first, ".agents/emberprobe-skill-backups/mcu-flash/SKILL.md", "backup");
            const owned = await install(second, "mcu-download");
            const sharedPointer = await write(
                first,
                ".agents/skills/_emberprobe/agent-bridge.json",
                JSON.stringify({ protocol: 1, descriptorPath: path.join(root, "agent-bridge-0123456789abcdef.json") })
            );
            const oldPointer = await write(
                third,
                ".emberprobe/agent-bridge.json",
                JSON.stringify({ host: "127.0.0.1", port: 9000, token: "a".repeat(48) })
            );
            const userSkill = await write(first, ".agents/skills/mcu-flash/SKILL.md", "Other mcu-flash skill");
            const sharedFile = await write(first, ".agents/skills/_emberprobe/local.txt", "keep");
            const { service, messages, warnings } = setup([first, second, third], { approve: async () => true });
            await service.refresh();
            assert.deepStrictEqual(messages[0], {
                type: "notice",
                area: "global",
                id: CLEANUP_COMMAND,
                notice: {
                    level: "warning",
                    key: "agent.legacySkillsFound",
                    dismissible: false,
                    actions: [{ label: { key: "agent.legacySkillsRemove" }, command: CLEANUP_COMMAND }]
                }
            });
            assert.strictEqual(warnings.length, 0);
            assert.strictEqual(await service.remove(), true);
            assert.strictEqual(warnings[0].options.modal, true);
            assert.deepStrictEqual(
                new Set(warnings[0].options.detail.split("\n")),
                new Set([owned, sharedPointer, oldPointer])
            );
            for (const file of [owned, sharedPointer, oldPointer])
                await assert.rejects(fs.lstat(file), { code: "ENOENT" });
            assert.strictEqual(await fs.readFile(userSkill, "utf8"), "Other mcu-flash skill");
            assert.strictEqual(await fs.readFile(sharedFile, "utf8"), "keep");
            assert.strictEqual(await fs.readFile(backup, "utf8"), "backup");
            assert.deepStrictEqual(messages.at(-1), { type: "noticeClear", area: "global", id: CLEANUP_COMMAND });
        } finally {
            fixture.dispose();
        }
    });

    await scenario("Offer a native action while hidden and leave files in place after cancellation", async () => {
        const fixture = createFixture();
        try {
            const directory = await install(fixture.temp, "mcu-chip-info");
            const { service, warnings, vscode } = setup([fixture.temp], { visible: false });
            const show = vscode.window.showWarningMessage;
            let confirmation;
            vscode.window.showWarningMessage = async (message, options, button) => {
                if (typeof options === "string") {
                    await show(message, options);
                    return options;
                }
                confirmation?.();
                return show(message, options, button);
            };
            const prompted = new Promise((resolve) => (confirmation = resolve));
            await service.refresh();
            await prompted;
            assert.strictEqual(warnings[0].options, "agent.legacySkillsRemove");
            assert.ok((await fs.lstat(directory)).isDirectory());
            await service.refresh();
            assert.strictEqual(warnings.length, 2, "refreshing the same paths keeps one startup notification");
        } finally {
            fixture.dispose();
        }
    });

    await scenario("Skip linked paths and anything replaced during confirmation", async () => {
        const fixture = createFixture();
        try {
            const root = path.join(fixture.temp, "workspace");
            const external = path.join(fixture.temp, "external");
            const expected = await install(root, "mcu-variables");
            const protectedSkill = await install(external, "mcu-flash");
            const linkedSkill = path.join(root, ".agents", "skills", "mcu-flash");
            await fs.symlink(protectedSkill, linkedSkill, process.platform === "win32" ? "junction" : "dir");
            const nested = await install(root, "mcu-rtt");
            await fs.symlink(
                protectedSkill,
                path.join(nested, "references"),
                process.platform === "win32" ? "junction" : "dir"
            );
            const linkedRoot = path.join(fixture.temp, "linked-root");
            await fs.mkdir(linkedRoot);
            await fs.symlink(
                path.join(external, ".agents"),
                path.join(linkedRoot, ".agents"),
                process.platform === "win32" ? "junction" : "dir"
            );
            let replaceDuringConfirmation = true;
            const { service, warnings, messages } = setup([root, linkedRoot], {
                approve: async () => {
                    if (replaceDuringConfirmation) {
                        await fs.rename(expected, `${expected}-renamed`);
                        await install(root, "mcu-variables");
                        replaceDuringConfirmation = false;
                    }
                    return true;
                }
            });
            await service.refresh();
            assert.strictEqual(await service.remove(), false);
            assert.strictEqual(warnings[0].options.detail, await fs.realpath(expected));
            assert.ok((await fs.lstat(expected)).isDirectory());
            assert.ok((await fs.lstat(linkedSkill)).isSymbolicLink());
            assert.ok((await fs.lstat(nested)).isDirectory());
            assert.ok((await fs.lstat(protectedSkill)).isDirectory());
            assert.ok(messages.some(({ notice }) => notice?.key === "agent.legacySkillsRemovalFailed"));
            assert.strictEqual(await service.remove(), true);
            assert.ok(messages.some(({ type, id }) => type === "noticeClear" && id === "legacySkillsRemovalFailed"));
            await assert.rejects(fs.lstat(expected), { code: "ENOENT" });
            assert.ok((await fs.lstat(`${expected}-renamed`)).isDirectory());
        } finally {
            fixture.dispose();
        }
    });

    await scenario("Recognize an unmarked historical copy with Windows line endings", async () => {
        const fixture = createFixture();
        try {
            const text = "---\nname: mcu-download\n---\n";
            const hash = crypto
                .createHash("sha1")
                .update(`blob ${Buffer.byteLength(text)}\0${text}`)
                .digest("hex");
            const { LegacySkillsCleanup: Cleanup } = loadModule("src/services/legacySkillsCleanup.js", {
                "./legacySkillSignatures.json": { "mcu-download/SKILL.md": [hash] }
            });
            const file = await write(fixture.temp, ".agents/skills/mcu-download/SKILL.md", text.replace(/\n/g, "\r\n"));
            const { vscode, messages, view } = setup([fixture.temp], { approve: async () => true });
            const t = (key) => key;
            const notices = new NoticeService({ vscode, t, view: () => view });
            const cleanup = new Cleanup({ vscode, t, notices: () => notices });
            await cleanup.refresh();
            assert.strictEqual(messages[0].id, CLEANUP_COMMAND);
            assert.strictEqual(await cleanup.remove(), true);
            await assert.rejects(fs.lstat(file), { code: "ENOENT" });
        } finally {
            fixture.dispose();
        }
    });
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
