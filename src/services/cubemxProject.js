"use strict";
const fs = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const { failure, inside } = require("./cubemxEnvironment");
const { parseProperties } = require("./javaProperties");
const hash = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
// Version control, editor and agent tool directories are never CubeMX inputs or outputs.
const IGNORED_NAMES = new Set([
    ".git",
    ".svn",
    ".hg",
    ".agents",
    ".claude",
    ".codex",
    ".cursor",
    ".gemini",
    ".vscode",
    ".idea",
    ".cache",
    "node_modules",
    "build",
    "dist",
    "Debug",
    "Release"
]);
const ignored = (name) => IGNORED_NAMES.has(name) || name.startsWith(".emberprobe-cubemx-");
// Writeback writes each file to a sibling temporary and renames it over the target.
const WRITE_TEMPORARY_PREFIX = ".emberprobe-cubemx-write-";
const WRITE_TEMPORARY = /^\.emberprobe-cubemx-write-[0-9a-f]{16}$/;
// A single write takes milliseconds; anything older is left over from a crashed writeback.
const STALE_WRITE_TEMPORARY_MS = 10 * 60 * 1000;
// Top-level entries CubeMX reads or regenerates. A link here could redirect generated writes or
// feed linked sources into Keep User Code, so it is rejected; links elsewhere are skipped.
const GENERATION_SCOPE =
    /^(?:Core|Drivers|Middlewares|cmake|Inc|Src|Startup|USB_DEVICE|USB_HOST|FATFS|LWIP|MBEDTLS|X-CUBE-[^/\\]*|[^/\\]+\.(?:ioc|ld|s)|\.mxproject|CMakeLists\.txt|CMakePresets\.json|Makefile)$/i;
const linkKey = (name) => (process.platform === "win32" ? name.toLowerCase() : name);

function parseIoc(content) {
    if (typeof content !== "string" || Buffer.byteLength(content) > 1024 * 1024 || content.includes("\0"))
        throw failure("CUBEMX_IOC_INVALID", ".ioc must be UTF-8 text under 1 MiB");
    const values = parseProperties(content);
    if (
        !/^STM32/i.test(values["Mcu.Name"] || "") ||
        !values["MxCube.Version"] ||
        !values["ProjectManager.TargetToolchain"]
    )
        throw failure("CUBEMX_IOC_INVALID", "Missing STM32 identity, CubeMX version or toolchain");
    if (values["ProjectManager.KeepUserCode"] !== "true")
        throw failure("CUBEMX_USER_CODE_DISABLED", "Enable Keep User Code before generating");
    for (const [key, value] of Object.entries(values)) {
        if (
            /User.*(?:Command|Script)|UAScript|(?:Pre|Post).*?(?:Command|Script)|Custom.*(?:Template|Firmware)|TemplatePath/i.test(
                key
            ) &&
            value &&
            !/^(false|none)$/i.test(value)
        )
            throw failure("CUBEMX_LAYOUT_UNSUPPORTED", "Custom generation hooks and templates are unsupported", {
                key
            });
        if (/(?:Path|Location|Folder|FileName)$/i.test(key) && /(?:\.\.|[A-Za-z]:|^[/\\])/.test(value))
            throw failure("CUBEMX_LAYOUT_UNSUPPORTED", "External project paths are unsupported", { key });
    }
    if (!["true", "false"].includes(values["ProjectManager.UnderRoot"]))
        throw failure("CUBEMX_LAYOUT_UNSUPPORTED", "UnderRoot must be true or false");
    return values;
}
function changes(before, after) {
    return [...new Set([...Object.keys(before), ...Object.keys(after)])]
        .sort()
        .filter((key) => before[key] !== after[key])
        .map((key) => ({ key, previous: before[key] ?? null, requested: after[key] ?? null }));
}
// Links outside the generation scope are skipped and reported through `options.links`, so callers
// can verify with assertOutsideLinks() that generated output never lands on or below one.
async function snapshot(root, options = {}) {
    const result = new Map();
    const walk = async (relative) => {
        for (const entry of await fs.readdir(path.join(root, relative), { withFileTypes: true })) {
            if (ignored(entry.name)) continue;
            const name = path.join(relative, entry.name);
            const absolute = path.join(root, name);
            if (entry.isSymbolicLink() || !inside(root, await fs.realpath(absolute))) {
                if (GENERATION_SCOPE.test(name.split(path.sep)[0]))
                    throw failure("CUBEMX_LAYOUT_UNSUPPORTED", "Linked project files are unsupported", {
                        file: name
                    });
                options.links?.push(name);
                continue;
            }
            if (entry.isDirectory()) await walk(name);
            else if (entry.isFile()) {
                const bytes = await fs.readFile(absolute);
                result.set(name, { bytes, hash: hash(bytes) });
            } else throw failure("CUBEMX_LAYOUT_UNSUPPORTED", "Unsupported project entry", { file: name });
        }
    };
    await walk("");
    return result;
}
function assertOutsideLinks(links, files) {
    if (!links.length) return;
    const keys = links.map(linkKey);
    for (const name of files.keys()) {
        const file = linkKey(name);
        if (keys.some((key) => file === key || file.startsWith(key + path.sep)))
            throw failure("CUBEMX_LAYOUT_UNSUPPORTED", "Generated output overlaps a linked project path", {
                file: name,
                condition: "linked_output_path"
            });
    }
}
function fileDiff(before, after) {
    return [...new Set([...before.keys(), ...after.keys()])]
        .sort()
        .filter((name) => before.get(name)?.hash !== after.get(name)?.hash)
        .map((file) => ({ file, action: !before.has(file) ? "added" : !after.has(file) ? "deleted" : "modified" }));
}
function normalizeGenerated(files, generated, iocName, options = {}) {
    const values = parseIoc(files.get(iocName).bytes.toString("utf8"));
    const projectName = path.basename(iocName, path.extname(iocName));
    const prefix = projectName + path.sep;
    const nested = [...generated].filter(([name]) => name.startsWith(prefix));
    const nestedOutput = options.platform === "linux" || values["ProjectManager.UnderRoot"] === "false";
    const expectedRoot = nestedOutput ? projectName : ".";
    const candidateDirectory = nested.length ? projectName : ".";
    if (!nested.length) {
        if (nestedOutput) {
            throw failure("CUBEMX_LAYOUT_UNSUPPORTED", "Expected nested CubeMX output directory was not produced", {
                expectedRoot,
                candidateDirectory,
                condition: "missing_nested_output"
            });
        }
        return generated;
    }
    // Never reinterpret an existing user directory as a fresh CubeMX output tree.
    if ([...files.keys()].some((name) => name === prefix.slice(0, -1) || name.startsWith(prefix)))
        throw failure("CUBEMX_LAYOUT_UNSUPPORTED", "Generated project directory conflicts with existing files", {
            expectedRoot,
            candidateDirectory,
            condition: "directory_conflict"
        });
    const nestedIoc = generated.get(prefix + iocName);
    if (
        !nestedOutput ||
        !nestedIoc ||
        parseIoc(nestedIoc.bytes.toString("utf8"))["ProjectManager.ProjectName"] !==
            values["ProjectManager.ProjectName"] ||
        !nested.some(([name]) => /(?:^|[/\\])main\.c$/i.test(name))
    ) {
        let condition = "cannot_identify_nested_output";
        if (!nestedOutput) condition = "unexpected_nested_output";
        else if (!nestedIoc) condition = "missing_nested_ioc";
        else if (
            parseIoc(nestedIoc.bytes.toString("utf8"))["ProjectManager.ProjectName"] !==
            values["ProjectManager.ProjectName"]
        )
            condition = "project_name_mismatch";
        else condition = "missing_nested_main";
        throw failure("CUBEMX_LAYOUT_UNSUPPORTED", "Cannot identify nested CubeMX output safely", {
            expectedRoot,
            candidateDirectory,
            condition
        });
    }
    const normalized = new Map(generated);
    for (const [name, value] of nested) {
        const target = name.slice(prefix.length);
        if (target !== iocName && generated.get(target)?.hash !== files.get(target)?.hash)
            throw failure("CUBEMX_LAYOUT_UNSUPPORTED", "CubeMX generated both root and nested outputs", {
                expectedRoot,
                candidateDirectory,
                condition: "dual_root_and_nested_output",
                file: target
            });
        normalized.delete(name);
        normalized.set(target, value);
    }
    return normalized;
}
async function materialize(root, files) {
    for (const [name, value] of files) {
        await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
        await fs.writeFile(path.join(root, name), value.bytes);
    }
}
async function stageGeneration(directory, files, iocName, options = {}) {
    const values = parseIoc(files.get(iocName).bytes.toString("utf8"));
    const projectName = path.basename(iocName, path.extname(iocName));
    // The Linux native CLI appends the project name to `project path`, including
    // UnderRoot=true projects. Seed that tree so user code is available to CubeMX.
    const nested = options.platform === "linux" || values["ProjectManager.UnderRoot"] === "false";
    if (nested && [...files.keys()].some((file) => file === projectName || file.startsWith(projectName + path.sep)))
        throw failure("CUBEMX_LAYOUT_UNSUPPORTED", "Generated project directory conflicts with existing files", {
            expectedRoot: projectName,
            candidateDirectory: projectName,
            condition: "directory_conflict"
        });
    await materialize(directory, files);
    const output = nested ? path.join(directory, projectName) : directory;
    if (nested) await materialize(output, files);
    const mains = values["ProjectManager.MainLocation"]
        ? [path.join(values["ProjectManager.MainLocation"], "main.c")]
        : [...files.keys()].filter((file) => /(?:^|[/\\])main\.c$/i.test(file));
    if (!mains.length) mains.push(path.join("Core", "Src", "main.c"));
    // Mark staged main files as old: an unchanged staged copy is not generation evidence.
    for (const file of mains) {
        const target = path.join(output, file);
        if (!inside(output, target))
            throw failure("CUBEMX_LAYOUT_UNSUPPORTED", "Invalid main output path", {
                expectedRoot: output,
                candidateDirectory: target,
                condition: "path_outside_root"
            });
        await fs.utimes(target, 1, 1).catch((error) => {
            if (error.code !== "ENOENT") throw error;
        });
    }
    return { output, mains };
}
function extractOutputDiagnostics(context = {}) {
    const log = typeof context.log === "string" ? context.log : "";
    const notReadyIps = [];
    for (const line of log.split(/\r?\n/)) {
        const match = line.match(/\bIP not ready for code generation:\s*(.+?)\s*$/i);
        if (match && !notReadyIps.includes(match[1])) notReadyIps.push(match[1]);
    }
    const relevantLines = log
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(
            (line) =>
                line &&
                !/\[WARN\]\s+(?:PackLoader|ConditionMgr|ModelIntegratedComponent):/i.test(line) &&
                !/\[INFO\]\s+(?:ThirdParty|IPUIPlugin):/i.test(line)
        );
    const diagnosticTail = relevantLines.slice(-25).join("\n").slice(-2048);
    const warningSummary =
        typeof context.warningSummary === "string" && context.warningSummary
            ? context.warningSummary
            : Array.isArray(context.warnings) && context.warnings.length
              ? context.warnings.slice(0, 10).join("\n")
              : "";
    return { notReadyIps, diagnosticTail, warningSummary };
}
async function assertFreshOutput(output, mains, generatedFiles = [], context = {}) {
    for (const file of mains) {
        const stat = await fs.lstat(path.join(output, file)).catch((error) => {
            if (error.code !== "ENOENT") throw error;
            return null;
        });
        // CubeMX preserves timestamps when regenerated bytes are identical. In that case,
        // require a per-file generation record for this exact staged path, not a generic OK.
        const reported = generatedFiles.some(
            (generated) =>
                path.isAbsolute(generated) && path.relative(path.join(output, file), path.normalize(generated)) === ""
        );
        if (!stat?.isFile() || (stat.mtimeMs <= 1000 && !reported)) {
            const { notReadyIps, diagnosticTail, warningSummary } = extractOutputDiagnostics(context);
            const reason = notReadyIps.length ? ` (IPs not ready: ${notReadyIps.join(", ")})` : "";
            throw failure("CUBEMX_OUTPUT_MISSING", `CubeMX did not regenerate the expected main.c${reason}`, {
                file,
                expectedRoot: output,
                candidateDirectory: output,
                stageCleaned: true,
                condition: "main_not_regenerated",
                ...(notReadyIps.length ? { notReadyIps } : {}),
                ...(warningSummary ? { warningSummary } : {}),
                ...(diagnosticTail ? { diagnosticTail } : {})
            });
        }
    }
}
function preserveTextFormatting(before, generated) {
    const result = new Map(generated);
    for (const [file, previous] of before) {
        const next = generated.get(file);
        if (!next || previous.hash === next.hash) continue;
        if (!/\.(?:c|h|cc|cpp|cxx|hh|hpp|hxx|s|ld|txt|cmake|json)$/i.test(file) && file !== ".mxproject") continue;
        const oldText = previous.bytes.toString("utf8"),
            newText = next.bytes.toString("utf8");
        if ([oldText, newText].some((text) => /\0|\uFFFD/.test(text))) continue;
        const lf = (text) => text.replace(/\r\n/g, "\n");
        if (lf(oldText) === lf(newText)) {
            result.set(file, previous);
            continue;
        }
        if (file === ".mxproject") {
            const oldMetadata = canonicalMetadata(oldText);
            if (oldMetadata !== null && oldMetadata === canonicalMetadata(newText)) result.set(file, previous);
            continue;
        }
        // Preserve a consistent existing newline convention without ignoring meaningful whitespace changes.
        const crlf = oldText.includes("\r\n") && !/(?<!\r)\n/.test(oldText);
        const pureLf = !oldText.includes("\r");
        if (crlf || pureLf) {
            const bytes = Buffer.from(crlf ? lf(newText).replace(/\n/g, "\r\n") : lf(newText));
            result.set(file, { bytes, hash: hash(bytes) });
        }
    }
    return result;
}
function canonicalMetadata(text) {
    let section = "";
    const records = new Map();
    const sections = new Set();
    for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
        if (!line) continue;
        if (/^\[[^\]]+\]$/.test(line)) {
            if (sections.has(line)) return null;
            section = line;
            sections.add(line);
            continue;
        }
        const index = line.indexOf("=");
        if (index <= 0) return null;
        const key = line.slice(0, index);
        const id = JSON.stringify([section, key]);
        if (records.has(id)) return null;
        let value = line.slice(index + 1);
        if (
            /^(?:HeaderFiles#\d+|SourceFiles#\d+|HeaderPath(?:#\d+)?|SourcePath(?:#\d+)?|SourceFiles|HeaderFiles|LibFiles)$/.test(
                key
            )
        )
            value = value.replace(/\\/g, "/");
        // This is a generated file inventory, not a linker/search-order list.
        if (section === "[PreviousLibFiles]" && key === "LibFiles") value = value.split(";").sort().join(";");
        records.set(id, value);
    }
    return JSON.stringify({
        sections: [...sections].sort(),
        records: [...records].sort(([a], [b]) => a.localeCompare(b))
    });
}
async function currentHash(file) {
    return fs
        .readFile(file)
        .then(hash)
        .catch((error) => {
            if (error.code === "ENOENT") return undefined;
            throw error;
        });
}
function assertUserCodePreserved(before, after) {
    for (const [name, original] of before) {
        if (!/\.(?:c|h|cc|cpp|cxx|hh|hpp|hxx)$/i.test(name)) continue;
        const text = original.bytes.toString("utf8");
        const output = after.get(name)?.bytes.toString("utf8") || "";
        for (const match of text.matchAll(/\/\* USER CODE BEGIN ([^*\r\n]+)\*\/([\s\S]*?)\/\* USER CODE END \1\*\//g)) {
            if (match[2].trim() && !output.replace(/\r\n/g, "\n").includes(match[0].replace(/\r\n/g, "\n")))
                throw failure("CUBEMX_USER_CODE_CHANGED", "Generation would remove or change user code", {
                    file: name,
                    block: match[1].trim()
                });
        }
    }
}
async function applyFiles(root, before, after, backup, options = {}) {
    const diff = fileDiff(before, after);
    const current = await snapshot(root);
    if (fileDiff(before, current).length)
        throw failure("CUBEMX_PROJECT_CHANGED", "Project changed during generation; prepare again", {
            // Nothing has been written yet, so callers must not treat this as a rollback.
            condition: "pre_write_change"
        });
    // Recovery material: the original bytes of every file this writeback modifies or deletes.
    await fs.mkdir(backup, { recursive: true });
    await materialize(
        backup,
        new Map(diff.filter((item) => before.has(item.file)).map((item) => [item.file, before.get(item.file)]))
    );
    const applied = [];
    try {
        for (const item of diff) {
            const file = path.join(root, item.file);
            if ((await currentHash(file)) !== before.get(item.file)?.hash)
                throw failure("CUBEMX_PROJECT_CHANGED", "File changed during writeback", item);
            await fs.mkdir(path.dirname(file), { recursive: true });
            if (!inside(root, await fs.realpath(path.dirname(file))))
                throw failure("CUBEMX_PROJECT_CHANGED", "Output directory changed during generation");
            if (after.has(item.file)) {
                const temporary = path.join(
                    path.dirname(file),
                    WRITE_TEMPORARY_PREFIX + crypto.randomBytes(8).toString("hex")
                );
                try {
                    await (options.writeFile || fs.writeFile)(temporary, after.get(item.file).bytes, { flag: "wx" });
                    if ((await currentHash(file)) !== before.get(item.file)?.hash)
                        throw failure("CUBEMX_PROJECT_CHANGED", "File changed during writeback", item);
                    await fs.rename(temporary, file);
                } finally {
                    if (inside(root, await fs.realpath(path.dirname(file)))) await fs.unlink(temporary).catch(() => {});
                }
            } else await fs.unlink(file);
            applied.push(item);
        }
    } catch (error) {
        const conflicts = [];
        for (const item of applied.reverse()) {
            const file = path.join(root, item.file);
            try {
                if (
                    !inside(root, await fs.realpath(path.dirname(file))) ||
                    (await fs.lstat(file).catch(() => null))?.isSymbolicLink()
                ) {
                    conflicts.push(item.file);
                    continue;
                }
                if ((await currentHash(file)) !== after.get(item.file)?.hash) {
                    conflicts.push(item.file);
                    continue;
                }
                if (before.has(item.file)) await fs.writeFile(file, before.get(item.file).bytes);
                else await fs.unlink(file);
            } catch {
                conflicts.push(item.file);
            }
        }
        throw failure("CUBEMX_WRITE_FAILED", error.message, { backup, conflicts });
    }
    return diff;
}
// Remove writeback temporaries a crashed extension host left in the project. Callers hold the
// project's job slot; the age limit also spares a write in progress from another window.
async function sweepWriteTemporaries(root, options = {}) {
    const cutoff = (options.now ?? Date.now()) - (options.minAgeMs ?? STALE_WRITE_TEMPORARY_MS);
    const removed = [];
    const walk = async (relative) => {
        const entries = await fs.readdir(path.join(root, relative), { withFileTypes: true }).catch(() => []);
        for (const entry of entries) {
            const name = path.join(relative, entry.name);
            const absolute = path.join(root, name);
            if (entry.isSymbolicLink()) continue;
            if (entry.isDirectory()) {
                if (ignored(entry.name)) continue;
                const real = await fs.realpath(absolute).catch(() => null);
                if (real && inside(root, real)) await walk(name);
                continue;
            }
            if (!entry.isFile() || !WRITE_TEMPORARY.test(entry.name)) continue;
            try {
                const stat = await fs.lstat(absolute);
                if (!stat.isFile() || stat.mtimeMs > cutoff) continue;
                await fs.unlink(absolute);
                removed.push(name);
            } catch {
                // Best effort: a temporary that cannot be removed is still ignored by snapshot().
            }
        }
    };
    await walk("");
    return removed.sort();
}
module.exports = {
    hash,
    parseIoc,
    changes,
    snapshot,
    assertOutsideLinks,
    fileDiff,
    normalizeGenerated,
    stageGeneration,
    assertFreshOutput,
    preserveTextFormatting,
    materialize,
    applyFiles,
    sweepWriteTemporaries,
    assertUserCodePreserved
};
