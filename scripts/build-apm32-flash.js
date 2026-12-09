"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");
const source = path.join(root, "native", "probe-rs", "apm32-flash.c");
const output = path.join(root, "resources", "probe-rs-targets", "APM32-flash.json");
const prefix = process.env.ARM_TOOLCHAIN_PREFIX || "arm-none-eabi-";
const entries = {
    Init: "pc_init",
    UnInit: "pc_uninit",
    EraseSector: "pc_erase_sector",
    ProgramPage: "pc_program_page"
};
/** @typedef {{ name: string, kib: number, sizeAddress?: string, protectionMask?: number, eraseSize?: number }} Layout */

/** @type {Layout[]} */
const layouts = [
    { name: "apm32_f0_1k", kib: 64, sizeAddress: "0x1ffff7cc", protectionMask: 7, eraseSize: 1024 },
    { name: "apm32_f0_2k", kib: 256, sizeAddress: "0x1ffff7cc", protectionMask: 7, eraseSize: 2048 },
    { name: "apm32_f1_1k", kib: 128, sizeAddress: "0x1ffff7e0", protectionMask: 3, eraseSize: 1024 },
    { name: "apm32_f1_2k", kib: 512, sizeAddress: "0x1ffff7e0", protectionMask: 3, eraseSize: 2048 },
    { name: "apm32_f4_sector", kib: 1024 }
];

/** @param {Layout} layout */
function flags({ kib, sizeAddress, protectionMask, eraseSize }) {
    return [
        `-DMAX_KIB=${kib}`,
        ...(eraseSize
            ? [`-DSIZE_REGISTER=${sizeAddress}u`, `-DPROTECTION_MASK=${protectionMask}u`, `-DERASE_SIZE=${eraseSize}u`]
            : ["-DSECTOR_CONTROLLER"])
    ];
}

function armTool(name, args) {
    return execFileSync(prefix + name, args, { encoding: "utf8", windowsHide: true });
}

/** @param {string} directory @param {Layout} layout */
function compile(directory, layout) {
    const { name, kib, eraseSize } = layout;
    const elf = path.join(directory, `${name}.elf`);
    const bin = path.join(directory, `${name}.bin`);
    armTool("gcc", [
        "-mcpu=cortex-m0",
        "-mthumb",
        "-std=c11",
        "-Os",
        "-Wall",
        "-Wextra",
        "-Werror",
        "-ffreestanding",
        "-fno-unwind-tables",
        "-fno-asynchronous-unwind-tables",
        "-nostdlib",
        "-Wl,--build-id=none,--fatal-warnings,--entry=Init,-Ttext=0",
        ...flags(layout),
        source,
        "-o",
        elf
    ]);
    const sections = armTool("objdump", ["-h", elf]).split(/\r?\n/);
    assert(
        sections.some((line) => /^\s*\d+\s+\.text\s+\S+\s+0+\s/.test(line)),
        "Loader text must start at zero"
    );
    for (const [index, line] of sections.entries()) {
        const section = /^\s*\d+\s+(\S+)\s+([\da-f]+)/i.exec(line);
        if (section && parseInt(section[2], 16) && sections[index + 1]?.includes("ALLOC")) {
            assert.equal(section[1], ".text", "The loader must fit in one position-independent section");
        }
    }
    armTool("objcopy", ["-O", "binary", "-j", ".text", elf, bin]);
    const binary = fs.readFileSync(bin);
    const symbols = armTool("nm", ["--defined-only", "-P", elf]);
    const offsets = Object.fromEntries(
        Object.entries(entries).map(([symbol, field]) => {
            const address = /^([A-Za-z]+) T ([0-9a-f]+) /gm;
            const match = [...symbols.matchAll(address)].find((entry) => entry[1] === symbol);
            assert(match, `Missing loader function ${symbol}`);
            const offset = parseInt(match[2], 16);
            assert(offset % 2 === 0 && offset < binary.length, `Invalid loader function ${symbol}`);
            return [field, offset | 1];
        })
    );
    assert(binary.length % 4 === 0 && binary.length < 2048, "Invalid loader code size");
    return {
        name,
        description: "EmberProbe APM32 main Flash",
        default: true,
        instructions: binary.toString("base64"),
        ...offsets,
        data_section_offset: 0,
        stack_size: 256,
        flash_properties: {
            address_range: { start: 0x08000000, end: 0x08000000 + kib * 1024 },
            page_size: 256,
            erased_byte_value: 255,
            program_page_timeout: 1000,
            erase_sector_timeout: 3000,
            sectors: eraseSize
                ? [{ address: 0, size: eraseSize }]
                : [
                      { address: 0, size: 0x4000 },
                      { address: 0x10000, size: 0x10000 },
                      { address: 0x20000, size: 0x20000 }
                  ]
        }
    };
}

function test(directory) {
    const compiler = process.env.CC || "cc";
    for (const layout of layouts) {
        const executable = path.join(directory, `${layout.name}-test${process.platform === "win32" ? ".exe" : ""}`);
        execFileSync(
            compiler,
            [
                "-std=c11",
                "-Wall",
                "-Wextra",
                "-Werror",
                ...flags(layout),
                source.replace(/\.c$/, ".test.c"),
                "-o",
                executable
            ],
            { stdio: "inherit", windowsHide: true }
        );
        execFileSync(executable, { stdio: "inherit", windowsHide: true });
    }
}

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-apm32-loader-"));
try {
    if (process.argv.includes("--test")) {
        test(directory);
    } else {
        const algorithms = layouts.map((layout) => compile(directory, layout));
        const json = JSON.stringify(algorithms, null, 2) + "\n";
        if (process.argv.includes("--check")) assert.equal(json, fs.readFileSync(output, "utf8"));
        else fs.writeFileSync(output, json);
    }
} finally {
    fs.rmSync(directory, { recursive: true, force: true });
}
