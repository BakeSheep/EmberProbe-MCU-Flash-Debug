"use strict";

const KOFFI_FILES = [
    "koffi/package.json",
    "koffi/index.cjs",
    "koffi/LICENSE.txt",
    "koffi/src/koffi/index.cjs",
    "koffi/src/koffi/src/static.cjs"
];

const KOFFI_BINARIES = ["win32", "linux"].flatMap((platform) => {
    const name = `@koromix/koffi-${platform}-x64`;
    return [`${name}/package.json`, `${name}/index.js`, `${name}/${platform}_x64/koffi.node`];
});

module.exports = { KOFFI_FILES, KOFFI_BINARIES };
