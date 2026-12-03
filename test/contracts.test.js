"use strict";

function runContract(name, test) {
    try {
        test();
    } catch (error) {
        error.message = name + ": " + error.message;
        throw error;
    }
}

// auto-detect.test.js
runContract("auto-detect", () => {
    const assert = require("assert");
    const { probeFromText } = require("../src/hardware/probeDetection");
    const { targetFromText } = require("../src/hardware/targetDetection");

    assert.strictEqual(probeFromText("CMSIS-DAP v2 Interface"), "cmsis-dap.cfg");
    assert.strictEqual(probeFromText("CMSIS DAP compliant debugger"), "cmsis-dap.cfg");
    assert.strictEqual(probeFromText("USB\\VID_0D28&PID_0204 DAPLink CMSIS-DAP"), "cmsis-dap.cfg");
    assert.strictEqual(probeFromText("MCU-Link CMSIS-DAP V3.128"), "cmsis-dap.cfg");
    assert.strictEqual(probeFromText("Raspberry Pi Picoprobe"), "cmsis-dap.cfg");
    assert.strictEqual(probeFromText("SEGGER J-Link"), "jlink.cfg");
    assert.strictEqual(probeFromText("ST-LINK/V2"), "stlink.cfg");
    assert.strictEqual(probeFromText("Texas Instruments XDS110"), "xds110.cfg");
    assert.strictEqual(probeFromText("Nuvoton Nu-Link"), "nulink.cfg");
    assert.strictEqual(probeFromText("USB Composite Device"), "");

    assert.strictEqual(targetFromText("Project for STM32F407"), "stm32f4x.cfg");
    assert.strictEqual(targetFromText("Project for APM32F407"), "geehy/apm32f4x.cfg");
    assert.strictEqual(targetFromText("Firmware for NRF52840"), "nordic/nrf52.cfg");

    console.log("Auto-detect tests passed");
});

// skill-contract.test.js
runContract("skill-contract", () => {});

// stl-package-budget.test.js
runContract("stl-package-budget", () => {
    const assert = require("assert");
    const fs = require("fs");
    const path = require("path");
    const { deflateRawSync } = require("zlib");

    const root = path.resolve(__dirname, "..");
    const source = fs.readFileSync(path.join(root, "src/debug/stl.js"));
    // Both extension.js and debugAdapter.js contain the display module. Even without
    // compression their combined added code must fit the 0.5 MB release budget.
    assert(source.length * 2 < 500000, "Built-in STL code exceeds the package growth budget");
    const manifest = require("../package.json");
    assert(!manifest.files.some((entry) => /^(?:test|test-results|node_modules)(?:\/|$)/.test(entry)));
    function inspect(directory) {
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
            assert(
                !/arm-none-eabi|python|gdb|cpp-debug|xpack-arm/i.test(entry.name),
                "Do not bundle a debugger runtime"
            );
            if (entry.isDirectory()) inspect(path.join(directory, entry.name));
        }
    }
    inspect(path.join(root, "resources"));
    console.log(
        `STL package budget: ${source.length * 2} uncompressed bytes, ${deflateRawSync(source).length * 2} compressed code bytes; no extra runtime`
    );
});
