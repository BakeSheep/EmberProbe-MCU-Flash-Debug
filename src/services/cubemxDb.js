"use strict";
// Read-only metadata queries for classic STM32CubeMX (.ioc) projects using the local
// STM32CubeMX XML database (db/mcu/<Mcu.Name>.xml and db/mcu/IP/<Name>-<Version>_Modes.xml).
const fs = require("fs/promises");
const path = require("path");
const { XMLParser } = require("fast-xml-parser");
const { failure, inside } = require("./cubemxEnvironment");
const { parseIoc } = require("./cubemxProject");

const MAX_DB_XML_BYTES = 8 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 16;
const MAX_VALUES = 32;
const MAX_PARAMETERS = 200;
const MAX_UNFILTERED_PARAMETERS = 50;
const MAX_RESULT_CHARS = 256 * 1024;
const MAX_FILTER_LENGTH = 256;
const SAFE_SEGMENT = /^[A-Za-z0-9()_.-]{1,96}$/;
const I2C_CLI_NOTE =
    "Classic CubeMX CLI (-q) does not recalculate I2C Timing when clock or speed changes; compute TIMINGR for the target kernel clock and set CustomTiming=Enabled and Timing=0x... (listing both in IPParameters).";
const STRUCTURAL_IP_KEYS = new Set([
    "IPParameters",
    "Mode",
    "Signal",
    "Locked",
    "VirtualType",
    "WakeUp",
    "GPIOParameters",
    "Instance",
    "FamilyName"
]);
const GENERIC_GPIO_SIGNAL = /^(?:GPIO_(?:Output|Input|Analog|EXTI\d+)|GPXTI\d+)$/i;

const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    processEntities: false,
    allowBooleanAttributes: true
});

const xmlCache = new Map();

const list = (value) => (value === undefined || value === null ? [] : Array.isArray(value) ? value : [value]);

const CLASSIC_QUERY_COMMANDS = Object.freeze([
    {
        command: "peripherals list",
        usesProject: true,
        options: { enabled: "flag", search: "string" }
    },
    {
        command: "peripherals view",
        usesProject: true,
        options: { peripheral: "string" }
    },
    {
        command: "pinout all-pins",
        usesProject: true,
        options: { short: "flag", search: "string" }
    },
    {
        command: "pinout assigned-pins",
        usesProject: true,
        options: { short: "flag" }
    },
    {
        command: "pinout pin",
        usesProject: true,
        options: { pin: "string" }
    },
    {
        command: "sw-config list-available-parameters",
        usesProject: true,
        options: { peripheral: "string" }
    },
    {
        command: "clock get-clocks",
        usesProject: true,
        options: {}
    }
]);

function describeClassicQueryCommands() {
    return CLASSIC_QUERY_COMMANDS.map((entry) => ({ ...entry, options: { ...entry.options } }));
}

function parseFilterTerms(filter) {
    if (filter === undefined) return [];
    if (typeof filter !== "string" || !filter.trim() || filter.length > MAX_FILTER_LENGTH || /[\0\r\n]/.test(filter)) {
        throw failure("INVALID_ARGUMENT", `filter must be a single-line string up to ${MAX_FILTER_LENGTH} characters`);
    }
    const terms = filter
        .split("|")
        .map((term) => term.trim().toLowerCase())
        .filter(Boolean);
    if (!terms.length) throw failure("INVALID_ARGUMENT", "filter must contain at least one search term");
    return terms;
}

function matchesTerms(text, terms) {
    if (!terms.length) return true;
    const lower = String(text || "").toLowerCase();
    return terms.some((term) => lower.includes(term));
}

function limitResult(data) {
    const text = JSON.stringify(data);
    if (text === undefined || text.length <= MAX_RESULT_CHARS) return data;
    return { truncated: true, size: text.length, preview: text.slice(0, MAX_RESULT_CHARS) };
}

async function readXmlFile(rootDir, relativePath) {
    const realRoot = await fs.realpath(rootDir).catch(() => null);
    if (!realRoot) {
        throw failure("CUBEMX_DB_MISSING", "CubeMX database directory not found", { dbRoot: rootDir });
    }
    const candidate = path.resolve(realRoot, relativePath);
    const realFile = await fs.realpath(candidate).catch(() => null);
    if (!realFile || !inside(realRoot, realFile)) {
        throw failure("CUBEMX_DB_MISSING", `CubeMX database file not found: ${relativePath}`, {
            file: relativePath
        });
    }
    const stat = await fs.stat(realFile);
    if (!stat.isFile() || stat.size > MAX_DB_XML_BYTES) {
        throw failure("CUBEMX_DB_MISSING", `CubeMX database file is invalid or exceeds size limit: ${relativePath}`, {
            file: relativePath
        });
    }
    const cacheKey = `${realFile}:${stat.mtimeMs}:${stat.size}`;
    if (xmlCache.has(cacheKey)) return xmlCache.get(cacheKey);
    const parsed = parser.parse(await fs.readFile(realFile, "utf8"));
    if (xmlCache.size >= MAX_CACHE_ENTRIES) {
        const oldest = xmlCache.keys().next().value;
        if (oldest !== undefined) xmlCache.delete(oldest);
    }
    xmlCache.set(cacheKey, parsed);
    return parsed;
}

async function loadMcuDb(tool, values) {
    if (!tool?.executable) {
        throw failure("CUBEMX_DB_MISSING", "CubeMX installation path is required to query the MCU database");
    }
    const dbRoot = path.join(path.dirname(tool.executable), "db", "mcu");
    const candidates = [values["Mcu.Name"], values["Mcu.UserName"]].filter(
        (name, index, arr) =>
            typeof name === "string" && SAFE_SEGMENT.test(name) && !name.includes("..") && arr.indexOf(name) === index
    );
    if (!candidates.length) {
        throw failure("CUBEMX_IOC_INVALID", "Mcu.Name is missing or invalid in .ioc");
    }
    let mcuXml = null;
    let mcuFile = "";
    for (const name of candidates) {
        try {
            mcuXml = await readXmlFile(dbRoot, `${name}.xml`);
            mcuFile = `${name}.xml`;
            break;
        } catch (error) {
            if (error.code !== "CUBEMX_DB_MISSING") throw error;
        }
    }
    if (!mcuXml?.Mcu) {
        throw failure("CUBEMX_DB_MISSING", `MCU XML not found in CubeMX database for ${candidates[0]}`, {
            mcu: candidates[0],
            dbRoot
        });
    }
    const mcu = mcuXml.Mcu;
    const ips = list(mcu.IP)
        .map((ip) => ({
            instance: String(ip["@_InstanceName"] || ""),
            name: String(ip["@_Name"] || ""),
            version: String(ip["@_Version"] || ""),
            ...(ip["@_PowerDomain"] ? { powerDomain: String(ip["@_PowerDomain"]) } : {}),
            ...(ip["@_ConfigFile"] ? { configFile: String(ip["@_ConfigFile"]) } : {})
        }))
        .filter((ip) => ip.instance);
    const pins = list(mcu.Pin)
        .map((pin) => {
            const rawSignals = list(pin.Signal);
            const gpio = rawSignals.find((sig) => sig["@_Name"] === "GPIO");
            return {
                name: String(pin["@_Name"] || ""),
                position: String(pin["@_Position"] || ""),
                type: String(pin["@_Type"] || ""),
                signals: rawSignals.map((sig) => String(sig["@_Name"] || "")).filter(Boolean),
                ...(gpio?.["@_IOModes"] ? { ioModes: String(gpio["@_IOModes"]).split(",").filter(Boolean) } : {})
            };
        })
        .filter((pin) => pin.name);
    return {
        dbRoot,
        mcuFile,
        meta: {
            refName: String(mcu["@_RefName"] || candidates[0]),
            family: String(mcu["@_Family"] || ""),
            line: String(mcu["@_Line"] || ""),
            package: String(mcu["@_Package"] || ""),
            clockTree: String(mcu["@_ClockTree"] || ""),
            core: list(mcu.Core).map(String),
            frequencyMHz: mcu.Frequency !== undefined ? Number(mcu.Frequency) : undefined,
            flashKB: mcu.Flash !== undefined ? Number(mcu.Flash) : undefined,
            ramKB: mcu.Ram !== undefined ? Number(mcu.Ram) : undefined,
            die: mcu.Die ? String(mcu.Die) : undefined
        },
        ips,
        pins
    };
}

function collectModes(node, group = "", out = []) {
    if (!node || typeof node !== "object") return out;
    for (const op of list(node.ModeLogicOperator)) {
        for (const mode of list(op.Mode)) {
            const name = String(mode["@_Name"] || "");
            const userName = mode["@_UserName"] ? String(mode["@_UserName"]) : undefined;
            const nestedOps = list(mode.ModeLogicOperator);
            const signals = [];
            for (const sigOp of list(mode.SignalLogicalOp)) {
                for (const sig of list(sigOp.Signal)) {
                    if (sig?.["@_Name"]) signals.push(String(sig["@_Name"]));
                }
            }
            if (nestedOps.length) {
                const nextGroup = group ? `${group}/${userName || name}` : userName || name;
                collectModes(mode, nextGroup, out);
            } else if (name) {
                out.push({
                    mode: name,
                    ...(userName && userName !== name ? { userName } : {}),
                    ...(group ? { group } : {}),
                    ...(signals.length ? { signals } : {})
                });
            }
        }
    }
    return out;
}

function summarizeIpParameters(ipXml, instance, values, filterTerms, full) {
    const byName = new Map();
    for (const param of list(ipXml?.RefParameter)) {
        const name = String(param["@_Name"] || "");
        if (!name) continue;
        const hasCondition = list(param.Condition).length > 0;
        const existing = byName.get(name);
        const possibleValues = list(param.PossibleValue)
            .map((entry) => (entry?.["@_Value"] !== undefined ? String(entry["@_Value"]) : null))
            .filter((entry) => entry !== null);
        const visible = param["@_Visible"] !== "false";
        const bounds = {};
        if (param["@_Min"] !== undefined) bounds.min = String(param["@_Min"]);
        if (param["@_Max"] !== undefined) bounds.max = String(param["@_Max"]);
        if (param["@_Unit"] !== undefined) bounds.unit = String(param["@_Unit"]);

        if (!existing) {
            byName.set(name, {
                parameter: name,
                ...(param["@_Comment"] ? { comment: String(param["@_Comment"]).trim() } : {}),
                ...(param["@_Type"] ? { type: String(param["@_Type"]) } : {}),
                ...(param["@_Group"] ? { group: String(param["@_Group"]) } : {}),
                ...(param["@_DefaultValue"] !== undefined ? { defaultValue: String(param["@_DefaultValue"]) } : {}),
                visible,
                _conditional: hasCondition,
                _values: new Set(possibleValues),
                ...(Object.keys(bounds).length ? { bounds } : {})
            });
        } else {
            for (const val of possibleValues) existing._values.add(val);
            if (existing._conditional && !hasCondition) {
                existing._conditional = false;
                if (param["@_DefaultValue"] !== undefined) existing.defaultValue = String(param["@_DefaultValue"]);
                if (Object.keys(bounds).length) existing.bounds = bounds;
            }
            if (visible) existing.visible = true;
        }
    }

    const prefix = `${instance}.`;
    const all = [];
    for (const item of byName.values()) {
        if (
            filterTerms.length &&
            !matchesTerms(`${item.parameter} ${item.comment || ""} ${item.group || ""}`, filterTerms)
        ) {
            continue;
        }
        const currentValue = values[prefix + item.parameter];
        const vals = [...item._values];
        const entry = {
            parameter: item.parameter,
            ...(item.comment ? { comment: item.comment } : {}),
            ...(item.type ? { type: item.type } : {}),
            ...(item.group ? { group: item.group } : {}),
            ...(item.defaultValue !== undefined ? { defaultValue: item.defaultValue } : {}),
            ...(currentValue !== undefined ? { currentValue } : {}),
            ...(item.visible === false ? { visible: false } : {}),
            ...(item.bounds ? { bounds: item.bounds } : {}),
            ...(vals.length
                ? {
                      values: full ? vals : vals.slice(0, MAX_VALUES),
                      ...(!full && vals.length > MAX_VALUES ? { valuesTruncated: true } : {})
                  }
                : {})
        };
        all.push(entry);
    }
    const cap = full ? all.length : filterTerms.length ? MAX_PARAMETERS : MAX_UNFILTERED_PARAMETERS;
    const ordered =
        !full && !filterTerms.length && all.length > cap
            ? [
                  ...all.filter((entry) => entry.currentValue !== undefined),
                  ...all.filter((entry) => entry.currentValue === undefined && entry.visible !== false),
                  ...all.filter((entry) => entry.currentValue === undefined && entry.visible === false)
              ]
            : all;
    const truncated = !full && ordered.length > cap;
    return {
        total: ordered.length,
        shown: truncated ? cap : ordered.length,
        ...(truncated
            ? {
                  truncated: true,
                  hint: "Pass filter (e.g. 'PLL|HSE|DIV|SYSCLK|Timing') or full: true to inspect more parameters"
              }
            : {}),
        parameters: truncated ? ordered.slice(0, cap) : ordered
    };
}

async function loadIpModesXml(db, ip) {
    if (
        !SAFE_SEGMENT.test(ip.name) ||
        !SAFE_SEGMENT.test(ip.version) ||
        ip.name.includes("..") ||
        ip.version.includes("..")
    ) {
        throw failure("CUBEMX_DB_MISSING", `Invalid IP metadata for ${ip.instance}`);
    }
    const rel = path.join("IP", `${ip.name}-${ip.version}_Modes.xml`);
    const parsed = await readXmlFile(db.dbRoot, rel);
    return parsed.IP || null;
}

function enabledIpsFromIoc(values) {
    const enabled = new Set();
    const count = parseInt(values["Mcu.IPNb"] || "0", 10);
    if (Number.isFinite(count) && count > 0) {
        for (let i = 0; i < count; i++) {
            const name = values[`Mcu.IP${i}`];
            if (name) enabled.add(name);
        }
    }
    return enabled;
}

function assignedPinsFromIoc(values) {
    const pins = [];
    const count = parseInt(values["Mcu.PinsNb"] ?? values["Mcu.PinNb"] ?? "0", 10);
    if (Number.isFinite(count) && count > 0) {
        for (let i = 0; i < count; i++) {
            const name = values[`Mcu.Pin${i}`];
            if (!name) continue;
            const prefix = `${name}.`;
            const props = {};
            for (const [k, v] of Object.entries(values)) {
                if (k.startsWith(prefix)) props[k.slice(prefix.length)] = v;
            }
            pins.push({ name, ...props });
        }
    }
    return pins;
}

function findPinMatches(pins, query) {
    const target = String(query || "").trim();
    if (!target) throw failure("INVALID_ARGUMENT", "pinout pin requires args.pin");
    const lower = target.toLowerCase();
    const exact = pins.filter((pin) => pin.name.toLowerCase() === lower);
    if (exact.length) return exact;
    return pins.filter((pin) => {
        const pinLower = pin.name.toLowerCase();
        const shortName = pinLower.split(/[\s(-]/)[0];
        return (
            shortName === lower ||
            pinLower.includes(`(${lower})`) ||
            pinLower.startsWith(`${lower}-`) ||
            pinLower.startsWith(`${lower} `)
        );
    });
}

function findIp(ips, peripheral) {
    const name = String(peripheral || "").trim();
    if (!name) throw failure("INVALID_ARGUMENT", "Specify args.peripheral");
    const lower = name.toLowerCase();
    const found =
        ips.find((ip) => ip.instance.toLowerCase() === lower) || ips.find((ip) => ip.name.toLowerCase() === lower);
    if (!found) {
        throw failure("CUBEMX_DB_MISSING", `Peripheral "${name}" not found on this MCU`, { peripheral: name });
    }
    return found;
}

function buildAssignedPinLookup(dbPins, values) {
    const map = new Map();
    for (const entry of assignedPinsFromIoc(values)) {
        map.set(entry.name, entry);
        const matches = dbPins.some((pin) => pin.name === entry.name) ? [] : findPinMatches(dbPins, entry.name);
        if (matches.length === 1 && !map.has(matches[0].name)) {
            map.set(matches[0].name, entry);
        }
    }
    return map;
}

function ipParamNames(ipXml) {
    const names = new Set();
    for (const param of list(ipXml?.RefParameter)) {
        if (param?.["@_Name"]) names.add(String(param["@_Name"]));
    }
    return names;
}

async function analyzeClassicCandidateWarnings(tool, beforeValues, afterValues, rawChanges) {
    if (!tool?.executable || !Array.isArray(rawChanges) || !rawChanges.length) return [];
    let db;
    try {
        db = await loadMcuDb(tool, afterValues);
    } catch {
        return [];
    }
    const warnings = [];
    const addWarning = (text) => {
        if (warnings.length < 25 && !warnings.includes(text)) warnings.push(text);
    };
    const ipByInstance = new Map(db.ips.map((ip) => [ip.instance, ip]));
    const pinByName = new Map(db.pins.map((pin) => [pin.name, pin]));
    const ipParamCache = new Map();
    const getIpParams = async (instance) => {
        if (ipParamCache.has(instance)) return ipParamCache.get(instance);
        const ip = ipByInstance.get(instance);
        if (!ip) {
            ipParamCache.set(instance, null);
            return null;
        }
        const xml = await loadIpModesXml(db, ip).catch(() => null);
        const set = xml ? ipParamNames(xml) : null;
        ipParamCache.set(instance, set);
        return set;
    };

    const touched = rawChanges.filter((item) => item.requested !== null && item.requested !== undefined);
    for (const item of touched) {
        const { key, previous, requested } = item;
        if (/^Mcu\.Pin\d+$/.test(key)) {
            if (!requested.startsWith("VP_") && !pinByName.has(requested)) {
                const matches = findPinMatches(db.pins, requested);
                if (matches.length === 1) {
                    addWarning(
                        `Pin "${requested}" in ${key} differs from MCU DB name "${matches[0].name}"; prefer the exact unescaped DB pin name.`
                    );
                } else if (matches.length === 0) {
                    addWarning(`Pin "${requested}" in ${key} was not found in MCU DB for ${db.meta.refName}.`);
                }
            }
            continue;
        }

        const dot = key.indexOf(".");
        if (dot <= 0) continue;
        const prefix = key.slice(0, dot);
        const prop = key.slice(dot + 1);

        if (prop === "Mode") {
            const sig = afterValues[`${prefix}.Signal`] || "";
            if (GENERIC_GPIO_SIGNAL.test(sig) || GENERIC_GPIO_SIGNAL.test(requested)) {
                addWarning(
                    `Plain GPIO pin "${prefix}" should not set "${key}" (CubeMX rejects .Mode on GPIO pins); configure only ".Signal" and GPIOParameters/GPIO_* keys.`
                );
            }
            continue;
        }

        if (prop === "Signal" && !prefix.startsWith("VP_") && !GENERIC_GPIO_SIGNAL.test(requested)) {
            const pin =
                pinByName.get(prefix) ||
                (() => {
                    const matches = findPinMatches(db.pins, prefix);
                    return matches.length === 1 ? matches[0] : null;
                })();
            if (pin && !pin.signals.includes(requested)) {
                const related = pin.signals.filter((s) =>
                    requested
                        .toLowerCase()
                        .split(/[_-]+/)
                        .some((part) => part.length >= 3 && s.toLowerCase().includes(part))
                );
                const sample = (related.length ? related : pin.signals).slice(0, 8).join(", ");
                addWarning(
                    `Signal "${requested}" is not listed on pin "${pin.name}" in MCU DB (available: ${sample || "none"}).`
                );
            }
            continue;
        }

        if (!ipByInstance.has(prefix)) continue;
        const params = await getIpParams(prefix);
        if (!params || params.size === 0) continue;

        if (prop === "IPParameters") {
            const prevSet = new Set(
                String(previous || "")
                    .split(",")
                    .map((s) => s.trim())
                    .filter(Boolean)
            );
            const unknown = requested
                .split(",")
                .map((s) => s.trim())
                .filter((name) => name && !prevSet.has(name) && !STRUCTURAL_IP_KEYS.has(name) && !params.has(name));
            if (unknown.length) {
                addWarning(
                    `${key} lists parameter(s) not found in ${prefix} DB: ${unknown.join(", ")}. Check cubemx_query sw-config list-available-parameters.`
                );
            }
        } else if (!STRUCTURAL_IP_KEYS.has(prop) && !prop.startsWith("GPIO_") && !params.has(prop)) {
            addWarning(
                `Parameter "${key}" is not found in ${prefix} DB; CubeMX may ignore it. Check cubemx_query sw-config list-available-parameters.`
            );
        }
    }

    const beforeIps = enabledIpsFromIoc(beforeValues);
    const afterIps = enabledIpsFromIoc(afterValues);
    const rccChanged = rawChanges.some((item) => item.key.startsWith("RCC."));
    const hasCustomClock = Boolean(
        afterValues["RCC.SYSCLKSource"] || afterValues["RCC.PLLSourceVirtual"] || afterValues["RCC.HSE_VALUE"]
    );
    for (const instance of afterIps) {
        const ip = ipByInstance.get(instance);
        if (!ip || ip.name !== "I2C") continue;
        const params = await getIpParams(instance);
        if (!params || !params.has("Timing") || !params.has("CustomTiming")) continue;
        const newlyEnabled = !beforeIps.has(instance);
        const speedChanged = rawChanges.some(
            (item) => item.key === `${instance}.Speed` || item.key === `${instance}.I2C_Speed_Mode`
        );
        const timingChanged = rawChanges.some((item) => item.key === `${instance}.Timing`);
        const needsCheck = rccChanged || speedChanged || (newlyEnabled && hasCustomClock);
        if (!needsCheck) continue;
        const customEnabled =
            afterValues[`${instance}.CustomTiming`] === "Enabled" && Boolean(afterValues[`${instance}.Timing`]);
        if (!customEnabled || (rccChanged && !timingChanged)) {
            addWarning(
                `Classic CubeMX CLI (-q) does not recalculate ${instance}.Timing when clock/speed changes; compute TIMINGR for the actual ${instance} kernel clock and set ${instance}.CustomTiming=Enabled and ${instance}.Timing=0x... (listing CustomTiming,Timing in ${instance}.IPParameters).`
            );
        }
    }

    return warnings;
}

async function runClassicOperation(db, values, op, filterTerms, full) {
    const command = String(op?.command || "").trim();
    const args = op?.args && typeof op.args === "object" && !Array.isArray(op.args) ? op.args : {};
    const searchTerms = typeof args.search === "string" && args.search.trim() ? parseFilterTerms(args.search) : [];
    const enabled = enabledIpsFromIoc(values);

    if (command === "peripherals list") {
        const items = db.ips
            .map((ip) => ({ ...ip, enabled: enabled.has(ip.instance) }))
            .filter((ip) => (!args.enabled || ip.enabled) && matchesTerms(`${ip.instance} ${ip.name}`, searchTerms));
        return { mcu: db.meta.refName, count: items.length, peripherals: items };
    }

    if (command === "peripherals view") {
        const ip = findIp(db.ips, args.peripheral);
        const ipXml = await loadIpModesXml(db, ip).catch(() => null);
        const modes = ipXml ? collectModes(ipXml) : [];
        const prefix = `${ip.instance}.`;
        const configured = Object.fromEntries(
            Object.entries(values)
                .filter(([k]) => k.startsWith(prefix))
                .map(([k, v]) => [k.slice(prefix.length), v])
        );
        const sigPrefix = `${ip.instance}_`;
        const pinSignals = db.pins
            .map((pin) => ({
                pin: pin.name,
                signals: pin.signals.filter((sig) => sig.startsWith(sigPrefix))
            }))
            .filter((entry) => entry.signals.length);
        const params = ipXml ? ipParamNames(ipXml) : null;
        return {
            ...ip,
            enabled: enabled.has(ip.instance),
            ...(ipXml?.About ? { about: String(ipXml.About) } : {}),
            ...(ip.name === "I2C" && params?.has("Timing") && params?.has("CustomTiming")
                ? { cliNote: I2C_CLI_NOTE }
                : {}),
            modes: searchTerms.length
                ? modes.filter((m) => matchesTerms(`${m.mode} ${m.userName || ""} ${m.group || ""}`, searchTerms))
                : modes,
            pinSignals,
            configured
        };
    }

    if (command === "pinout all-pins") {
        const assignedMap = buildAssignedPinLookup(db.pins, values);
        const items = db.pins
            .filter((pin) => matchesTerms(`${pin.name} ${pin.signals.join(" ")}`, searchTerms))
            .map((pin) => {
                const current = assignedMap.get(pin.name);
                return {
                    name: pin.name,
                    position: pin.position,
                    type: pin.type,
                    ...(current?.Signal ? { assigned: current.Signal } : {}),
                    ...(args.short ? {} : { signals: pin.signals, ...(pin.ioModes ? { ioModes: pin.ioModes } : {}) })
                };
            });
        return { mcu: db.meta.refName, count: items.length, pins: items };
    }

    if (command === "pinout assigned-pins") {
        const items = assignedPinsFromIoc(values)
            .filter((pin) => matchesTerms(`${pin.name} ${pin.Signal || ""} ${pin.GPIO_Label || ""}`, searchTerms))
            .map((pin) => (args.short ? { name: pin.name, Signal: pin.Signal, Mode: pin.Mode } : pin));
        return { mcu: db.meta.refName, count: items.length, pins: items };
    }

    if (command === "pinout pin") {
        const matches = findPinMatches(db.pins, args.pin);
        if (!matches.length) {
            throw failure("CUBEMX_DB_MISSING", `Pin "${args.pin}" not found on ${db.meta.refName}`, { pin: args.pin });
        }
        const assignedMap = buildAssignedPinLookup(db.pins, values);
        return {
            mcu: db.meta.refName,
            matches: matches.map((pin) => ({
                ...pin,
                ...(assignedMap.has(pin.name) ? { configured: assignedMap.get(pin.name) } : {})
            }))
        };
    }

    if (command === "sw-config list-available-parameters") {
        const ip = findIp(db.ips, args.peripheral);
        const ipXml = await loadIpModesXml(db, ip);
        const paramTerms = [...filterTerms, ...searchTerms];
        const params = ipParamNames(ipXml);
        return {
            peripheral: ip.instance,
            ipName: ip.name,
            version: ip.version,
            ...(ipXml?.About ? { about: String(ipXml.About) } : {}),
            ...(ip.name === "I2C" && params.has("Timing") && params.has("CustomTiming")
                ? { cliNote: I2C_CLI_NOTE }
                : {}),
            ...summarizeIpParameters(ipXml, ip.instance, values, paramTerms, full)
        };
    }

    if (command === "clock get-clocks") {
        const clockTerms = [...filterTerms, ...searchTerms];
        const sourcesAndPll = {};
        const frequencies = {};
        for (const [key, value] of Object.entries(values)) {
            if (!key.startsWith("RCC.")) continue;
            const short = key.slice(4);
            if (short === "IPParameters") continue;
            if (!matchesTerms(short, clockTerms)) continue;
            if (/Freq_Value$|SYSCLKFreq_VALUE$/i.test(short)) frequencies[short] = value;
            else sourcesAndPll[short] = value;
        }
        return {
            mcu: db.meta.refName,
            clockTree: db.meta.clockTree,
            maxFrequencyMHz: db.meta.frequencyMHz,
            sourcesAndPll,
            frequencies
        };
    }

    throw failure(
        "INVALID_ARGUMENT",
        `Unsupported classic CubeMX query command "${command}". Supported commands: ${CLASSIC_QUERY_COMMANDS.map((c) => c.command).join(", ")}`
    );
}

const SUPPORTED_CLASSIC_COMMANDS = new Set(CLASSIC_QUERY_COMMANDS.map((c) => c.command));

async function queryClassicProject(service, params = {}) {
    const project = await service.inspect();
    const listInput =
        params.operations !== undefined ? params.operations : [{ command: params.command, args: params.args }];
    if (!Array.isArray(listInput) || listInput.length === 0 || listInput.length > 64) {
        throw failure("INVALID_ARGUMENT", "operations must be a non-empty array of up to 64 query operations");
    }
    for (const op of listInput) {
        const command = String(op?.command || "").trim();
        if (!SUPPORTED_CLASSIC_COMMANDS.has(command)) {
            throw failure(
                "INVALID_ARGUMENT",
                `Unsupported classic CubeMX query command "${command}". Supported commands: ${CLASSIC_QUERY_COMMANDS.map((c) => c.command).join(", ")}`
            );
        }
    }
    const filterTerms = parseFilterTerms(params.filter);
    const full = Boolean(params.full);
    let values = project.values;
    let candidateHash;
    if (params.candidateHash !== undefined) {
        const candidateText = await service._managedCandidate(project.root, params.candidateHash);
        values = parseIoc(candidateText);
        candidateHash = params.candidateHash;
    }
    const db = await loadMcuDb(project.tool, values);
    const results = [];
    for (let index = 0; index < listInput.length; index++) {
        const op = listInput[index];
        const command = String(op?.command || "").trim();
        try {
            const data = await runClassicOperation(db, values, op, filterTerms, full);
            results.push({ index, command, ok: true, data: limitResult(data) });
        } catch (error) {
            results.push({
                index,
                command,
                ok: false,
                error: { code: error.code || "CUBEMX_DB_MISSING", message: error.message }
            });
        }
    }
    const failedIndices = results.filter((item) => !item.ok).map((item) => item.index);
    const failed = failedIndices.length;
    const succeeded = results.length - failed;
    const status = failed === 0 ? "ok" : succeeded > 0 ? "partial" : "error";
    return {
        generator: "cubemx",
        source: "local-db",
        ioc: project.ioc,
        mcu: db.meta,
        ...(candidateHash ? { candidateHash } : {}),
        status,
        succeeded,
        failed,
        ...(failed ? { failedIndices } : {}),
        results
    };
}

module.exports = {
    describeClassicQueryCommands,
    queryClassicProject,
    loadMcuDb,
    analyzeClassicCandidateWarnings
};
