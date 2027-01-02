"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { SvdManager, findFiles } = require("../src/services/svdManager");
const { scenario } = require("./helpers/scenario");
const { publishFile } = require("./helpers/publish-file");
const { waitFor } = require("./helpers/wait");
const { createAgentRoutes } = require("../src/services/agentRoutes");

const SVD = Buffer.from(
    `<?xml version="1.0"?><device><name>STM32F40x</name><vendor>STMicroelectronics</vendor><peripherals><peripheral><name>GPIOA</name><baseAddress>0x40020000</baseAddress></peripheral></peripherals></device>`
);

(async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "emberprobe-manager-"));
    const workspacePath = path.join(root, "workspace");
    const storagePath = path.join(root, "storage");
    await fs.promises.mkdir(workspacePath);
    await fs.promises.mkdir(storagePath);
    const scanPath = path.join(root, "bounded-scan");
    await fs.promises.mkdir(scanPath);
    for (let index = 0; index < 10; index += 1)
        await fs.promises.writeFile(path.join(scanPath, `file-${index}.txt`), "x");
    let scanned = 0;
    findFiles(
        scanPath,
        () => {
            scanned += 1;
            return false;
        },
        100,
        3
    );
    assert.strictEqual(scanned, 3, "file discovery must stop at the visited-entry budget even without matches");
    const elf = path.join(workspacePath, "firmware.elf");
    const svd = path.join(workspacePath, "chip.svd");
    await fs.promises.writeFile(elf, "ELF");
    await fs.promises.writeFile(svd, SVD);
    await fs.promises.writeFile(path.join(workspacePath, "board.ioc"), "Mcu.Name=STM32F407VGT6\n");

    const folder = { name: "workspace", uri: { fsPath: workspacePath, toString: () => `file://${workspacePath}` } };
    const wsState = { elf, mcu: "stm32f4x.cfg" };
    const globalState = {};
    const quickPicks = [];
    const statuses = [];
    const messages = [];
    const reports = [];
    const Uri = {
        file(file) {
            return { fsPath: file, toString: () => `file://${file}` };
        }
    };
    const vscode = {
        Uri,
        ProgressLocation: { Notification: 15 },
        workspace: {
            workspaceFolders: [folder],
            getWorkspaceFolder(uri) {
                return uri.fsPath.startsWith(workspacePath) ? folder : undefined;
            }
        },
        window: {
            async showOpenDialog() {
                return [{ fsPath: svd }];
            },
            async showQuickPick(items) {
                return quickPicks.length ? quickPicks.shift()(items) : items[0];
            },
            async showWarningMessage(message, options, accept) {
                messages.push(message);
                return accept;
            },
            async showInformationMessage(message) {
                messages.push(message);
            },
            async showErrorMessage(message) {
                messages.push(message);
            },
            async withProgress(options, task) {
                return task({ report: (value) => reports.push(value) }, { onCancellationRequested() {} });
            }
        }
    };
    const context = {
        globalStorageUri: { fsPath: storagePath },
        workspaceState: {
            get(key) {
                return wsState[key];
            },
            async update(key, value) {
                if (value === undefined) delete wsState[key];
                else wsState[key] = value;
            }
        },
        globalState: {
            get(key) {
                return globalState[key];
            },
            async update(key, value) {
                globalState[key] = value;
            }
        }
    };
    const candidate = {
        device: "STM32F407VG",
        family: "STM32F4",
        vendor: "STMicroelectronics",
        core: "CM4",
        svd: "SVD/STM32F40x.svd",
        pdscUrl: "https://example.invalid/Keil.STM32F4xx_DFP.pdsc",
        packageVendor: "Keil",
        packageName: "STM32F4xx_DFP",
        packageVersion: "2.0.0",
        license: { gating: true, items: [{ title: "Test", spdx: "MIT" }] }
    };
    const official = {
        async discover(_identity, options) {
            options.onProgress({ phase: "catalog", current: 1, total: 5, percent: 100 });
            return [candidate];
        },
        async download(selected, options) {
            assert.strictEqual(selected, candidate);
            options.onProgress({ phase: "downloading", received: 50, total: 100, percent: 50 });
            options.onProgress({ phase: "validating", percent: 100 });
            assert.strictEqual(
                await options.onLicense({ source: candidate.pdscUrl, licenses: candidate.license.items }),
                true
            );
            return { buffer: SVD, sourceUrl: "https://example.invalid/Keil.STM32F4xx_DFP.2.0.0.pack", candidate };
        }
    };
    const manager = new SvdManager({
        vscode,
        context,
        cacheKeys: { elfPath: "elf", mcuCore: "mcu", svdPath: "svd" },
        t: (key, params) => `${key}${params ? JSON.stringify(params) : ""}`,
        getChipInfo: () => ({ core: "Cortex-M4" }),
        onStatus: (status) => statuses.push(status),
        official
    });

    assert.strictEqual(manager.workspaceForElf(), folder);
    assert.strictEqual(manager.identityFor(folder).device, "STM32F407VGT6");
    await scenario("parallel discovery shares one scan and an explicit clear wins", async () => {
        const findCompatible = manager.library.findCompatible.bind(manager.library);
        let scanCount = 0;
        let releaseScan;
        const scanGate = new Promise((resolve) => (releaseScan = resolve));
        manager.library.findCompatible = async (...args) => {
            scanCount++;
            await scanGate;
            return findCompatible(...args);
        };
        try {
            assert.strictEqual(await manager.peekBound(folder), null);
            const debugPath = manager.pathForDebug(folder);
            await waitFor(() => scanCount === 1);
            const pending = manager.resolveForFolder(folder);
            await manager.library.bind(folder.uri, "");
            releaseScan();
            assert.strictEqual(await debugPath, "");
            assert.strictEqual(await pending, null);
            await waitFor(() => manager.discoveries.size === 0);
            assert.strictEqual(scanCount, 1);
            assert.strictEqual(await manager.peekBound(folder), null);
        } finally {
            releaseScan();
            manager.library.findCompatible = findCompatible;
        }
    });
    await scenario("device mismatches reuse the XML parse and validate each identity", async () => {
        const validate = manager.library.validator.validate.bind(manager.library.validator);
        let parses = 0;
        manager.library.validator.validate = (...args) => {
            parses++;
            return validate(...args);
        };
        try {
            await assert.rejects(manager.library.validate(SVD, { device: "STM32H750VBT6" }), {
                code: "SVD_DEVICE_MISMATCH"
            });
            assert.strictEqual((await manager.library.validate(SVD, { device: "STM32F407VGT6" })).device, "STM32F40x");
            await assert.rejects(manager.library.validate(SVD, { device: "STM32H750VBT6" }), {
                code: "SVD_DEVICE_MISMATCH"
            });
            assert.strictEqual(parses, 1);
        } finally {
            manager.library.validator.validate = validate;
        }
    });
    const firstDebugPath = await manager.pathForDebug(folder);
    assert(firstDebugPath.includes("svd-library"));
    const auto = await manager.peekBound(folder);
    assert.strictEqual(firstDebugPath, auto?.path);
    assert.strictEqual(await manager.currentPath(folder), auto.path);
    assert.strictEqual((await manager.selectExisting(folder)).hash, auto.hash);

    await manager.syncStatus(folder);
    assert(statuses.some((status) => status.state === "configured"));

    await scenario("A concurrent SVD repair retries once without clearing or rediscovering the binding", async () => {
        const library = manager.library;
        const stamp = library.bindingStamp(folder.uri);
        const read = library.read.bind(library);
        let reads = 0;
        let changing = false;
        library.read = async (file) => {
            const bytes = await read(file);
            if (++reads === 1 || changing) publishFile(file, bytes);
            return bytes;
        };
        try {
            library.hashedFile = null;
            assert.equal((await manager.resolveForFolder(folder)).source, "binding");
            assert.equal(reads, 2);
            changing = true;
            library.hashedFile = null;
            await assert.rejects(manager.resolveForFolder(folder), { code: "SVD_CHANGED" });
            assert.equal(reads, 4);
            assert.equal(library.bindingStamp(folder.uri), stamp);
            assert.equal(wsState.svd, auto.path);
        } finally {
            delete library.read;
        }
        assert.equal((await manager.peekBound(folder)).hash, auto.hash);
    });

    const downloaded = await manager.downloadOfficial(folder);
    assert(downloaded?.metadata?.packageVersion === "2.0.0");
    assert(statuses.some((status) => status.state === "downloading"));
    assert(statuses.some((status) => status.key === "svd.catalogProgress" && status.percent === null));
    assert(reports.some((report) => report.message.includes("svd.catalogProgress") && report.increment === undefined));
    assert.deepStrictEqual(
        reports.filter((report) => report.increment !== undefined).map((report) => report.increment),
        [50, 50],
        "metadata checks must not advance the Pack download percentage"
    );
    assert(messages.some((message) => message.includes("svd.configuredNextDebug")));

    quickPicks.push((items) => items.find((item) => item.entry));
    assert((await manager.switchBinding(folder)).hash);
    quickPicks.push((items) => items.find((item) => item.action === "clear"));
    assert.strictEqual(await manager.switchBinding(folder), true);
    assert(statuses.some((status) => status.state === "idle"));

    quickPicks.push((items) => items.find((item) => item.action === "select"));
    assert((await manager.switchBinding(folder)).hash);
    assert.strictEqual(manager.cancel(), false, "cancel should report when no download is active");
    await scenario("MCP uses the SVD library and official license prompt", async () => {
        const routes = createAgentRoutes({ _svdManager: manager });
        const alternate = path.join(workspacePath, "alternate.svd");
        await fs.promises.writeFile(alternate, Buffer.concat([SVD, Buffer.from("\n")]));
        const entry = await manager.library.importFile(alternate);
        const page = await routes["svd.list"]({ count: 1 });
        assert.strictEqual(page.entries.length, 1);
        assert.strictEqual(page.nextStart, 1);
        assert.strictEqual(page.binding.hash, auto.hash);
        const next = await routes["svd.list"]({ start: page.nextStart, count: 1 });
        assert.notStrictEqual(next.entries[0].hash, page.entries[0].hash);
        assert.strictEqual(next.nextStart, undefined);
        await assert.rejects(routes["svd.list"]({ count: 0 }), { code: "INVALID_PARAMS" });
        const bindSvd = async (hash) => (await routes["workspace.config"]({ svdHash: hash })).svd;
        assert.strictEqual((await bindSvd(entry.hash)).binding.hash, entry.hash);
        await assert.rejects(bindSvd("f".repeat(64)), { code: "SVD_NOT_FOUND" });
        await assert.rejects(bindSvd("../chip.svd"), { code: "INVALID_SVD_ID" });
        const incompatible = path.join(workspacePath, "other.svd");
        await fs.promises.writeFile(incompatible, SVD.toString().replace("STM32F40x", "STM32H750VBT6"));
        const other = await manager.library.importFile(incompatible);
        await assert.rejects(bindSvd(other.hash), { code: "SVD_DEVICE_MISMATCH" });
        assert.strictEqual((await routes["svd.list"]({})).total, 2);
        assert.deepStrictEqual(await bindSvd(""), { binding: null });
        assert.strictEqual(wsState.svd, undefined);
        const notices = messages.length;
        const result = await routes["svd.download"]();
        assert.strictEqual(result.state, "configured");
        assert.strictEqual(result.binding.hash, auto.hash);
        assert(messages.slice(notices).some((message) => message.includes("svd.acceptLicense")));
    });
    await scenario("An official SVD download cannot overwrite a newer binding", async () => {
        const routes = createAgentRoutes({ _svdManager: manager });
        const download = official.download;
        official.download = async (...args) => {
            await routes["workspace.config"]({ svdHash: "" });
            return download(...args);
        };
        try {
            await assert.rejects(routes["svd.download"](), { code: "SVD_BINDING_CHANGED" });
            assert.strictEqual((await routes["svd.list"]({})).binding, null);
        } finally {
            official.download = download;
        }
    });

    await scenario(
        "Download progress chunks at the same percentage are throttled without dropping state transitions",
        async () => {
            const chunkStatuses = [];
            const chunkReports = [];
            let fakeNow = 1000;
            const throttledVscode = {
                ...vscode,
                window: {
                    ...vscode.window,
                    async withProgress(options, task) {
                        return task({ report: (value) => chunkReports.push(value) }, { onCancellationRequested() {} });
                    }
                }
            };
            const throttled = new SvdManager({
                vscode: throttledVscode,
                context,
                cacheKeys: { elfPath: "elf", mcuCore: "mcu", svdPath: "svd" },
                t: (key) => key,
                clock: { now: () => fakeNow },
                onStatus: (status) => chunkStatuses.push(status),
                official: {
                    async discover(_id, options) {
                        options.onProgress({ phase: "catalog", percent: null });
                        options.onProgress({ phase: "catalog", percent: null });
                        return [candidate];
                    },
                    async download(selected, options) {
                        for (let i = 0; i < 50; i += 1) {
                            options.onProgress({ phase: "downloading", received: 20 + i, total: 100, percent: 25 });
                        }
                        options.onProgress({ phase: "downloading", received: 100, total: 100, percent: 100 });
                        options.onProgress({ phase: "validating", percent: 100 });
                        options.onProgress({ phase: "validating", percent: 100 });
                        return { buffer: SVD, sourceUrl: "https://example.invalid/test.pack", candidate: selected };
                    }
                }
            });
            await throttled.downloadOfficial(folder);
            assert.strictEqual(
                chunkStatuses.filter((status) => status.key === "svd.downloading" && status.percent === 25).length,
                1,
                "duplicate chunks at the same percentage must emit only one svdStatus update"
            );
            assert.strictEqual(
                chunkStatuses.filter((status) => status.state === "validating").length,
                1,
                "duplicate validating ticks must emit only one svdStatus update"
            );
            assert.strictEqual(
                chunkStatuses[chunkStatuses.length - 1].state,
                "configured",
                "final status must be configured"
            );
            assert.deepStrictEqual(
                chunkReports.filter((report) => report.increment !== undefined).map((report) => report.increment),
                [25, 75]
            );
            fakeNow += 0;
            const unknownStatuses = [];
            const unknownTotal = new SvdManager({
                vscode: throttledVscode,
                context,
                cacheKeys: { elfPath: "elf", mcuCore: "mcu", svdPath: "svd" },
                t: (key) => key,
                clock: { now: () => fakeNow },
                onStatus: (status) => unknownStatuses.push(status),
                official: {
                    async discover() {
                        return [candidate];
                    },
                    async download(selected, options) {
                        options.onProgress({ phase: "downloading", received: 1024, total: 0, percent: null });
                        fakeNow += 50;
                        options.onProgress({ phase: "downloading", received: 2048, total: 0, percent: null });
                        fakeNow += 200;
                        options.onProgress({ phase: "downloading", received: 3072, total: 0, percent: null });
                        return { buffer: SVD, sourceUrl: "https://example.invalid/test.pack", candidate: selected };
                    }
                }
            });
            await unknownTotal.downloadOfficial(folder);
            assert.strictEqual(
                unknownStatuses.filter((status) => status.key === "svd.downloading").length,
                2,
                "unknown-length downloads must throttle svdStatus updates within 200ms"
            );
        }
    );

    const cancelling = new SvdManager({
        vscode,
        context,
        cacheKeys: { elfPath: "elf", mcuCore: "mcu", svdPath: "svd" },
        t: (key) => key,
        onStatus: (status) => statuses.push(status),
        official: {
            async discover(identity, options) {
                return new Promise((resolve, reject) =>
                    options.signal.addEventListener(
                        "abort",
                        () => reject(Object.assign(new Error("cancelled"), { code: "DOWNLOAD_CANCELLED" })),
                        { once: true }
                    )
                );
            }
        }
    });
    const cancelledDownload = cancelling.downloadOfficial(folder);
    await new Promise((resolve) => setImmediate(resolve));
    assert.strictEqual(cancelling.cancel(), true, "an active SVD operation should be cancellable from the sidebar");
    assert.strictEqual(await cancelledDownload, null);
    assert(
        statuses.some((status) => status.state === "cancelling"),
        "cancellation should immediately publish feedback"
    );
    assert(
        statuses.some((status) => status.key === "svd.cancelled"),
        "cancelled downloads should settle with a cancelled status"
    );

    const failing = new SvdManager({
        vscode,
        context,
        cacheKeys: { elfPath: "elf", mcuCore: "mcu", svdPath: "svd" },
        t: (key) => key,
        onStatus: (status) => statuses.push(status),
        official: {
            async discover() {
                throw Object.assign(new Error("network down"), { code: "TEST" });
            }
        }
    });
    await assert.rejects(failing.downloadOfficial(folder), { code: "TEST" });
    assert(statuses.some((status) => status.state === "error"));

    await scenario(
        "Serialized library.bind preserves concurrent workspace bindings and rejects tampered hashes",
        async () => {
            const secondFolder = { uri: { fsPath: path.join(root, "ws2"), toString: () => "file:///ws2" } };
            const hashA = "a".repeat(64);
            const hashB = "b".repeat(64);
            await Promise.all([manager.library.bind(folder.uri, hashA), manager.library.bind(secondFolder.uri, hashB)]);
            assert.strictEqual(manager.library.bindings()[folder.uri.toString()], hashA);
            assert.strictEqual(manager.library.bindings()[secondFolder.uri.toString()], hashB);
            const tamperedDir = path.join(manager.library.root, hashA);
            await fs.promises.mkdir(tamperedDir, { recursive: true });
            await fs.promises.writeFile(path.join(tamperedDir, "device.svd"), "<device><name>Tampered</name></device>");
            assert.strictEqual(
                await manager.library.resolveBound(folder.uri, null, { readOnly: true }),
                null,
                "resolveBound rejects a library file whose SHA-256 does not match its directory hash"
            );
        }
    );

    await fs.promises.rm(root, { recursive: true, force: true });
    console.log("SVD manager tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
