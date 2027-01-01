"use strict";

const en = Object.freeze({
    "flash.buildBeforeFlash": "Build before flash",
    "flash.buildBeforeFlashTitle": "Build the selected firmware before flashing",
    "flash.building": "Building firmware…",
    "flash.saveFailed": "Some files could not be saved. Save your changes and try flashing again.",
    "flash.selectionChanged": "Firmware or target settings changed. Check your selection and try flashing again.",
    "flash.buildBusy": "A build is already running; please wait for it to finish",
    "flash.buildUntrusted": "Trust this workspace before running a build",
    "flash.buildDirNotFound":
        "No CMakeCache.txt found. Configure the CMake project first or select an ELF inside the build directory",
    "flash.buildFailed": "{tool} build failed (exit code {code})",
    "flash.buildCancelled": "Build cancelled or incomplete. Flashing was skipped.",
    "flash.makeConfig":
        "Check emberprobe.flash.make. Use a workspace directory, a relative ELF path and a single target name.",
    "flash.makeFileMissing": "No Makefile found in the configured directory. Check emberprobe.flash.make.cwd.",
    "flash.makeMissing": "GNU Make was not found. Add make to PATH and restart VS Code.",
    "flash.makeElf":
        "Select the ELF specified by emberprobe.flash.make.elf and check that Make produces a valid ELF32 file there.",
    "flash.buildCommandMissing": "cmake was not found; install CMake or the CMake Tools extension"
});

const zh = Object.freeze({
    "flash.buildBeforeFlash": "烧录前编译",
    "flash.buildBeforeFlashTitle": "烧录前编译所选固件",
    "flash.building": "正在编译固件…",
    "flash.saveFailed": "部分文件未能保存。请保存修改后重新烧录。",
    "flash.selectionChanged": "固件或目标配置已更改。请确认当前选择后重新烧录。",
    "flash.buildBusy": "编译正在进行中，请等待当前任务完成",
    "flash.buildUntrusted": "受限模式下无法运行编译，请先信任当前工作区",
    "flash.buildDirNotFound": "未找到 CMakeCache.txt。请先配置 CMake 工程，或确认所选 ELF 位于构建目录内",
    "flash.buildFailed": "{tool} 编译失败（退出码 {code}）",
    "flash.buildCancelled": "编译未完成或已取消，已取消烧录",
    "flash.makeConfig":
        "请检查 emberprobe.flash.make 配置。目录应位于工作区内，ELF 使用相对路径，构建目标只能填写一个名称。",
    "flash.makeFileMissing": "指定目录中没有可用的 Makefile，请检查 emberprobe.flash.make.cwd。",
    "flash.makeMissing": "未找到 GNU Make，请将 make 加入 PATH 后重启 VS Code。",
    "flash.makeElf": "请选择 emberprobe.flash.make.elf 指定的文件，并确认 Make 在该路径生成有效的 ELF32 固件。",
    "flash.buildCommandMissing": "未找到 cmake 命令，请安装 CMake 或 CMake Tools 扩展"
});

module.exports = { en, zh };
