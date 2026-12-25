"use strict";
const path = require("path");
const fs = require("fs");
const { canonicalFile } = require("../fileIdentity");
const { EM_ARM } = require("../elfFormat");
const { buildPlan, loadProfiles, invalid } = require("./deploymentPlan");
const { deploymentConfigs, profileDescription, externalImageSummary } = require("./deploymentPreview");
const { physicalElfSegments, writeSegmentElf } = require("./flashImageBounds");
const { CACHE_KEYS } = require("../cacheKeys");

const hex = (n) => "0x" + n.toString(16).toUpperCase();

function collectPayload() {
    const segments = [],
        chunks = [];
    let length = 0;
    let loader;
    function collect(image, bytes, ranges) {
        let source;
        if (image.format === "bin") {
            source = [{ fileOffset: 0, loadAddr: Number(image.address), size: bytes.length }];
        } else if (image.format === "elf" && Number(image.offset) === 0) {
            const elf = physicalElfSegments(bytes);
            if (elf.machine !== EM_ARM) throw invalid("deployment.transfer", image.file);
            source = elf.segments;
        } else throw invalid("deployment.transfer", image.file);
        if (source.length !== ranges.length || segments.length + source.length > 1024)
            throw invalid("deployment.transfer", image.file);
        for (const [i, seg] of source.entries()) {
            const [start, end] = ranges[i];
            if (seg.loadAddr !== start || seg.size !== end - start) throw invalid("deployment.transfer", image.file);
            segments.push({ ...seg, fileOffset: length });
            chunks.push(bytes.subarray(seg.fileOffset, seg.fileOffset + seg.size));
            length += seg.size;
        }
    }
    return {
        collect,
        setLoader(bytes) {
            loader = bytes;
        },
        stage(directory) {
            const file = path.join(directory, "deployment.elf");
            writeSegmentElf(Buffer.concat(chunks), file, { machine: EM_ARM, segments });
            const bytes = fs.readFileSync(file);
            const actual = physicalElfSegments(bytes).segments;
            if (
                actual.length !== segments.length ||
                segments.some(
                    ({ loadAddr, size }, i) =>
                        actual[i].loadAddr !== loadAddr ||
                        actual[i].size !== size ||
                        !chunks[i].equals(bytes.subarray(actual[i].fileOffset, actual[i].fileOffset + size))
                )
            )
                throw invalid("deployment.changed");
            if (loader) {
                if (chunks.length !== 1) throw invalid("deployment.layout");
                for (const [name, data] of [
                    ["external.stldr", loader],
                    ["application.bin", chunks[0]]
                ])
                    fs.writeFileSync(path.join(directory, name), data, { flag: "wx", mode: 0o600 });
            }
            return file;
        }
    };
}

// Only the sidebar may select a deployment. Neither a command argument nor a saved
// preference carries approval. The temporary ELF goes through the normal Flash service.
async function selectDeployment(host, vscode, facet) {
    if (!vscode.workspace.workspaceFolders?.length) return;
    const folder = host._commandContext().folder;
    if (folder?.uri.scheme !== "file") return;
    const root = folder.uri.fsPath;
    if (!vscode.workspace.isTrusted) throw invalid("deployment.trust");

    const elf = host._context.workspaceState.get(CACHE_KEYS.elfPath);
    const current = () => {
        if (
            !vscode.workspace.isTrusted ||
            host._commandContext().folder?.uri.fsPath !== root ||
            host._context.workspaceState.get(CACHE_KEYS.elfPath) !== elf ||
            host._shutdownPromise
        )
            throw invalid("deployment.changed");
    };
    const configs = await deploymentConfigs(root);
    current();
    if (!configs.length) return;
    const t = host._t.bind(host);
    const choices = [];
    for (const file of configs) {
        current();
        for (const profile of await loadProfiles(root, file)) {
            const item = {
                label: profile.id,
                description: profileDescription(profile, file),
                profile,
                file,
                detail: t("deployment.application"),
                full: false
            };
            choices.push(item);
            if (!profile.externalLoader && profile.images.some((i) => i.role === "bootloader"))
                choices.push({ ...item, detail: t("deployment.full"), full: true });
        }
    }
    current();
    const choice =
        choices.length === 1
            ? choices[0]
            : await vscode.window.showQuickPick(choices, { title: t("deployment.choose"), matchOnDescription: true });
    if (!choice) return null;
    current();
    const { profile, full, file } = choice;
    const external = profile.externalLoader;
    if (external && !external.layout) throw invalid("deployment.loaderOnly");
    if (external && (!facet?.checkExternalLoader || full)) throw invalid("deployment.externalBackend");
    if (!facet?.deploymentIdentity || !facet.prepareDownload) throw invalid("deployment.backend");
    const app = external
        ? [{ file: external.symbols }]
        : profile.images.filter((i) => i.role === "application" && i.format === "elf");
    if (!elf || app.length !== 1 || (await canonicalFile(elf)) !== (await canonicalFile(path.join(root, app[0].file))))
        throw invalid("deployment.main");
    const payload = collectPayload();
    const plan = await buildPlan(root, profile, full, payload.collect, payload.setLoader);
    current();
    const identity = facet.deploymentIdentity(plan);
    const assertCurrent = () => {
        current();
        if (JSON.stringify(identity) !== JSON.stringify(facet.deploymentIdentity(plan)))
            throw invalid("deployment.changed");
    };
    const action = t(full ? "deployment.full" : "deployment.update");
    const lines = plan.images.map(
        (i) => i.role + " · " + i.file + " · " + i.ranges.map(([a, b]) => hex(a) + "–" + hex(b - 1)).join(", ")
    );
    const detail = [
        file + " · " + profile.id,
        [identity.target, identity.script, identity.probe, identity.probeSerial].filter(Boolean).join(" · "),
        ...(external
            ? [
                  external.board + " · " + external.layout + " · UID " + identity.external.uid,
                  external.file + " · SHA-256 " + external.sha256,
                  externalImageSummary(plan, t)
              ]
            : []),
        ...(identity.eraseRanges
            ? [t("deployment.erase"), identity.eraseRanges.map(([a, b]) => hex(a) + "–" + hex(b - 1)).join(", ")]
            : []),
        ...lines,
        "SHA-256 · " + plan.digest
    ].join("\n");
    if (detail.length > 4096) throw invalid("deployment.tooLong");
    const accepted = await vscode.window.showWarningMessage(
        t(external ? "deployment.loaderWarning" : full ? "deployment.fullWarning" : "deployment.appWarning"),
        { modal: true, detail },
        action
    );
    if (accepted !== action) return null;
    assertCurrent();
    const refreshed = (await loadProfiles(root, file)).find((p) => p.id === profile.id);
    if (!refreshed || (await buildPlan(root, refreshed, full)).digest !== plan.digest)
        throw invalid("deployment.changed");
    assertCurrent();
    const ranges = plan.images.flatMap((i) => i.ranges);
    return {
        assertCurrent,
        stage: payload.stage,
        ranges,
        identity,
        expectedBytes: ranges.reduce((n, [a, b]) => n + b - a, 0)
    };
}

module.exports = { selectDeployment };
