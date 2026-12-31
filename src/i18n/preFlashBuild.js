"use strict";

const en = Object.freeze({
    "agent.buildPrompt": "Save modified workspace files and run the configured CMake build? Project scripts will run.",
    "agent.buildApprove": "Save and build",
    "flash.buildBeforeFlash": "Build before flash",
    "flash.buildBeforeFlashTitle": "Run a CMake build before flashing",
    "flash.building": "Building with CMake…",
    "flash.saveFailed": "Some files could not be saved. Save your changes and try flashing again.",
    "flash.selectionChanged": "Firmware or target settings changed. Check your selection and try flashing again.",
    "flash.buildBusy": "A build is already running; please wait for it to finish",
    "flash.buildUntrusted": "Trust this workspace before running a build",
    "flash.buildDirNotFound":
        "No CMakeCache.txt found. Configure the CMake project first or select an ELF inside the build directory",
    "flash.buildFailed": "CMake build failed (exit code {code})",
    "flash.buildCancelled": "CMake build did not finish or was cancelled; flashing was skipped",
    "flash.buildCommandMissing": "cmake was not found; install CMake or the CMake Tools extension"
});

const zh = Object.freeze({
    "agent.buildPrompt": "保存工作区内已修改的文件并运行当前 CMake 构建？这会执行工程脚本。",
    "agent.buildApprove": "保存并编译",
    "flash.buildBeforeFlash": "烧录前编译",
    "flash.buildBeforeFlashTitle": "烧录前先使用 CMake 编译工程",
    "flash.building": "正在使用 CMake 编译…",
    "flash.saveFailed": "部分文件未能保存。请保存修改后重新烧录。",
    "flash.selectionChanged": "固件或目标配置已更改。请确认当前选择后重新烧录。",
    "flash.buildBusy": "编译正在进行中，请等待当前任务完成",
    "flash.buildUntrusted": "受限模式下无法运行编译，请先信任当前工作区",
    "flash.buildDirNotFound": "未找到 CMakeCache.txt。请先配置 CMake 工程，或确认所选 ELF 位于构建目录内",
    "flash.buildFailed": "CMake 编译失败（退出码 {code}）",
    "flash.buildCancelled": "CMake 编译未完成或已取消，已取消烧录",
    "flash.buildCommandMissing": "未找到 cmake 命令，请安装 CMake 或 CMake Tools 扩展"
});

module.exports = { en, zh };
