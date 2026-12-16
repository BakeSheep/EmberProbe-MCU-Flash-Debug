"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { scenario } = require("./helpers/scenario");
const {
    MAX_URL_LENGTH,
    openExternalLink,
    openSourceLink,
    resolveSourceFiles,
    validateExternalUrl
} = require("../src/services/rttLinkResolver");

function createVscode({ roots = [], findFiles = async () => [], pick = async (items) => items[0] } = {}) {
    const openedExternal = [];
    const openedDocs = [];
    const shownDocs = [];
    const vscode = {
        Uri: {
            parse: (value) => ({ toString: () => value, raw: value }),
            file: (fsPath) => ({ fsPath })
        },
        Position: class {
            constructor(line, character) {
                this.line = line;
                this.character = character;
            }
        },
        Range: class {
            constructor(start, end) {
                this.start = start;
                this.end = end;
            }
        },
        env: {
            openExternal: async (uri) => {
                openedExternal.push(uri.toString());
                return true;
            }
        },
        workspace: {
            workspaceFolders: roots.map((fsPath) => ({ uri: { fsPath } })),
            findFiles,
            openTextDocument: async (uri) => {
                openedDocs.push(uri.fsPath);
                return { uri };
            }
        },
        window: {
            showQuickPick: async (items, options) => pick(items, options),
            showTextDocument: async (doc, options) => {
                shownDocs.push({ fsPath: doc.uri.fsPath, options });
                return doc;
            }
        }
    };
    return { vscode, openedExternal, openedDocs, shownDocs };
}

(async () => {
    await scenario("external link validation only permits bounded http and https URLs", async () => {
        assert.strictEqual(validateExternalUrl("https://example.com/docs?a=1"), "https://example.com/docs?a=1");
        assert.strictEqual(validateExternalUrl("http://127.0.0.1:8080/status"), "http://127.0.0.1:8080/status");
        for (const bad of [
            "",
            "   ",
            null,
            42,
            "file:///etc/passwd",
            "javascript:alert(1)",
            "command:workbench.action.terminal.new",
            "vscode://settings",
            "ftp://example.com/a",
            "https://example.com/" + "a".repeat(MAX_URL_LENGTH)
        ]) {
            assert.strictEqual(validateExternalUrl(bad), null, String(bad));
        }

        const { vscode, openedExternal } = createVscode();
        assert.strictEqual(await openExternalLink(vscode, "https://example.com/guide"), true);
        assert.strictEqual(await openExternalLink(vscode, "javascript:alert(1)"), false);
        assert.deepStrictEqual(openedExternal, ["https://example.com/guide"]);
    });

    await scenario("source link resolver opens workspace files and blocks paths outside workspace", async () => {
        const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-rtt-links-")));
        const workspace = path.join(temp, "project");
        const outside = path.join(temp, "outside.c");
        const mainFile = path.join(workspace, "Core", "Src", "main.c");
        const dupFile = path.join(workspace, "Tests", "main.c");
        fs.mkdirSync(path.dirname(mainFile), { recursive: true });
        fs.mkdirSync(path.dirname(dupFile), { recursive: true });
        fs.writeFileSync(mainFile, "int main(void) { return 0; }\n");
        fs.writeFileSync(dupFile, "int main(void) { return 1; }\n");
        fs.writeFileSync(outside, "int secret = 1;\n");

        try {
            const { vscode, shownDocs } = createVscode({
                roots: [workspace],
                findFiles: async (pattern) => {
                    if (pattern === "**/main.c") return [{ fsPath: mainFile }, { fsPath: dupFile }];
                    return [];
                },
                pick: async (items) => items.find((item) => item.description.startsWith("Tests/"))
            });

            // Relative path, Windows separator, ./ prefix, build-dir ../ prefix, absolute path and deep cross-machine suffix.
            for (const candidate of [
                "Core/Src/main.c",
                "Core\\Src\\main.c",
                "./Core/Src/main.c",
                "../Core/Src/main.c",
                mainFile,
                "/docker/build/repo/Core/Src/main.c",
                "/home/runner/work/org/repo/build/firmware/target/Core/Src/main.c"
            ]) {
                const resolved = await resolveSourceFiles(vscode, candidate);
                assert.deepStrictEqual(resolved, [mainFile], candidate);
            }

            // Basename-only resolves via findFiles and lets user choose when ambiguous.
            assert.strictEqual(
                await openSourceLink(vscode, { path: "main.c", line: 12, column: 4 }, { t: (key) => key }),
                true
            );
            assert.strictEqual(shownDocs.at(-1).fsPath, dupFile);
            assert.strictEqual(shownDocs.at(-1).options.selection.start.line, 11);
            assert.strictEqual(shownDocs.at(-1).options.selection.start.character, 3);

            // Unique relative path opens directly without picker and defaults column to 1.
            assert.strictEqual(await openSourceLink(vscode, { path: "Core/Src/main.c", line: 5 }), true);
            assert.strictEqual(shownDocs.at(-1).fsPath, mainFile);
            assert.strictEqual(shownDocs.at(-1).options.selection.start.line, 4);
            assert.strictEqual(shownDocs.at(-1).options.selection.start.character, 0);

            // Paths outside workspace or malformed line/column numbers are rejected.
            for (const blocked of [outside, "../outside.c", "Core/Src/missing.c", "a\0b.c", "*.c", ""]) {
                assert.deepStrictEqual(await resolveSourceFiles(vscode, blocked), [], blocked);
            }
            for (const badReq of [
                null,
                { path: "Core/Src/main.c", line: 0 },
                { path: "Core/Src/main.c", line: -1 },
                { path: "Core/Src/main.c", line: 1.5 },
                { path: "Core/Src/main.c", line: 1, column: 0 },
                { path: outside, line: 1 }
            ]) {
                assert.strictEqual(await openSourceLink(vscode, badReq), false);
            }

            // Symlink escaping the workspace is rejected when the platform permits creating symlinks.
            const linkPath = path.join(workspace, "escape.c");
            let linked = false;
            try {
                fs.symlinkSync(outside, linkPath);
                linked = true;
            } catch {
                /* Windows without symlink privilege. */
            }
            if (linked) {
                assert.deepStrictEqual(await resolveSourceFiles(vscode, "escape.c"), []);
            }

            // Cancelled quick pick does not open any document.
            const cancelled = createVscode({
                roots: [workspace],
                findFiles: async () => [{ fsPath: mainFile }, { fsPath: dupFile }],
                pick: async () => undefined
            });
            assert.strictEqual(await openSourceLink(cancelled.vscode, { path: "main.c", line: 1 }), false);
            assert.deepStrictEqual(cancelled.shownDocs, []);

            // Empty workspace returns no matches.
            const emptyWs = createVscode({ roots: [] });
            assert.deepStrictEqual(await resolveSourceFiles(emptyWs.vscode, "Core/Src/main.c"), []);
        } finally {
            fs.rmSync(temp, { recursive: true, force: true });
        }
    });

    console.log("RTT link resolver tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
