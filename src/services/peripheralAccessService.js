"use strict";

const { SYSTEM_CLOCK } = require("../samplingClock");
const { connectionIdentity, normalizeAdapterSpeed } = require("../hardware/probeConnection");
const { sessionRequiresDynamicCanWrite } = require("./samplingSessionLauncher");

// ELF, CubeMX discovery and display/sampling frequency do not change SVD register addressing.
function peripheralConfigurationKey(config, workspace, selected) {
    return [
        workspace,
        {
            ...connectionIdentity({ ...config, probeSerial: "" }),
            // Status stays inspectable for invalid settings; connection preflight validates the serial.
            probeSerial: String(config.probeSerial || ""),
            backend: config.backend || "openocd",
            probeRsChip: String(config.probeRsChip || ""),
            probeRsTargetDescription: String(config.probeRsTargetDescription || ""),
            probeRsNativePath: String(config.probeRsNativePath || ""),
            xrdapSpec: String(config["xrdap.spec"] || "").trim(),
            nearDapPort: String(config["nearDap.port"] || "").trim(),
            nearDapMode: String(config["nearDap.mode"] || "sle")
                .trim()
                .toLowerCase(),
            nearDapPeer: String(config["nearDap.peer"] || "").trim(),
            nearDapPeerSave: config["nearDap.peerSave"] === true,
            nearDapWifiHost: String(config["nearDap.wifiHost"] || "").trim(),
            nearDapBaudrate: Number(config["nearDap.baudrate"] || 0),
            nearDapSleInterval: Number(config["nearDap.sleInterval"] || 0),
            nearDapMemoryAp: Number(config["nearDap.memoryAp"] ?? 0),
            cmsisDapQuirk: String(config.cmsisDapQuirk || "auto"),
            dapPowerDownOnExit: config.dapPowerDownOnExit === true,
            openocdFlashPreset: String(config.openocdFlashPreset || ""),
            svd: config.svd || "",
            samplingAdapterSpeedKhz: normalizeAdapterSpeed(config.samplingAdapterSpeedKhz),
            tclPort: config.tclPort
        },
        selected?.source === "user"
            ? {
                  probe: selected.probe,
                  probeSerial: selected.probeSerial,
                  deviceId: selected.deviceId,
                  profile: selected.profile
              }
            : null
    ];
}

function failure(code, message) {
    return Object.assign(new Error(message), { code, retryable: false });
}

// Writes that already finished are reported as done; a later state change is a note, not a failure.
function changedAfterWrite(error) {
    return { code: error.code || "DEBUG_STATE_CHANGED", message: String(error.message || error) };
}

// Owns a complete SVD transaction, including the final original-value check and readback.
// Connection creation/cleanup remains with the existing probe owner.
class PeripheralAccessService {
    constructor(options) {
        this.clock = { ...SYSTEM_CLOCK, ...options.clock };
        this.debugBridge = options.debugBridge;
        this.samplingSession = options.samplingSession || (() => null);
        this.configurationKey = options.configurationKey;
        this.supportsRunning = options.supportsRunning;
        this.supportsRunningWrite = options.supportsRunningWrite || options.supportsRunning;
        this.assertCurrent = options.assertCurrent;
        this.connectionIdentity = options.connectionIdentity;
        this.withProbe = options.withProbe;
        this.quiescePaused = options.quiescePaused || (async () => {});
        this.generation = 0;
        this.pending = 0;
    }

    status() {
        const debug = this.debugBridge.agentStatus();
        const standalone = debug.state === "none";
        const sampling = standalone ? this.samplingSession() : null;
        const key = JSON.stringify([
            this.configurationKey(),
            debug.state,
            debug.epoch,
            debug.session?.id,
            sampling?.targetEpoch
        ]);
        if (key !== this.key || sampling !== this.lastSamplingSession) {
            this.key = key;
            this.lastSamplingSession = sampling;
            this.generation++;
        }
        const paused = debug.state === "paused";
        const missingHelperCapability = sampling?.capabilities?.peripherals === false;
        const supported =
            paused || (sampling && !missingHelperCapability) || (debug.state === "running" && this.supportsRunning());
        const busy =
            this.debugBridge.replBusy ||
            this.debugBridge.transitionKind ||
            this.debugBridge.controlInFlight ||
            this.debugBridge.writing;
        const sessionWriteAllowed = standalone
            ? sampling?.capabilities?.write !== false &&
              (!sessionRequiresDynamicCanWrite(sampling) || sampling.canWrite === true)
            : paused
              ? !!debug.capabilities?.write
              : this.supportsRunningWrite();
        return {
            state: debug.state,
            epoch: debug.epoch,
            mode: standalone ? "standalone" : paused ? "debug-paused" : "debug-running",
            generation: this.generation,
            canRead: !!(supported && !busy && (!paused || debug.capabilities?.read)),
            canWrite: !!(supported && !busy && sessionWriteAllowed),
            ...(missingHelperCapability && !busy ? { nativeHelperRequired: true } : {}),
            reason: busy
                ? "DEBUG_CONTROL_BUSY"
                : standalone && !sampling
                  ? "PERIPHERAL_SAMPLING_REQUIRED"
                  : supported
                    ? ""
                    : "PERIPHERAL_ACCESS_UNSUPPORTED"
        };
    }

    withAccess(handler, write = false, expectedGeneration = this.status().generation) {
        if (this.pending >= 64)
            return Promise.reject(failure("PERIPHERAL_ACCESS_BUSY", "Too many pending peripheral operations"));
        const initial = this.status();
        if (initial.generation !== expectedGeneration)
            return Promise.reject(failure("DEBUG_STATE_CHANGED", "Peripheral request target changed"));
        this.pending++;
        const result = (this.queue || Promise.resolve()).then(async () => {
            const bridge = this.debugBridge;
            const guard = () => {
                const current = this.status();
                if (initial.generation !== current.generation)
                    throw failure("DEBUG_STATE_CHANGED", "Peripheral access target or state changed");
                if (!(write ? current.canWrite : current.canRead))
                    throw failure(
                        current.reason || "PERIPHERAL_ACCESS_UNSUPPORTED",
                        current.reason === "PERIPHERAL_SAMPLING_REQUIRED"
                            ? "Start sampling before accessing peripheral registers without a debug session"
                            : "Peripheral access is unavailable for the current target"
                    );
            };
            guard();
            if (bridge.peripheralBusy) throw failure("DEBUG_CONTROL_BUSY", "Peripheral access is already in progress");
            bridge.peripheralBusy = true;
            let completed;
            try {
                const deadline = this.clock.now() + 2000;
                while (bridge.polling && this.clock.now() < deadline)
                    await new Promise((resolve) => this.clock.schedule(resolve, 5));
                guard();
                if (bridge.polling) throw failure("DEBUG_CONTROL_BUSY", "A debug snapshot is still in progress");
                const invoke = async (physical, source) => {
                    const expectedTargetEpoch = physical?.targetEpoch;
                    const check = () => {
                        guard();
                        if (physical?.targetEpoch !== expectedTargetEpoch)
                            throw failure("DEBUG_STATE_CHANGED", "Peripheral access target changed");
                        this.assertCurrent(physical, write);
                    };
                    check();
                    const connection = write
                        ? {
                              ...this.connectionIdentity(physical),
                              ...(initial.mode === "standalone" ? { samplingGeneration: initial.generation } : {})
                          }
                        : null;
                    const access = { mode: initial.mode, generation: initial.generation, source };
                    const transport = {
                        access,
                        connection,
                        live: initial.mode !== "debug-paused",
                        guard: check,
                        read: async (address, count, width, endian) => {
                            check();
                            let bytes;
                            if (!transport.live) bytes = await bridge.readPausedMemory(address, count);
                            else {
                                if (![1, 2, 4].includes(width) || count % width !== 0)
                                    throw failure(
                                        "PERIPHERAL_ACCESS_UNSUPPORTED",
                                        "Running peripheral access requires aligned 8/16/32-bit registers"
                                    );
                                const reads = Array.from({ length: count / width }, (_, index) => ({
                                    address: address + index * width,
                                    size: width
                                }));
                                const result = await physical.peripheralTransaction({
                                    reads,
                                    endian,
                                    expectedTargetEpoch
                                });
                                bytes = Uint8Array.from(result.reads.flat());
                            }
                            check();
                            return bytes;
                        },
                        ...(initial.mode !== "debug-paused"
                            ? {
                                  readGroups: async (groups, endian) => {
                                      check();
                                      const reads = [];
                                      const spans = [];
                                      for (const group of groups) {
                                          if (![1, 2, 4].includes(group.width) || group.count % group.width !== 0)
                                              throw failure(
                                                  "PERIPHERAL_ACCESS_UNSUPPORTED",
                                                  "Running peripheral access requires aligned 8/16/32-bit registers"
                                              );
                                          const startIndex = reads.length;
                                          const itemCount = group.count / group.width;
                                          for (let index = 0; index < itemCount; index++) {
                                              reads.push({
                                                  address: group.address + index * group.width,
                                                  size: group.width
                                              });
                                          }
                                          spans.push({ startIndex, itemCount });
                                      }
                                      const allReads = [];
                                      for (let offset = 0; offset < reads.length; offset += 64) {
                                          check();
                                          const result = await physical.peripheralTransaction({
                                              reads: reads.slice(offset, offset + 64),
                                              endian,
                                              expectedTargetEpoch
                                          });
                                          allReads.push(...result.reads);
                                      }
                                      check();
                                      return spans.map(({ startIndex, itemCount }) =>
                                          Uint8Array.from(allReads.slice(startIndex, startIndex + itemCount).flat())
                                      );
                                  }
                              }
                            : {}),
                        write: async (address, bytes, expected, endian) => {
                            check();
                            let result;
                            let acknowledged = false;
                            try {
                                if (!transport.live) {
                                    const before = await bridge.readPausedMemory(address, bytes.length);
                                    check();
                                    if (Buffer.compare(Buffer.from(before), Buffer.from(expected)) !== 0)
                                        throw failure(
                                            "PERIPHERAL_VALUE_CHANGED",
                                            "Peripheral register changed before writing"
                                        );
                                    await bridge.writePausedMemory(address, bytes);
                                    acknowledged = true;
                                    check();
                                    result = {
                                        readBack: Array.from(await bridge.readPausedMemory(address, bytes.length))
                                    };
                                } else {
                                    const response = await physical.peripheralTransaction({
                                        writes: [
                                            {
                                                address,
                                                size: bytes.length,
                                                bytes: Array.from(bytes),
                                                expected: Array.from(expected)
                                            }
                                        ],
                                        endian,
                                        expectedTargetEpoch
                                    });
                                    acknowledged = true;
                                    result = response.writes[0];
                                }
                                // A live transaction already read back under its own guard; later changes are
                                // caught before the next item or reported beside the completed write.
                                if (!transport.live) check();
                                return result;
                            } catch (error) {
                                if (acknowledged)
                                    error.details = { ...error.details, writeAcknowledged: true, resultUnknown: false };
                                throw error;
                            }
                        }
                    };
                    const result = await handler(transport);
                    completed = result;
                    try {
                        check();
                    } catch (error) {
                        if (!(write && result?.results)) throw error;
                        return { ...result, access, stateChangedAfterWrite: changedAfterWrite(error) };
                    }
                    return { ...result, access };
                };
                if (initial.mode === "debug-paused") {
                    await this.quiescePaused();
                    guard();
                    return await invoke(bridge, "dap");
                }
                return await this.withProbe(({ session, source }) => invoke(session, source));
            } catch (error) {
                if (write && completed?.results)
                    error.details = {
                        ...error.details,
                        completed: completed.results,
                        writeAcknowledged: true,
                        resultUnknown: false
                    };
                throw error;
            } finally {
                bridge.peripheralBusy = false;
                if (bridge.snapshotPending || bridge.refreshAfterWrite) bridge.refreshSnapshot?.();
            }
        });
        this.queue = result.catch(() => {});
        return result.finally(() => {
            this.pending--;
        });
    }
}

module.exports = { PeripheralAccessService, peripheralConfigurationKey };
