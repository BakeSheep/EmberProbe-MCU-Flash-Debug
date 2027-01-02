"use strict";
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { inspectElf } = require("../elfFile");
const { assertWriteIdentity } = require("../hardware/probeConnection");
const { imageRanges } = require("./flashImageBounds");
const { detectRamOrWorkAreaIssue } = require("../deployment/openocdScript");
const { deploymentError } = require("../deployment/schema");

// Check the resolved connection, including the serial OpenOCD will actually use.
function assertDeploymentIdentity(expected, actual, cwd) {
    const selection = actual.selectionIdentity;
    const serial = expected?.probeSerial;
    if (
        !serial ||
        actual.probeSerial !== serial ||
        (actual.adapterSerial ?? serial) !== serial ||
        (selection && (selection.anonymous || selection.serial !== serial)) ||
        (expected.deviceId && (actual.deviceId || selection?.deviceId) !== expected.deviceId) ||
        (expected.deviceId && selection?.deviceId && selection.deviceId !== expected.deviceId) ||
        expected.probe !== actual.probe ||
        (expected.script || expected.target) !== actual.target ||
        (expected.transport && expected.transport !== "auto" && actual.transport !== expected.transport) ||
        (expected.targetDescription !== undefined &&
            (actual.native?.targetDescription || "") !==
                (expected.targetDescription ? path.resolve(cwd, expected.targetDescription) : ""))
    ) {
        throw deploymentError("deployment.changed");
    }
}

const NATIVE_PHASE_LABELS = Object.freeze({
    fill: "读取保留扇区数据",
    erase: "擦除 Flash 扇区",
    program: "写入固件",
    verify: "校验固件",
    reset: "复位目标芯片"
});

function sanitizeTerminalText(text) {
    return String(text || "").replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
}

function formatSeconds(ms) {
    return (ms / 1000).toFixed(2);
}

function formatRate(bytes, ms) {
    if (!bytes || !ms || ms <= 0) return "";
    const kibPerSec = bytes / 1024 / (ms / 1000);
    return `${kibPerSec.toFixed(1)} KiB/s`;
}

function createNativeTerminalLogger(vscode, runner, displayElfPath, onProgress) {
    const acquired = vscode?.window?.createTerminal && runner?.acquireTerminal ? runner.acquireTerminal(vscode) : null;
    const writeEmitter = acquired?.writeEmitter || null;
    if (acquired?.terminal) acquired.terminal.show(true);
    let inlineOpen = false;
    const closeInline = () => {
        if (!inlineOpen || !writeEmitter) return;
        writeEmitter.fire("\r\n");
        inlineOpen = false;
    };
    const print = (text, color = "") => {
        if (!writeEmitter) return;
        closeInline();
        writeEmitter.fire(`${color}${text}\x1b[0m\r\n`);
    };
    const printInline = (text) => {
        if (!writeEmitter) return;
        writeEmitter.fire(`\r\x1b[2K${text}`);
        inlineOpen = true;
    };
    if (acquired && !acquired.created) writeEmitter?.fire("\r\n");
    print("\x1b[1;36mEmberProbe 固件下载\x1b[0m");
    print(`固件 ${displayElfPath}`);
    return {
        signal: acquired?.signal,
        onPlan(plan) {
            print(
                `探针 ${sanitizeTerminalText(plan.probe)} · 目标 ${sanitizeTerminalText(plan.target)}（probe-rs）\r\n`
            );
        },
        onAttached(identity) {
            const uid = identity.native?.targetUid ? `（UID ${identity.native.targetUid}）` : "";
            const speedKhz = identity.native?.speedKhz || identity.adapterSpeedKhz;
            print(`→ 目标芯片 ${sanitizeTerminalText(identity.target)}${uid}`);
            if (speedKhz) {
                print(`→ 烧录时钟 ${speedKhz} kHz`);
                onProgress?.({
                    stage: "adapter",
                    level: "info",
                    key: "run.flashClock",
                    params: { clock: `${speedKhz} kHz` }
                });
            }
        },
        onProgress(event) {
            const label = NATIVE_PHASE_LABELS[event?.phase];
            if (!label) return;
            const done = Number(event.done) || 0;
            const total = Number(event.total) || 0;
            if (event.state === "start") {
                if (event.phase === "program")
                    onProgress?.({ stage: "program", level: "info", key: "run.programStart" });
                else if (event.phase === "verify")
                    onProgress?.({ stage: "verify", level: "info", key: "run.verifyStart" });
                else if (event.phase === "reset")
                    onProgress?.({ stage: "reset_run", level: "info", key: "run.resetTarget" });
                printInline(`→ 正在${label}…`);
                return;
            }
            if (event.state === "progress") {
                if (total > 0) {
                    const percent = Math.min(100, Math.round((done / total) * 100));
                    printInline(`→ 正在${label} ${percent}%（${done}/${total} bytes）`);
                } else {
                    printInline(`→ 正在${label}（${done} bytes）`);
                }
                return;
            }
            if (event.state === "done") {
                const elapsed = Number(event.elapsedMs) > 0 ? `（${formatSeconds(event.elapsedMs)}s）` : "";
                if (writeEmitter) {
                    writeEmitter.fire(`\r\x1b[2K\x1b[32m✓ ${label}完成${elapsed}\x1b[0m\r\n`);
                    inlineOpen = false;
                }
                if (event.phase === "verify") onProgress?.({ stage: "verify", level: "success", key: "run.verifyOk" });
            }
        },
        onSuccess(identity, result) {
            const elfName = displayElfPath.split("/").pop() || displayElfPath;
            const speedKhz = result?.speedKhz || identity.native?.speedKhz || identity.adapterSpeedKhz;
            const bytes = Number(result?.verifiedBytes) || 0;
            const programMs = Number(result?.programMs) || 0;
            const verifyMs = Number(result?.verifyMs) || 0;
            const elapsedMs = Number(result?.elapsedMs) || 0;
            const programRate = formatRate(bytes, programMs);
            const verifyRate = formatRate(bytes, verifyMs);
            print("\r\n\x1b[1;32m✓ 固件下载并校验成功\x1b[0m");
            print(`  固件 ${elfName}`);
            const chipLine = [identity.target, identity.native?.targetUid ? `UID ${identity.native.targetUid}` : ""]
                .filter(Boolean)
                .join(" · ");
            if (chipLine) print(`  芯片 ${sanitizeTerminalText(chipLine)}`);
            if (identity.probe) print(`  探针 ${sanitizeTerminalText(identity.probe)}`);
            if (speedKhz) print(`  烧录时钟 ${speedKhz} kHz`);
            if (bytes > 0) {
                const writeTiming =
                    programMs > 0
                        ? `，耗时 ${formatSeconds(programMs)}s${programRate ? `（${programRate}）` : ""}`
                        : "";
                const verifyTiming =
                    verifyMs > 0 ? `，耗时 ${formatSeconds(verifyMs)}s${verifyRate ? `（${verifyRate}）` : ""}` : "";
                print(`  写入 ${bytes} bytes${writeTiming}`);
                print(`  校验 ${bytes} bytes${verifyTiming}`);
            }
            if (elapsedMs > 0) print(`  总耗时 ${formatSeconds(elapsedMs)}s · 后端 probe-rs`);
            onProgress?.({ stage: "done", level: "success", key: "run.downloadSuccess" });
        },
        onError(error) {
            print("\r\n\x1b[1;31m✗ 下载失败\x1b[0m");
            if (error?.message) print(`  • ${sanitizeTerminalText(error.message)}`, "\x1b[31m");
        }
    };
}

class FlashService {
    constructor(runner, native) {
        this.runner = runner;
        this.native = native;
    }

    async download(vscode, options, onProgress) {
        if (this.native?.supportsDownload?.(options)) {
            return this.downloadNative(vscode, options, onProgress);
        }
        return this.downloadOpenOcd(vscode, options, onProgress);
    }

    async downloadNative(vscode, options, onProgress) {
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), "emberprobe-ui-flash-"));
        try {
            const { prepare: _prepare, onDownloaded, deployment, ...request } = options;
            if (deployment) {
                return await this._downloadDeploymentNative(vscode, directory, {
                    deployment,
                    onDownloaded,
                    request,
                    onProgress
                });
            }
            const snapshot = path.join(directory, "firmware.elf");
            const elf = await inspectElf(options.elf, { snapshot });
            const displayElfPath = sanitizeTerminalText(elf.path.replace(/\\/g, "/"));
            const logger = createNativeTerminalLogger(vscode, this.runner, displayElfPath, onProgress);
            onProgress?.({ level: "info", key: "backend.flashWorking" });
            try {
                const { result, identity } = await this.native.withPlan(
                    {
                        cwd: request.cwd,
                        elf: snapshot,
                        elfSha256: elf.sha256,
                        assertActive: request.assertActive,
                        signal: logger.signal,
                        onProgress: (event) => logger.onProgress(event)
                    },
                    async (plan, attach) => {
                        logger.onPlan(plan);
                        const { identity, perform } = await attach();
                        logger.onAttached(identity);
                        return { result: await perform(false), identity };
                    }
                );
                logger.onSuccess(identity, result);
                await Promise.resolve()
                    .then(() => onDownloaded?.({ elf: elf.path, sha256: elf.sha256, connection: identity }))
                    .catch(() => {});
                return result;
            } catch (error) {
                logger.onError(error);
                throw error;
            }
        } finally {
            await fs.rm(directory, { recursive: true, force: true });
        }
    }

    async downloadOpenOcd(vscode, options, onProgress) {
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), "emberprobe-ui-flash-"));
        try {
            const { prepare, onDownloaded, deployment, ...request } = options;
            if (deployment) {
                return await this._downloadDeploymentOpenOcd(vscode, directory, {
                    deployment,
                    prepare,
                    onDownloaded,
                    request,
                    onProgress
                });
            }
            const snapshot = path.join(directory, "firmware.elf");
            const elf = await inspectElf(options.elf, { snapshot });
            request.assertActive?.();
            const connection = prepare ? await prepare() : {};
            request.assertActive?.();
            assertWriteIdentity({ ...request, ...connection });
            let ramIssue = null;
            try {
                ramIssue = detectRamOrWorkAreaIssue(imageRanges({ file: snapshot }), request.target);
            } catch {
                // Ignore non-standard ELF layouts when computing optional RAM diagnostics.
            }
            const result = await this.runner.runOpenOcd(
                vscode,
                {
                    ...request,
                    ...connection,
                    ...(ramIssue ? { ramIssue } : {}),
                    elf: snapshot,
                    elfSha256: elf.sha256,
                    originalElf: elf.path
                },
                onProgress
            );
            // The download already succeeded; a failing record must not report it as failed.
            await Promise.resolve()
                .then(() => onDownloaded?.({ elf: elf.path, sha256: elf.sha256 }))
                .catch(() => {});
            return result;
        } finally {
            await fs.rm(directory, { recursive: true, force: true });
        }
    }

    async _downloadDeploymentNative(vscode, directory, { deployment, onDownloaded, request, onProgress }) {
        deployment.assertCurrent?.();
        const staged = await deployment.stage(directory);
        deployment.assertCurrent?.();
        const displayName = sanitizeTerminalText(
            deployment.displayName || deployment.plan?.profile?.name || "deployment"
        );
        if (staged.external) throw deploymentError("deployment.externalBackend");
        if (!staged.internalElf) throw deploymentError("deployment.empty");
        const stagedElf = await inspectElf(staged.internalElf);
        const logger = createNativeTerminalLogger(vscode, this.runner, displayName, onProgress);
        onProgress?.({ level: "info", key: "backend.flashWorking" });
        try {
            const { result, identity } = await this.native.withPlan(
                {
                    cwd: request.cwd,
                    elf: staged.internalElf,
                    elfSha256: stagedElf.sha256,
                    expectedImageBytes: deployment.expectedBytes,
                    assertActive: () => {
                        request.assertActive?.();
                        deployment.assertCurrent?.();
                    },
                    signal: logger.signal,
                    onProgress: (event) => logger.onProgress(event)
                },
                async (plan, attach) => {
                    assertDeploymentIdentity(deployment.identity, plan, request.cwd);
                    logger.onPlan(plan);
                    const { identity, perform } = await attach();
                    logger.onAttached(identity);
                    return { result: await perform(false), identity };
                }
            );
            logger.onSuccess(identity, result);
            await Promise.resolve()
                .then(() =>
                    onDownloaded?.({
                        elf: deployment.plan?.symbols?.path || staged.internalElf,
                        sha256: deployment.plan?.symbols?.sha256 || stagedElf.sha256,
                        connection: identity,
                        deployment
                    })
                )
                .catch(() => {});
            return result;
        } catch (error) {
            logger.onError(error);
            throw error;
        }
    }

    async _downloadDeploymentOpenOcd(vscode, directory, { deployment, prepare, onDownloaded, request, onProgress }) {
        deployment.assertCurrent?.();
        const staged = await deployment.stage(directory);
        deployment.assertCurrent?.();
        const displayName = sanitizeTerminalText(
            deployment.displayName || deployment.plan?.profile?.name || "deployment"
        );
        request.assertActive?.();
        const connection = prepare ? await prepare() : {};
        request.assertActive?.();
        deployment.assertCurrent?.();
        assertDeploymentIdentity(deployment.identity, { ...request, ...connection }, request.cwd);
        assertWriteIdentity({ ...request, ...connection });
        const result = await this.runner.runOpenOcd(
            vscode,
            {
                ...request,
                ...connection,
                elf: staged.internalElf || "",
                elfSha256: deployment.plan?.digest || "",
                originalElf: displayName,
                deploymentDisplayName: displayName,
                deploymentStaged: staged,
                ...(deployment.expectedUid ? { expectedUid: deployment.expectedUid } : {})
            },
            onProgress
        );
        await Promise.resolve()
            .then(() =>
                onDownloaded?.({
                    elf: deployment.plan?.symbols?.path || "",
                    sha256: deployment.plan?.symbols?.sha256 || "",
                    connection,
                    deployment
                })
            )
            .catch(() => {});
        return result;
    }
}

module.exports = { FlashService };
