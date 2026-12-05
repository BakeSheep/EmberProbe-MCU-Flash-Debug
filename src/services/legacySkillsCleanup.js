"use strict";
const fs = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const signatures = require("./legacySkillSignatures.json");

const CLEANUP_COMMAND = "mcu-vscode.removeLegacySkills";
const NOTICE_AREA = "global";
const FAILURE_NOTICE = "legacySkillsRemovalFailed";
const SHARED = "_emberprobe";
const POINTER = "agent-bridge.json";
const MAX_ARTIFACT_BYTES = 256 * 1024;
const MAX_SKILL_ENTRIES = 512;

// Released Skill files and the mcu-tools development build are identified by Git blob hashes.
// The installer marker also identifies installed copies whose files were edited or removed later.
const filesBySkill = new Map();
for (const file of Object.keys(signatures)) {
    const [name, ...parts] = file.split("/");
    if (!filesBySkill.has(name)) filesBySkill.set(name, []);
    filesBySkill.get(name).push(parts);
}

async function checkedChild(parent, name, directory) {
    const file = path.join(parent, name);
    const stat = await fs.lstat(file).catch(() => null);
    if (!stat || stat.isSymbolicLink() || !(directory ? stat.isDirectory() : stat.isFile())) return null;
    const real = await fs.realpath(file).catch(() => null);
    if (!real || path.relative(parent, path.dirname(real)) !== "") return null;
    return { path: real, stat, directory };
}

async function checkedPath(root, parts, directory = false) {
    let parent = root;
    for (const [index, name] of parts.entries()) {
        const child = await checkedChild(parent, name, directory || index < parts.length - 1);
        if (!child) return null;
        if (index === parts.length - 1) return child;
        parent = child.path;
    }
    return null;
}

function sameFile(current, expected) {
    return (
        current &&
        current.path === expected.path &&
        current.stat.dev === expected.stat.dev &&
        current.stat.ino === expected.stat.ino &&
        current.stat.birthtimeMs === expected.stat.birthtimeMs &&
        current.stat.mtimeMs === expected.stat.mtimeMs &&
        (expected.directory || current.stat.size === expected.stat.size)
    );
}

async function readArtifact(file) {
    if (!file || file.stat.size > MAX_ARTIFACT_BYTES) return null;
    const handle = await fs.open(file.path, "r").catch(() => null);
    if (!handle) return null;
    try {
        const stat = await handle.stat();
        if (!stat.isFile() || !sameFile({ ...file, stat }, file)) return null;
        const buffer = Buffer.alloc(stat.size);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        return bytesRead === buffer.length ? buffer : null;
    } catch {
        return null;
    } finally {
        await handle.close();
    }
}

async function readJson(file) {
    try {
        return JSON.parse((await readArtifact(file))?.toString("utf8") || "null");
    } catch {
        return null;
    }
}

function blobHash(buffer) {
    return crypto.createHash("sha1").update(`blob ${buffer.length}\0`).update(buffer).digest("hex");
}

async function matchesShippedFile(file, hashes) {
    const buffer = await readArtifact(file);
    if (!buffer) return false;
    if (hashes.includes(blobHash(buffer))) return true;
    const text = buffer.toString("utf8");
    return text.includes("\r\n") && hashes.includes(blobHash(Buffer.from(text.replace(/\r\n/g, "\n"))));
}

async function ownedSkill(candidate, name, files) {
    const marker = await readJson(await checkedChild(candidate.path, ".emberprobe-skill.json", false));
    if (
        marker?.name === name &&
        typeof marker.version === "string" &&
        /^\d+\.\d+\.\d+(?:[-+].+)?$/.test(marker.version)
    )
        return true;
    for (const parts of files) {
        const file = await checkedPath(candidate.path, parts);
        if (await matchesShippedFile(file, signatures[[name, ...parts].join("/")])) return true;
    }
    return false;
}

async function canRemoveTree(root) {
    const stack = [root];
    let seen = 0;
    while (stack.length) {
        const folder = stack.pop();
        const entries = await fs.readdir(folder, { withFileTypes: true }).catch(() => null);
        if (!entries || (seen += entries.length) > MAX_SKILL_ENTRIES) return false;
        for (const entry of entries) {
            if (entry.isDirectory()) {
                const child = await checkedChild(folder, entry.name, true);
                if (!child) return false;
                stack.push(child.path);
            } else if (!entry.isFile()) return false;
        }
    }
    return true;
}

async function ownedPointer(candidate) {
    const value = await readJson(candidate);
    if (value?.protocol === 1 && typeof value.descriptorPath === "string") {
        const filename = path.win32.basename(value.descriptorPath);
        return (
            (path.win32.isAbsolute(value.descriptorPath) || path.posix.isAbsolute(value.descriptorPath)) &&
            /^agent-bridge-[a-f0-9]{16}\.json$/i.test(filename)
        );
    }
    return (
        value?.host === "127.0.0.1" &&
        Number.isInteger(value.port) &&
        value.port > 0 &&
        value.port <= 65535 &&
        typeof value.token === "string" &&
        /^[a-f0-9]{48}$/i.test(value.token)
    );
}

async function scanRoot(root) {
    const found = [];
    const owned = (artifact, parts) => found.push({ ...artifact, root, parts });
    const skills = [".agents", "skills"];
    const container = await checkedPath(root, skills, true);
    if (container) {
        for (const [name, files] of filesBySkill) {
            if (name === SHARED) continue;
            const candidate = await checkedChild(container.path, name, true);
            if (candidate && (await ownedSkill(candidate, name, files)) && (await canRemoveTree(candidate.path)))
                owned(candidate, [...skills, name]);
        }
        const shared = await checkedChild(container.path, SHARED, true);
        if (shared) {
            for (const parts of filesBySkill.get(SHARED)) {
                const file = await checkedPath(shared.path, parts);
                if (await matchesShippedFile(file, signatures[[SHARED, ...parts].join("/")]))
                    owned(file, [...skills, SHARED, ...parts]);
            }
        }
    }
    for (const parts of [
        [...skills, SHARED, POINTER],
        [".emberprobe", POINTER]
    ]) {
        const pointer = await checkedPath(root, parts);
        if (await ownedPointer(pointer)) owned(pointer, parts);
    }
    return found;
}

async function scanWorkspace(workspace) {
    if (!workspace.isTrusted) return [];
    const folders = (workspace.workspaceFolders || []).filter(({ uri }) =>
        ["file", "vscode-remote"].includes(uri.scheme)
    );
    const roots = await Promise.all(folders.map(({ uri }) => fs.realpath(uri.fsPath).catch(() => null)));
    return (await Promise.all([...new Set(roots.filter(Boolean))].map(scanRoot))).flat();
}

class LegacySkillsCleanup {
    constructor({ vscode, t, notices }) {
        this.vscode = vscode;
        this.t = t;
        this.notices = notices;
        this.revision = 0;
        this.reportedPaths = "";
        this.removing = false;
    }

    async refresh() {
        const revision = ++this.revision;
        const entries = await scanWorkspace(this.vscode.workspace);
        if (revision !== this.revision) return;
        const paths = JSON.stringify(entries.map((entry) => entry.path).sort());
        const notices = this.notices();
        if (!entries.length) {
            notices.clear(NOTICE_AREA, CLEANUP_COMMAND);
            notices.clear(NOTICE_AREA, FAILURE_NOTICE);
        } else if (paths !== this.reportedPaths)
            notices.notify(
                NOTICE_AREA,
                CLEANUP_COMMAND,
                {
                    level: "warning",
                    key: "agent.legacySkillsFound",
                    dismissible: false,
                    actions: [{ label: { key: "agent.legacySkillsRemove" }, command: CLEANUP_COMMAND }]
                },
                () => this.remove()
            );
        this.reportedPaths = paths;
    }

    async remove() {
        if (this.removing) return null;
        this.removing = true;
        try {
            const planned = await scanWorkspace(this.vscode.workspace);
            if (!planned.length) return null;
            const button = this.t("agent.legacySkillsRemove");
            const choice = await this.vscode.window.showWarningMessage(
                this.t("agent.legacySkillsConfirm"),
                { modal: true, detail: planned.map((entry) => entry.path).join("\n") },
                button
            );
            if (choice !== button) return null;
            return await this.removeConfirmed(planned);
        } finally {
            this.removing = false;
            await this.refresh();
        }
    }

    async removeConfirmed(planned) {
        const current = new Map((await scanWorkspace(this.vscode.workspace)).map((entry) => [entry.path, entry]));
        const failures = [];
        const emptyParents = new Map();
        for (const entry of planned) {
            const candidate = current.get(entry.path);
            if (!candidate) continue;
            if (!sameFile(candidate, entry)) {
                failures.push(entry.path);
                continue;
            }
            const checked = await checkedPath(entry.root, entry.parts, entry.directory);
            if (!sameFile(checked, entry) || (entry.directory && !(await canRemoveTree(checked.path)))) {
                failures.push(entry.path);
                continue;
            }
            try {
                if (entry.directory) await fs.rm(checked.path, { recursive: true });
                else {
                    await fs.unlink(checked.path);
                    const parts = entry.parts.slice(0, -1);
                    emptyParents.set(path.dirname(checked.path), { root: entry.root, parts });
                }
            } catch (error) {
                if (error.code !== "ENOENT") failures.push(entry.path);
            }
        }
        for (const { root, parts } of emptyParents.values()) {
            const parent = await checkedPath(root, parts, true);
            if (parent) await fs.rmdir(parent.path).catch(() => {});
        }
        if (!failures.length) {
            this.notices().clear(NOTICE_AREA, FAILURE_NOTICE);
            return true;
        }
        this.notices().notify(NOTICE_AREA, FAILURE_NOTICE, {
            level: "error",
            key: "agent.legacySkillsRemovalFailed",
            detail: failures.join("\n")
        });
        return false;
    }
}

module.exports = { LegacySkillsCleanup, CLEANUP_COMMAND };
