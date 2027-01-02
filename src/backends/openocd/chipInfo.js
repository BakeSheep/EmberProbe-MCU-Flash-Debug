"use strict";

const { CACHE_KEYS } = require("../../cacheKeys");
const { resolvedConnectionIdentity, assertWriteIdentity } = require("../../hardware/probeConnection");
const { allZeroIdentityFields } = require("../../chip/targetIdentity");

function chipConnectionIdentity(options, session = null) {
    const identity = resolvedConnectionIdentity(options);
    if (!session) return identity;
    if (identity.selectionIdentity?.kind === "serial" && session.identity?.uid) {
        // A reopened serial port is safe for explicit chip controls only when the same MCU UID was observed.
        const { sessionId: _sessionId, ...selectionIdentity } = identity.selectionIdentity;
        identity.selectionIdentity = selectionIdentity;
    }
    return { ...identity, memoryAp: session.memoryAp, targetIdentity: session.identity };
}

function createOpenOcdChipInfoFacet(host, currentConfig, vscode) {
    const reject = (key, code) => {
        throw Object.assign(new Error(host._t(key)), { i18nKey: key, code });
    };

    const runWithOverlay = (preparedOptions, handlers) => {
        const router = host._backendRouter;
        const primary = router?.getBackend?.("openocd") || { id: "openocd" };
        if (typeof router?.runWithPreparedTargetOverlay === "function") {
            return router.runWithPreparedTargetOverlay("chipInfo", primary, preparedOptions, handlers);
        }
        return handlers.fallback();
    };

    return {
        validatesIdentityInternally: true,

        async validateReadPrerequisites() {
            const target = host._context.workspaceState.get(CACHE_KEYS.mcuCore);
            if (!target) reject("chip.needConfig", "CONFIG_INCOMPLETE");
            const probe =
                host._context.workspaceState.get(CACHE_KEYS.debugger) ||
                (await host._probeConnectionService?.resolveProbe?.());
            if (!probe) reject("chip.needConfig", "CONFIG_INCOMPLETE");
            return { target, probe };
        },

        validateControlPrerequisites(expectedIdentity) {
            const probe = host._context.workspaceState.get(CACHE_KEYS.debugger) || expectedIdentity?.probe;
            const target = host._context.workspaceState.get(CACHE_KEYS.mcuCore);
            if (!probe || !target) return { key: "chip.needConfig", code: "CONFIG_INCOMPLETE" };
            if (probe !== expectedIdentity?.probe || target !== expectedIdentity?.target)
                return { key: "chip.readAgain", code: "CHIP_INFO_STALE" };
            return null;
        },

        /** @param {{ interactive?: boolean, prereq?: any, onStage?: Function }} [ctx] */
        async prepareOptions(ctx = {}) {
            const { interactive, prereq, onStage } = ctx;
            const target = prereq?.target || host._context.workspaceState.get(CACHE_KEYS.mcuCore);
            const probe =
                prereq?.probe ||
                host._context.workspaceState.get(CACHE_KEYS.debugger) ||
                (await host._probeConnectionService?.resolveProbe?.());
            if (!target || !probe) reject("chip.needConfig", "CONFIG_INCOMPLETE");
            const cfg = currentConfig();
            const executable = await host._resolveOpenOcdPath(cfg.get("openocdPath", "openocd"));
            if (!executable) reject("chip.notReady", "OPENOCD_NOT_READY");
            onStage?.("config");
            const { cwd } = host._commandContext();
            const preflightStartedAt = Date.now();
            const connection = host._probeConnectionService?.prepare
                ? await host._probeConnectionService.prepare({ executable, probe, target }, interactive)
                : {};
            onStage?.("preflight", Date.now() - preflightStartedAt);
            return {
                prepareFromWorkspace: true,
                executable,
                probe,
                target,
                cwd,
                transport: cfg.get("transport", "auto"),
                ...connection,
                _preparedConnection: connection
            };
        },

        /** @param {{ interactive?: boolean, expectedIdentity?: any }} [ctx] */
        async prepareControlOptions(ctx = {}) {
            const { interactive, expectedIdentity } = ctx;
            const probe = host._context.workspaceState.get(CACHE_KEYS.debugger) || expectedIdentity?.probe;
            const target = host._context.workspaceState.get(CACHE_KEYS.mcuCore);
            const cfg = currentConfig();
            const executable = await host._resolveOpenOcdPath(cfg.get("openocdPath", "openocd"));
            if (!executable) reject("chip.notReady", "OPENOCD_NOT_READY");
            const { cwd } = host._commandContext();
            const connection = await host._probeConnectionService?.prepare?.(
                { executable, probe, target },
                interactive
            );
            return {
                prepareFromWorkspace: true,
                executable,
                probe,
                target,
                cwd,
                transport: cfg.get("transport", "auto"),
                ...connection
            };
        },

        async read(options, onEvent, ctx = {}) {
            if (options?.prepareFromWorkspace !== true) {
                return host._chipInfoService.chipInfo.readChipInfo(vscode, options, onEvent);
            }
            const { _preparedConnection, prepareFromWorkspace: _flag, ...runOptions } = options;
            const openOcdStartedAt = Date.now();
            let actualConnection = _preparedConnection || runOptions;
            let identity = chipConnectionIdentity(runOptions);
            ctx.assertCurrent?.();
            const info = await runWithOverlay(runOptions, {
                task: async (session) => {
                    actualConnection = session.options;
                    identity = chipConnectionIdentity(actualConnection, session);
                    return session.readChipInfo();
                },
                fallback: () =>
                    host._chipInfoService.chipInfo.readChipInfo(vscode, runOptions, (event) => {
                        if (event?.stage === "raw") {
                            ctx.onStage?.("read", Date.now() - openOcdStartedAt);
                        }
                        onEvent?.(event);
                    }),
                assertLease: () => ctx.assertCurrent?.()
            });
            ctx.assertCurrent?.();
            ctx.onStage?.("read", Date.now() - openOcdStartedAt);
            const saveStartedAt = Date.now();
            const zeroFields = allZeroIdentityFields(info);
            if (zeroFields.length) {
                info.warnings = [
                    ...(Array.isArray(info.warnings) ? info.warnings : []),
                    {
                        code: "TARGET_IDENTITY_ALL_ZERO",
                        fields: zeroFields,
                        message:
                            "Observed all-zero chip identity fields; target may be in low-power/WFI, DBGMCU disabled, unpowered, or SWD disconnected"
                    }
                ];
            }
            if (!ctx.lease?.released && (info.cpuid || info.core || info.idcode || info.uid) && !zeroFields.length) {
                await host._probeConnectionService?.recordSuccess?.(actualConnection);
            }
            ctx.onStage?.("save", Date.now() - saveStartedAt);
            ctx.onIdentity?.(identity);
            return info;
        },

        control(options, action) {
            return host._chipInfoService.chipInfo.controlTarget(options, action);
        },

        /** @param {any} options @param {string} action @param {{ onTransition?: Function, assertCurrent?: Function, assertControlIdentity?: Function }} [ctx] */
        async controlAndRead(options, action, ctx = {}) {
            const { onTransition, assertCurrent, assertControlIdentity } = ctx;
            const { prepareFromWorkspace: _flag, ...runOptions } = options;
            const apply = async (session = null) => {
                assertCurrent?.();
                const physical = session?.options || runOptions;
                const identity = chipConnectionIdentity(physical, session);
                assertWriteIdentity(physical);
                assertControlIdentity?.(identity);
                const result = session
                    ? await session.controlTarget(action)
                    : await host._chipInfoService.chipInfo.controlTarget(runOptions, action);
                onTransition?.(result);
                assertCurrent?.("chipInfo");
                return session
                    ? session.readChipInfo()
                    : host._chipInfoService.chipInfo.readChipInfo(vscode, runOptions);
            };
            return runWithOverlay(runOptions, {
                task: apply,
                fallback: () => apply(),
                requireWrite: true,
                assertLease: () => assertCurrent?.()
            });
        }
    };
}

module.exports = { createOpenOcdChipInfoFacet, chipConnectionIdentity };
