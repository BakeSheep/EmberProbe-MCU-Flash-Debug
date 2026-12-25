"use strict";
const { FLASH_LAYOUTS } = require("./native-flash-options");
const { invalid } = require("../services/deploymentPlan");

const BASE = 0x08000000;
// The pinned stm32f2x driver uses four 16 KiB sectors, one 64 KiB sector,
// then seven 128 KiB sectors for a 1 MiB F40x/41x.
const f407 = [0, 16, 32, 48, 64, 128, 256, 384, 512, 640, 768, 896, 1024].map((kib) => BASE + kib * 1024);

function checkLayout(plan, target) {
    const layout = FLASH_LAYOUTS.get(target);
    if (!layout || target !== plan.target) throw invalid("deployment.target");
    const boundary = (address) => {
        const n = address - BASE;
        if (n < 0 || n > layout.capacity) return false;
        if (target === "STM32F407VG") return f407.includes(address);
        if (["gd32f10x_dual", "gd32f303_dual"].includes(layout.algorithm)) return n % (n < 524288 ? 2048 : 4096) === 0;
        throw invalid("deployment.target");
    };
    if (plan.partitions[0]?.start !== BASE || plan.partitions[0]?.role !== "bootloader")
        throw invalid("deployment.reserve");
    for (const part of plan.partitions)
        if (!boundary(part.start) || !boundary(part.end)) throw invalid("deployment.sector", part.id);
}

// With FLASH_WRITE_GAP_SECTOR, OpenOCD leaves untouched whole sectors between runs.
function f407EraseRanges(plan) {
    checkLayout(plan, "STM32F407VG");
    const ranges = plan.images.flatMap((image) => image.ranges);
    return f407.slice(1).flatMap((end, i) => (ranges.some(([a, b]) => a < end && b > f407[i]) ? [[f407[i], end]] : []));
}

module.exports = { checkLayout, f407EraseRanges };
