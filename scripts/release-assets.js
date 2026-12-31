"use strict";

// Marketplace versions use IntelliJ module names. Release assets use the same targets as our VSIX files.
const CLION_VARIANTS = [
    { target: "win32-x64", os: "windows", arch: "x86_64" },
    { target: "linux-x64", os: "linux", arch: "x86_64" },
    { target: "darwin-arm64", os: "mac", arch: "arm64" }
].map(({ target, os, arch }) => ({
    target,
    os,
    arch,
    suffix: `${os}-${arch}`,
    asset: `dist/emberprobe-clion-${target}.zip`
}));

function openOcdSourceUrl(version) {
    return `https://github.com/BakeSheep/EmberProbe-MCU-Flash-Debug/releases/download/v${version}/emberprobe-openocd-source.tar.gz`;
}

module.exports = { CLION_VARIANTS, openOcdSourceUrl };
