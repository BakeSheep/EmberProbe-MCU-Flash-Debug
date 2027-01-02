"use strict";

const { waitForJlinkReady } = require("../../services/jlinkProbeReady");

function createOpenOcdDriverFacet(host, currentConfig) {
    return {
        isSupported() {
            return (host._probeDriverService?.platform || process.platform) === "win32";
        },
        service() {
            return host._probeDriverService;
        },
        reconcileInventory(inventory) {
            return host._probeDriverService?.reconcileInventory?.(inventory) ?? inventory;
        },
        async verifyReady(connection) {
            const configured = currentConfig().get("openocdPath", "openocd");
            const executable = await host._resolveOpenOcdPath(configured);
            if (!executable) {
                throw Object.assign(new Error("OpenOCD is required to verify that J-Link is ready"), {
                    i18nKey: "notice.openocdRequired"
                });
            }
            await waitForJlinkReady(executable, connection.probeSerial);
        }
    };
}

module.exports = { createOpenOcdDriverFacet };
