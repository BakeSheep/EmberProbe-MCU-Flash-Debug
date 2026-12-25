"use strict";
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { scenario } = require("./helpers/scenario");
const { render } = require("./helpers/render-webview");
const { getModernWebviewContent } = require("../src/modernView");
const { createSidebarHandler } = require("../src/controllers/sidebarRoutes");
const { previewDeployment } = require("../src/services/deploymentPreview");
const { NoticeService } = require("../src/services/noticeService");
const { t } = require("../src/i18n");

async function run() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ember-preview-"));
    const page = render(getModernWebviewContent({}, "en"), {}, { keepStyles: true });
    const folder = { uri: { scheme: "file", fsPath: root } };
    const cmd = "mcu-vscode.previewDeployment";
    const row = page.document.querySelector('#otherConfig [data-command="' + cmd + '"]');
    const section = page.document.getElementById("otherConfig");
    const messages = [];
    let picks,
        scans = 0;
    const vscode = {
        RelativePattern: class {
            constructor(folder) {
                this.base = folder;
            }
        },
        workspace: {
            isTrusted: false,
            findFiles: async (pattern) => {
                assert.strictEqual(pattern.base, folder);
                scans++;
                return fs
                    .readdirSync(root)
                    .filter((f) => /\.(bin|hex|elf|stldr)$/i.test(f))
                    .map((f) => ({ fsPath: path.join(root, f) }));
            }
        },
        window: {
            showQuickPick: async (items, options) => picks(items, options),
            showInputBox: async () => "0x8000000",
            showInformationMessage: async (title, options) => messages.push(options.detail)
        }
    };
    const view = { webview: { postMessage: (m) => page.send(m) } };
    const host = {
        _commandContext: () => ({ folder }),
        _t: t.bind(null, "en"),
        _notices: new NoticeService({ vscode, t, view: () => view }),
        commandHandlers: { [cmd]: () => previewDeployment(host, vscode) }
    };
    const route = createSidebarHandler(host, view, vscode);
    async function click() {
        row.click();
        const message = page.messages.at(-1);
        assert.equal(message.cmd, cmd);
        await route(message);
    }
    try {
        await scenario("Other Configuration hides single-output and untrusted workspaces", async () => {
            section.open = true;
            section.dispatchEvent(new page.window.Event("toggle"));
            const discover = page.messages.at(-1);
            assert.equal(discover.type, "discoverDeployment");
            await route(discover);
            assert.equal(scans, 0);
            assert.equal(page.window.getComputedStyle(row).display, "none");
            vscode.workspace.isTrusted = true;
            fs.writeFileSync(path.join(root, "app.bin"), "abcd");
            fs.writeFileSync(path.join(root, "app.hex"), ":0400000001020304F2\n:00000001FF\n");
            await route(discover);
            assert(row.hidden);
            fs.writeFileSync(path.join(root, "boot.bin"), "boot");
            await route(discover);
            assert(!row.hidden);
            page.send({ type: "setLang", lang: "zh" });
            assert(row.textContent.includes("预览部署计划"));
        });
        await scenario("Sidebar click previews explicit choices without touching the workspace", async () => {
            picks = (items, options) => {
                assert(options.canPickMany);
                assert.match(items.at(-1).description, /bootloader/);
                return items.filter((item) => !item.boot);
            };
            await click();
            assert.match(messages[0], /0x08000000–0x08000003/);
            assert.match(messages[0], /0x00000000–0x00000003/);
            assert.match(messages[0], /SHA-256 · [a-f0-9]{64}/);
            assert(!messages[0].includes("boot.bin"));
            assert.deepStrictEqual(fs.readdirSync(root).sort(), ["app.bin", "app.hex", "boot.bin"]);
        });
        await scenario("A loader candidate needs explicit selection and is never treated as firmware", async () => {
            const { stldrFixture } = require("./helpers/stldr-fixture");
            const loader = "Board.stldr";
            fs.writeFileSync(path.join(root, loader), stldrFixture());
            picks = (items) => undefined;
            await click();
            assert.equal(messages.length, 1);
            picks = (items) => items.find((item) => item.loader === loader);
            await click();
            assert.match(messages.pop(), /0x90000000–0x90FFFFFF[\s\S]*4096[\s\S]*SHA-256/);
            assert.equal(messages.length, 1);
            fs.unlinkSync(path.join(root, loader));
        });
        await scenario("Explicit JSON template previews separate hashes without claiming a build match", async () => {
            const { buildElf32 } = require("./helpers/elf-fixture");
            const { stldrFixture } = require("./helpers/stldr-fixture");
            const digest = (bytes) => require("crypto").createHash("sha256").update(bytes).digest("hex");
            const config = structuredClone(require("../resources/deployment.schema.json").defaultSnippets[0].body);
            const profile = config.profiles[0];
            const loader = stldrFixture();
            const elf = buildElf32({ programHeaders: [{ vaddr: 0x24000000, filesz: 4 }] });
            assert.equal(profile.externalLoader.sha256, "0".repeat(64));
            Object.assign(profile.externalLoader, {
                file: "fixture.stldr",
                symbols: "app.elf",
                sha256: digest(loader)
            });
            profile.images[0].file = "app.bin";
            fs.writeFileSync(path.join(root, "app.elf"), elf);
            fs.writeFileSync(path.join(root, "fixture.stldr"), loader);
            fs.writeFileSync(path.join(root, "emberprobe.json"), JSON.stringify(config));
            picks = (items, options) => {
                assert(options.matchOnDescription);
                assert.match(items[0].description, /STM32H750VB.*example-revA.*app\.bin.*app\.elf/);
                return items[0];
            };
            await click();
            const detail = messages.pop();
            assert(detail.includes("ELF SHA-256 · " + digest(elf)));
            assert(detail.includes("BIN SHA-256 · " + digest("abcd")));
            assert.match(detail, /unverified.*Startup handoff is not checked/);
            for (const file of ["app.elf", "fixture.stldr", "emberprobe.json"]) fs.unlinkSync(path.join(root, file));
        });
        await scenario("Cancellation, revoked trust and cancelled BIN address never yield a plan", async () => {
            picks = () => undefined;
            await click();
            picks = (items) => [items[0]];
            vscode.window.showInputBox = async () => undefined;
            await click();
            picks = (items) => {
                folder.uri.fsPath = path.join(root, "other");
                return [items[1]];
            };
            await click();
            folder.uri.fsPath = root;
            picks = (items) => {
                vscode.workspace.isTrusted = false;
                return [items[1]];
            };
            await click();
            assert.equal(messages.length, 1);
            page.assertHealthy();
        });
    } finally {
        page.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
}
run();
