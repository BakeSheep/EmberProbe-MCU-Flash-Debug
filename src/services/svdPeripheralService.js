"use strict";
const { fitPage } = require("./agentPage");

const fs = require("fs");
const crypto = require("crypto");
const { XMLParser, XMLValidator } = require("fast-xml-parser");
const { resolveSvdDerivation } = require("./svdDerivation");
const {
    parseWriteConstraint,
    assertRegisterConstraints,
    readableEnumeration,
    writableEnumeration,
    enumMatches
} = require("./svdWriteConstraints");

const SUPPORTED_SIZES = new Set([8, 16, 32, 64]);
const NORMAL_WRITE_ACCESS = "read-write";
// SVD values are bounded by register width (64 bits at most), so every valid representation is far shorter than this
// limit. Longer input is rejected to avoid per-character BigInt shifts (quadratic) or huge decimal BigInt parses
// stalling the extension host.
const MAX_SVD_VALUE_CHARS = 256;

function consumeBudget(budget) {
    if (--budget.remaining < 0)
        throw Object.assign(new Error("SVD expansion budget exceeded"), { code: "SVD_BUDGET_EXCEEDED" });
}

function array(value) {
    if (value === undefined || value === null) return [];
    return Array.isArray(value) ? value : [value];
}

function text(value) {
    if (value === undefined || value === null) return "";
    if (typeof value === "object") return String(value["#text"] ?? value._text ?? "").trim();
    return String(value).trim();
}

function integer(value, label, options = {}) {
    const raw = text(value).replace(/_/g, "");
    if (!raw && options.optional) return undefined;
    if (raw.length > MAX_SVD_VALUE_CHARS)
        throw Object.assign(new Error(`SVD integer for ${label} exceeds ${MAX_SVD_VALUE_CHARS} characters`), {
            code: "INVALID_SVD_VALUE"
        });
    let parsed;
    if (/^#[01]+$/i.test(raw)) parsed = BigInt(`0b${raw.slice(1)}`);
    else if (/^0b[01]+$/i.test(raw)) parsed = BigInt(raw);
    else if (/^0x[0-9a-f]+$/i.test(raw)) parsed = BigInt(raw);
    else if (/^[+]?[0-9]+$/u.test(raw)) parsed = BigInt(raw.replace(/^[+]/u, ""));
    else throw Object.assign(new Error(`Invalid SVD integer for ${label}: ${raw}`), { code: "INVALID_SVD_VALUE" });
    if (!options.bigint && parsed > BigInt(Number.MAX_SAFE_INTEGER))
        throw Object.assign(new Error(`SVD integer exceeds the supported address range for ${label}`), {
            code: "INVALID_SVD_ADDRESS"
        });
    return options.bigint ? parsed : Number(parsed);
}

function inherit(parent, node) {
    return {
        size: integer(node?.size, "register size", { optional: true }) ?? parent.size,
        access: text(node?.access) || parent.access,
        resetValue: integer(node?.resetValue, "reset value", { optional: true, bigint: true }) ?? parent.resetValue,
        resetMask: integer(node?.resetMask, "reset mask", { optional: true, bigint: true }) ?? parent.resetMask,
        readAction: text(node?.readAction) || parent.readAction,
        modifiedWriteValues: text(node?.modifiedWriteValues) || parent.modifiedWriteValues,
        writeConstraint: parseWriteConstraint(node?.writeConstraint, integer) ?? parent.writeConstraint
    };
}

function dimIndexes(node, count) {
    const raw = text(node?.dimIndex);
    if (!raw) return Array.from({ length: count }, (_, index) => String(index));
    if (raw.includes(",")) {
        const values = raw.split(",").map((value) => value.trim());
        if (values.length === count) return values;
    }
    const range = raw.match(/^([0-9]+)-([0-9]+)$/u);
    if (range) {
        const start = Number(range[1]);
        const end = Number(range[2]);
        if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && Math.abs(end - start) + 1 === count)
            return Array.from({ length: count }, (_, index) => String(start + index * Math.sign(end - start || 1)));
    }
    const alphaRange = raw.match(/^([A-Z])-([A-Z])$/u) || raw.match(/^([a-z])-([a-z])$/u);
    if (alphaRange) {
        const start = alphaRange[1].charCodeAt(0);
        const end = alphaRange[2].charCodeAt(0);
        if (Math.abs(end - start) + 1 === count) {
            return Array.from({ length: count }, (_, index) =>
                String.fromCharCode(start + index * Math.sign(end - start || 1))
            );
        }
    }
    throw Object.assign(new Error(`Invalid SVD dimIndex: ${raw}`), { code: "INVALID_SVD_DIMENSION" });
}

function expandDim(node) {
    const count = integer(node?.dim, "dim", { optional: true });
    if (count === undefined) return [{ node, index: null, offset: 0 }];
    if (!Number.isInteger(count) || count < 1 || count > 4096)
        throw Object.assign(new Error(`Invalid SVD dim count: ${count}`), { code: "INVALID_SVD_DIMENSION" });
    const increment = integer(node?.dimIncrement, "dimIncrement");
    return dimIndexes(node, count).map((index, ordinal) => ({ node, index, offset: ordinal * increment }));
}

function expandedName(node, index) {
    const name = text(node?.name);
    if (!name) throw Object.assign(new Error("SVD element is missing a name"), { code: "INVALID_SVD_STRUCTURE" });
    if (index === null) return name;
    if (name.includes("%s")) return name.replace(/%s/g, index);
    return `${name}[${index}]`;
}

function fieldBits(node) {
    let offset = integer(node?.bitOffset, "field bitOffset", { optional: true });
    let width = integer(node?.bitWidth, "field bitWidth", { optional: true });
    if (offset === undefined) offset = integer(node?.lsb, "field lsb", { optional: true });
    if (width === undefined) {
        const msb = integer(node?.msb, "field msb", { optional: true });
        if (msb !== undefined && offset !== undefined) width = msb - offset + 1;
    }
    if (offset === undefined || width === undefined) {
        const match = text(node?.bitRange).match(/^\[([0-9]+):([0-9]+)\]$/u);
        if (match) {
            offset = Number(match[2]);
            width = Number(match[1]) - offset + 1;
        }
    }
    if (!Number.isInteger(offset) || !Number.isInteger(width) || offset < 0 || width < 1)
        throw Object.assign(new Error(`Invalid SVD field bit range for ${text(node?.name)}`), {
            code: "INVALID_SVD_FIELD"
        });
    return { bitOffset: offset, bitWidth: width };
}

function enumerations(node, budget) {
    if (budget.enumerations.has(node)) {
        const cached = budget.enumerations.get(node);
        for (const _entry of cached) consumeBudget(budget);
        return cached;
    }
    const result = [];
    for (const group of array(node?.enumeratedValues)) {
        const usage = text(group?.usage) || "read-write";
        if (!["read", "write", "read-write"].includes(usage))
            throw Object.assign(new Error("Invalid enumeration usage"), { code: "INVALID_SVD_VALUE" });
        for (const entry of array(group?.enumeratedValue)) {
            if (!text(entry?.name) || entry?.value === undefined) continue;
            consumeBudget(budget);
            const parsed = enumerationValue(entry.value);
            result.push({
                name: text(entry.name),
                description: text(entry.description),
                value: parsed.value,
                mask: parsed.mask,
                usage
            });
        }
    }
    const shared = Object.freeze(result.map(Object.freeze));
    budget.enumerations.set(node, shared);
    return shared;
}

function enumerationValue(rawValue) {
    const raw = text(rawValue).replace(/_/g, "");
    const binary = raw.match(/^(?:#|0b)([01x]+)$/i);
    if (!binary) {
        const value = integer(raw, "enumerated value", { bigint: true });
        return { value, mask: null };
    }
    // A per-character `<<= 1n` is quadratic: reject by bit limit first so a very long binary placeholder cannot block
    // the event loop.
    if (binary[1].length > MAX_SVD_VALUE_CHARS)
        throw Object.assign(new Error(`SVD enumerated value exceeds ${MAX_SVD_VALUE_CHARS} bits`), {
            code: "INVALID_SVD_VALUE"
        });
    let value = 0n;
    let mask = 0n;
    for (const digit of binary[1].toLowerCase()) {
        value <<= 1n;
        mask <<= 1n;
        if (digit !== "x") {
            mask |= 1n;
            if (digit === "1") value |= 1n;
        }
    }
    return { value, mask };
}

function normalizeFields(registerNode, register, defaults, budget) {
    const raw = array(registerNode?.fields?.field);
    return raw.flatMap((fieldNode) =>
        expandDim(fieldNode).map(({ node, index, offset }) => {
            consumeBudget(budget);
            const bits = fieldBits(node);
            const name = expandedName(node, index);
            const properties = inherit(defaults, node);
            const bitOffset = bits.bitOffset + offset;
            if (bitOffset + bits.bitWidth > register.size)
                throw Object.assign(new Error(`SVD field exceeds register width: ${register.path}.${name}`), {
                    code: "INVALID_SVD_FIELD"
                });
            const fieldMax = (1n << BigInt(bits.bitWidth)) - 1n;
            const inheritedConstraint =
                defaults.writeConstraint?.kind === "range" && defaults.writeConstraint.maximum > fieldMax
                    ? undefined
                    : defaults.writeConstraint;
            const fieldConstraint = parseWriteConstraint(node?.writeConstraint, integer) ?? inheritedConstraint;
            return {
                name,
                path: `${register.path}.${name}`,
                description: text(node?.description),
                bitOffset,
                bitWidth: bits.bitWidth,
                access: properties.access || register.access,
                readAction: properties.readAction || register.readAction,
                modifiedWriteValues: properties.modifiedWriteValues || register.modifiedWriteValues,
                writeConstraint: fieldConstraint,
                enumerations: enumerations(node, budget)
            };
        })
    );
}

function normalizeRegister(node, peripheral, prefix, baseOffset, defaults, index, dimOffset, budget) {
    consumeBudget(budget);
    const name = expandedName(node, index);
    const offset = integer(node?.addressOffset, "register addressOffset") + baseOffset + dimOffset;
    const properties = inherit(defaults, node);
    if (!SUPPORTED_SIZES.has(properties.size))
        throw Object.assign(new Error(`Unsupported SVD register size ${properties.size} for ${name}`), {
            code: "UNSUPPORTED_SVD_REGISTER_SIZE"
        });
    const path = [peripheral.name, prefix, name].filter(Boolean).join(".");
    const address = peripheral.baseAddress + offset;
    if (!Number.isSafeInteger(address) || address < 0 || address + properties.size / 8 > 0x100000000)
        throw Object.assign(new Error(`Invalid SVD register address for ${path}`), { code: "INVALID_SVD_ADDRESS" });
    const register = {
        name,
        path,
        description: text(node?.description),
        address,
        addressText: hex(BigInt(address)),
        size: properties.size,
        bytes: properties.size / 8,
        access: properties.access || "read-write",
        resetValue: properties.resetValue,
        resetMask: properties.resetMask,
        readAction: properties.readAction,
        modifiedWriteValues: properties.modifiedWriteValues,
        writeConstraint: properties.writeConstraint,
        fields: []
    };
    register.fields = normalizeFields(node, register, properties, budget);
    return register;
}

function normalizeRegisterGroup(group, peripheral, prefix, baseOffset, defaults, budget, depth = 0) {
    if (depth > 32) throw Object.assign(new Error("SVD nesting budget exceeded"), { code: "SVD_BUDGET_EXCEEDED" });
    consumeBudget(budget);
    const output = [];
    const registers = array(group?.register);
    for (const registerNode of registers) {
        for (const item of expandDim(registerNode))
            output.push(
                normalizeRegister(item.node, peripheral, prefix, baseOffset, defaults, item.index, item.offset, budget)
            );
    }
    const clusters = array(group?.cluster);
    for (const clusterNode of clusters) {
        for (const item of expandDim(clusterNode)) {
            const clusterName = expandedName(item.node, item.index);
            const offset = integer(item.node?.addressOffset, "cluster addressOffset") + baseOffset + item.offset;
            const clusterDefaults = inherit(defaults, item.node);
            output.push(
                ...normalizeRegisterGroup(
                    item.node,
                    peripheral,
                    [prefix, clusterName].filter(Boolean).join("."),
                    offset,
                    clusterDefaults,
                    budget,
                    depth + 1
                )
            );
        }
    }
    return output;
}

function hex(value, bits) {
    const width = bits ? Math.ceil(bits / 4) : 1;
    return `0x${BigInt(value).toString(16).toUpperCase().padStart(width, "0")}`;
}

function parseSvd(buffer, sourcePath = "") {
    if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer);
    if (!buffer.length || buffer.length > 32 * 1024 * 1024)
        throw Object.assign(new Error("SVD size limit exceeded"), { code: "INVALID_SVD_SIZE" });
    const xml = buffer.toString("utf8");
    if (/<!DOCTYPE|<!ENTITY/i.test(xml))
        throw Object.assign(new Error("SVD files with DTD or external entities are not allowed"), {
            code: "UNSAFE_XML"
        });
    const valid = XMLValidator.validate(xml);
    if (valid !== true)
        throw Object.assign(new Error(`Invalid SVD XML: ${valid.err?.msg || "parse error"}`), {
            code: "INVALID_SVD_XML"
        });
    const parsed = new XMLParser({
        ignoreAttributes: false,
        processEntities: false,
        allowBooleanAttributes: false,
        trimValues: true
    }).parse(xml);
    const deviceNode = parsed?.device ? resolveSvdDerivation(parsed.device) : null;
    if (!deviceNode) throw Object.assign(new Error("SVD device element is missing"), { code: "INVALID_SVD_STRUCTURE" });
    const endian = text(deviceNode?.cpu?.endian) || "little";
    if (!new Set(["little", "big"]).has(endian))
        throw Object.assign(new Error(`Unsupported or ambiguous SVD endian: ${endian}`), {
            code: "UNSUPPORTED_SVD_ENDIAN"
        });
    const budget = { remaining: 100000, enumerations: new WeakMap() };
    const defaults = inherit({ size: 32, access: "read-write" }, deviceNode);
    const peripheralNodes = array(deviceNode?.peripherals?.peripheral);
    const peripherals = [];
    const registersByPath = new Map();
    const fieldsByPath = new Map();
    for (const node of peripheralNodes) {
        for (const item of expandDim(node)) {
            const name = expandedName(item.node, item.index);
            const peripheral = {
                name,
                path: name,
                description: text(item.node?.description),
                baseAddress: integer(item.node?.baseAddress, "peripheral baseAddress") + item.offset,
                baseAddressText: "",
                registers: []
            };
            peripheral.baseAddressText = hex(BigInt(peripheral.baseAddress));
            const peripheralDefaults = inherit(defaults, item.node);
            peripheral.registers = normalizeRegisterGroup(
                item.node?.registers || {},
                peripheral,
                "",
                0,
                peripheralDefaults,
                budget
            );
            for (const register of peripheral.registers) {
                if (registersByPath.has(register.path.toLowerCase()))
                    throw Object.assign(new Error(`Duplicate SVD register path: ${register.path}`), {
                        code: "INVALID_SVD_STRUCTURE"
                    });
                registersByPath.set(register.path.toLowerCase(), register);
                for (const field of register.fields) fieldsByPath.set(field.path.toLowerCase(), { register, field });
            }
            peripherals.push(peripheral);
        }
    }
    if (!peripherals.length)
        throw Object.assign(new Error("SVD contains no peripherals"), { code: "INVALID_SVD_STRUCTURE" });
    return {
        svd: {
            path: sourcePath,
            sha256: crypto.createHash("sha256").update(buffer).digest("hex"),
            device: text(deviceNode.name),
            vendor: text(deviceNode.vendor),
            version: text(deviceNode.version),
            endian
        },
        peripherals,
        registersByPath,
        fieldsByPath
    };
}

function decodeInteger(bytes, endian) {
    const data = Buffer.from(bytes);
    let value = 0n;
    if (endian === "little") {
        for (let index = data.length - 1; index >= 0; index -= 1) value = (value << 8n) | BigInt(data[index]);
    } else {
        for (const byte of data) value = (value << 8n) | BigInt(byte);
    }
    return value;
}

function encodeInteger(value, bytes, endian) {
    let remaining = BigInt(value);
    const data = Buffer.alloc(bytes);
    for (let index = 0; index < bytes; index += 1) {
        const target = endian === "little" ? index : bytes - index - 1;
        data[target] = Number(remaining & 0xffn);
        remaining >>= 8n;
    }
    return Uint8Array.from(data);
}

function fieldValue(registerValue, field) {
    return (registerValue >> BigInt(field.bitOffset)) & ((1n << BigInt(field.bitWidth)) - 1n);
}

function decodedField(registerValue, field) {
    const value = fieldValue(registerValue, field);
    const enumeration = field.enumerations.find((entry) => readableEnumeration(entry) && enumMatches(entry, value));
    return {
        path: field.path,
        name: field.name,
        bitOffset: field.bitOffset,
        bitWidth: field.bitWidth,
        access: field.access,
        value: hex(value, field.bitWidth),
        valueText: value.toString(10),
        ...(enumeration ? { enum: enumeration.name, enumDescription: enumeration.description } : {})
    };
}

function resolveTarget(model, target) {
    const key = String(target || "")
        .trim()
        .toLowerCase();
    const register = model.registersByPath.get(key);
    if (register) return { register, field: null };
    const field = model.fieldsByPath.get(key);
    if (field) return field;
    throw Object.assign(new Error(`SVD target was not found: ${target}`), {
        code: "SVD_TARGET_NOT_FOUND",
        details: { target }
    });
}

function assertReadable(register) {
    const width = register.size / 8;
    if (![1, 2, 4, 8].includes(width) || register.address % width !== 0)
        throw Object.assign(new Error(`Unsupported or unaligned register access: ${register.path}`), {
            code: "PERIPHERAL_ADDRESS_UNALIGNED",
            details: { address: register.address, width }
        });
    if (register.access === "write-only")
        throw Object.assign(new Error(`Register is write-only: ${register.path}`), {
            code: "PERIPHERAL_READ_NOT_ALLOWED"
        });
    const fieldSideEffect = register.fields.find((field) => field.readAction);
    const readAction = register.readAction || fieldSideEffect?.readAction;
    if (readAction)
        throw Object.assign(new Error(`Register read has side effects (${readAction}): ${register.path}`), {
            code: "PERIPHERAL_READ_SIDE_EFFECT",
            details: { target: fieldSideEffect?.path || register.path, readAction }
        });
}

function isSpecialWriteValues(value) {
    return !!value && value !== "modify";
}

function assertWritable(register, field) {
    const allowedSibling = (entry) => entry.access === NORMAL_WRITE_ACCESS || entry.access === "read-only";
    if (
        (field ? !allowedSibling(register) : register.access !== NORMAL_WRITE_ACCESS) ||
        (field && field.access !== NORMAL_WRITE_ACCESS) ||
        register.fields.some((entry) => (field ? !allowedSibling(entry) : entry.access !== NORMAL_WRITE_ACCESS))
    )
        throw Object.assign(
            new Error(`Peripheral target is not ordinary read-write: ${field?.path || register.path}`),
            {
                code: "PERIPHERAL_WRITE_NOT_ALLOWED"
            }
        );
    assertReadable(register);
    if (
        isSpecialWriteValues(register.modifiedWriteValues) ||
        isSpecialWriteValues(field?.modifiedWriteValues) ||
        register.fields.some((entry) => isSpecialWriteValues(entry.modifiedWriteValues))
    )
        throw Object.assign(
            new Error(`Peripheral target has special write semantics: ${field?.path || register.path}`),
            {
                code: "PERIPHERAL_WRITE_SEMANTICS_UNSUPPORTED",
                details: {
                    target: field?.path || register.path,
                    modifiedWriteValues: field?.modifiedWriteValues || register.modifiedWriteValues
                }
            }
        );
}

function parseWriteValue(raw, field, bits) {
    const valueText = String(raw ?? "").trim();
    let value;
    if (field) {
        const enumeration = field.enumerations.find(
            (entry) => writableEnumeration(entry) && entry.name.toLowerCase() === valueText.toLowerCase()
        );
        if (enumeration) {
            if (enumeration.mask !== null)
                throw Object.assign(
                    new Error(`Pattern enumeration cannot be used as an exact write value: ${valueText}`),
                    {
                        code: "INVALID_PERIPHERAL_WRITE_VALUE"
                    }
                );
            value = enumeration.value;
        }
    }
    if (value === undefined) {
        try {
            value = integer(valueText, "peripheral write value", { bigint: true });
        } catch (error) {
            if (error.code !== "INVALID_SVD_VALUE") throw error;
            throw Object.assign(new Error(`Invalid peripheral write value: ${valueText}`), {
                code: "INVALID_PERIPHERAL_WRITE_VALUE",
                details: {
                    value: valueText,
                    ...(field
                        ? {
                              target: field.path,
                              allowedEnumerations: field.enumerations
                                  .filter((entry) => entry.mask === null)
                                  .map((entry) => entry.name)
                          }
                        : {})
                }
            });
        }
    }
    const max = (1n << BigInt(bits)) - 1n;
    if (value < 0n || value > max)
        throw Object.assign(new Error(`Peripheral write value is outside ${bits}-bit range`), {
            code: "INVALID_PERIPHERAL_WRITE_VALUE"
        });
    return value;
}

function jsonConstraint(value) {
    return value?.kind === "range"
        ? { ...value, minimum: value.minimum.toString(), maximum: value.maximum.toString() }
        : value;
}

class SvdPeripheralService {
    constructor(options = {}) {
        this.loadBoundSvd = options.loadBoundSvd;
        this.debugBridge = options.debugBridge;
        this.authorization = options.authorization;
        this.accessProvider = options.accessProvider;
        this.transport = null;
        this.cache = new Map();
        this.parser = options.workerPath
            ? new (require("./svdModelService").SvdModelService)({ workerPath: options.workerPath })
            : null;
    }

    async model() {
        const bound = await this.loadBoundSvd();
        if (!bound?.path)
            throw Object.assign(new Error("No SVD is configured for this workspace"), { code: "SVD_NOT_CONFIGURED" });
        const buffer =
            bound.buffer ||
            (await fs.promises.readFile(bound.path).catch((error) => {
                throw Object.assign(new Error(`Cannot read configured SVD: ${bound.path}`), {
                    code: "SVD_READ_FAILED",
                    details: { cause: error.message }
                });
            }));
        const sha256 = bound.sha256 || crypto.createHash("sha256").update(buffer).digest("hex");
        const key = JSON.stringify([sha256, bound.path]);
        if (!this.cache.has(key))
            this.cache.set(
                key,
                this.parser ? await this.parser.parse(buffer, bound.path, sha256) : parseSvd(buffer, bound.path)
            );
        while (this.cache.size > 4) this.cache.delete(this.cache.keys().next().value);
        return this.cache.get(key);
    }

    dispose() {
        this.parser?.dispose();
        this.cache.clear();
    }

    async list(params = {}) {
        const model = await this.model();
        const query = String(params.query || "")
            .trim()
            .toLowerCase();
        const peripheralFilter = String(params.peripheral || "")
            .trim()
            .toLowerCase();
        const paged = params.start !== undefined || params.count !== undefined;
        const { start = 0, count = 50, includeFields = true } = params;
        if (
            !Number.isSafeInteger(start) ||
            start < 0 ||
            !Number.isInteger(count) ||
            count < 1 ||
            count > 200 ||
            typeof includeFields !== "boolean"
        )
            throw Object.assign(new Error("Invalid SVD register page"), { code: "INVALID_PARAMS" });
        let total = 0;
        const peripherals = model.peripherals
            .map((peripheral) => ({
                ...peripheral,
                registers: peripheral.registers
                    .filter((register) => {
                        if (peripheralFilter && peripheral.name.toLowerCase() !== peripheralFilter) return false;
                        if (!query) return true;
                        return [
                            peripheral.name,
                            register.path,
                            register.description,
                            ...register.fields.map((field) => field.path)
                        ].some((value) =>
                            String(value || "")
                                .toLowerCase()
                                .includes(query)
                        );
                    })
                    .filter(() => {
                        const index = total++;
                        return !paged || (index >= start && index < start + count);
                    })
                    .map((register) => ({
                        ...register,
                        writeConstraint: jsonConstraint(register.writeConstraint),
                        resetValue:
                            register.resetValue === undefined ? undefined : hex(register.resetValue, register.size),
                        resetMask:
                            register.resetMask === undefined ? undefined : hex(register.resetMask, register.size),
                        fields: !includeFields
                            ? undefined
                            : register.fields.map((field) => ({
                                  ...field,
                                  writeConstraint: jsonConstraint(field.writeConstraint),
                                  enumerations: field.enumerations.map((entry) => ({
                                      ...entry,
                                      value: hex(entry.value, field.bitWidth),
                                      mask: entry.mask === null ? undefined : hex(entry.mask, field.bitWidth)
                                  }))
                              }))
                    }))
            }))
            .filter((peripheral) => peripheral.registers.length || (!paged && !query && !peripheralFilter));
        const page = { svd: model.svd, peripherals };
        if (!paged) return page;
        return fitPage(
            { ...page, start, total, ...(start + count < total ? { nextStart: start + count } : {}) },
            "peripherals",
            start,
            true
        );
    }

    async _withAccess(method, args, write = false) {
        const generation = this.accessProvider.status().generation;
        const requested = method === "readForView" ? args[1] : args[0]?.accessGeneration;
        if (requested !== undefined && requested !== generation)
            throw Object.assign(new Error("Peripheral request target changed"), { code: "DEBUG_STATE_CHANGED" });
        const model = await this.model();
        const params = args[0] || {};
        const targets = method === "readForView" ? params : write ? array(params.writes) : array(params.targets);
        if (!Array.isArray(targets) || !targets.length || targets.length > 64)
            throw Object.assign(new Error("Provide 1–64 peripheral targets"), { code: "NO_PERIPHERAL_TARGETS" });
        const invalidTargets = [];
        for (const input of targets) {
            let resolved;
            try {
                resolved = resolveTarget(model, write ? input?.target : input);
                if (method === "readForView") {
                    assertReadable(resolved.register);
                    if (resolved.field?.access === "write-only") continue;
                }
            } catch (error) {
                if (method === "readForView") continue;
                if (error.code !== "SVD_TARGET_NOT_FOUND") throw error;
                invalidTargets.push(String(write ? input?.target : input));
                continue;
            }
            const { register, field } = resolved;
            if (write) {
                assertWritable(register, field);
                parseWriteValue(input?.value, field, field?.bitWidth || register.size);
            } else {
                if (field?.access === "write-only")
                    throw Object.assign(new Error("Peripheral field is write-only"), {
                        code: "PERIPHERAL_READ_NOT_ALLOWED"
                    });
                assertReadable(register);
            }
        }
        if (invalidTargets.length)
            throw Object.assign(new Error("SVD targets were not found: " + invalidTargets.join(", ")), {
                code: "SVD_TARGET_NOT_FOUND",
                details: { target: invalidTargets[0], invalidTargets }
            });
        return this.accessProvider.withAccess(
            async (transport) => {
                const scoped = Object.create(this);
                scoped.accessProvider = null;
                const checkModel = async () => {
                    transport.guard();
                    const current = await this.model();
                    if (current.svd.sha256 !== model.svd.sha256 || current.svd.path !== model.svd.path)
                        throw Object.assign(new Error("SVD changed during peripheral access"), {
                            code: "DEBUG_STATE_CHANGED"
                        });
                    transport.guard();
                };
                scoped.model = async () => model;
                scoped.transport = {
                    ...transport,
                    read: async (...params) => {
                        await checkModel();
                        const result = await transport.read(...params);
                        await checkModel();
                        return result;
                    },
                    ...(typeof transport.readGroups === "function"
                        ? {
                              readGroups: async (...params) => {
                                  await checkModel();
                                  const result = await transport.readGroups(...params);
                                  await checkModel();
                                  return result;
                              }
                          }
                        : {}),
                    // An SVD change after a write is caught before the next item or reported beside the result.
                    write: async (...params) => {
                        await checkModel();
                        return transport.write(...params);
                    }
                };
                const result = await scoped[method](...args);
                try {
                    transport.guard();
                    if ((await this.model()).svd.sha256 !== model.svd.sha256)
                        throw Object.assign(new Error("SVD changed during peripheral access"), {
                            code: "DEBUG_STATE_CHANGED"
                        });
                    transport.guard();
                } catch (error) {
                    // Completed writes stay completed; the later change is reported beside them.
                    if (!(write && result?.results)) throw error;
                    return {
                        ...result,
                        stateChangedAfterWrite: {
                            code: error.code || "DEBUG_STATE_CHANGED",
                            message: String(error.message || error)
                        }
                    };
                }
                return result;
            },
            write,
            generation
        );
    }

    _readBytes(address, count, width, endian) {
        return this.transport
            ? this.transport.read(address, count, width, endian)
            : this.debugBridge.readPausedMemory(address, count);
    }

    _guard(write = false) {
        const inspection = this.debugBridge.inspectionEpoch;
        const checkInspection = () => {
            if (!write && !this.transport?.live && inspection !== this.debugBridge.inspectionEpoch)
                throw Object.assign(new Error("Peripheral inspection context changed"), {
                    code: "DEBUG_STATE_CHANGED"
                });
        };
        if (this.transport) {
            this.transport.guard();
            return () => {
                this.transport.guard();
                checkInspection();
            };
        }
        this.debugBridge.assertPausedAccess({ write });
        const session = this.debugBridge.activeSession;
        const before = this.debugBridge.agentStatus();
        return () => {
            this.debugBridge.assertPausedAccess({ write });
            checkInspection();
            const current = this.debugBridge.agentStatus();
            if (
                session !== this.debugBridge.activeSession ||
                before.epoch !== current.epoch ||
                before.session?.id !== current.session?.id
            )
                throw Object.assign(new Error("Peripheral transaction target changed"), {
                    code: "DEBUG_STATE_CHANGED"
                });
        };
    }

    async _readRegister(model, register, guard = this._guard()) {
        guard();
        assertReadable(register);
        const bytes = await this._readBytes(register.address, register.bytes, register.bytes, model.svd.endian);
        guard();
        if (bytes.length !== register.bytes) throw new Error("Incomplete peripheral register read");
        const value = decodeInteger(bytes, model.svd.endian);
        return {
            path: register.path,
            address: register.addressText,
            size: register.size,
            access: register.access,
            value: hex(value, register.size),
            valueText: value.toString(10),
            fields: register.fields.map((field) => decodedField(value, field)),
            _value: value,
            _bytes: bytes
        };
    }

    async _readRegisters(model, registers, guard = this._guard(), tolerateErrors = false) {
        const ordered = [...new Map(registers.map((register) => [register.path, register])).values()].sort(
            (left, right) => left.address - right.address
        );
        const values = new Map();
        for (const register of ordered) assertReadable(register);
        const groups = [];
        for (let index = 0; index < ordered.length;) {
            const group = [ordered[index++]];
            while (index < ordered.length) {
                const previous = group[group.length - 1];
                const next = ordered[index];
                const contiguous = next.address === previous.address + previous.bytes;
                const withinLimit = next.address + next.bytes - group[0].address <= 4096;
                // Paused DAP readMemory does not preserve narrow 8/16-bit bus widths when merged.
                const narrowPausedDap = !this.transport && previous.bytes < 4;
                if (
                    narrowPausedDap ||
                    !contiguous ||
                    !withinLimit ||
                    next.bytes !== previous.bytes ||
                    next.address % next.bytes !== 0 ||
                    next.path.split(".")[0] !== previous.path.split(".")[0]
                )
                    break;
                group.push(next);
                index++;
            }
            const expected = group[group.length - 1].address + group[group.length - 1].bytes - group[0].address;
            groups.push({ group, address: group[0].address, count: expected, width: group[0].bytes });
        }
        const decodeGroup = (group, bytes) => {
            for (const register of group) {
                const offset = register.address - group[0].address;
                const slice = bytes.subarray(offset, offset + register.bytes);
                const value = decodeInteger(slice, model.svd.endian);
                values.set(register.path, {
                    path: register.path,
                    address: register.addressText,
                    size: register.size,
                    access: register.access,
                    value: hex(value, register.size),
                    valueText: value.toString(10),
                    fields: register.fields.map((field) => decodedField(value, field)),
                    _value: value,
                    _bytes: slice
                });
            }
        };
        if (groups.length > 1 && typeof this.transport?.readGroups === "function") {
            guard();
            try {
                const groupBytes = await this.transport.readGroups(
                    groups.map(({ address, count, width }) => ({ address, count, width })),
                    model.svd.endian
                );
                guard();
                if (
                    !Array.isArray(groupBytes) ||
                    groupBytes.length !== groups.length ||
                    groupBytes.some((bytes, idx) => !bytes || bytes.length !== groups[idx].count)
                )
                    throw new Error("Incomplete peripheral register read");
                for (let idx = 0; idx < groups.length; idx++) {
                    decodeGroup(groups[idx].group, groupBytes[idx]);
                }
                return values;
            } catch (error) {
                guard();
                if (!tolerateErrors) throw error;
            }
        }
        for (const { group, address, count, width } of groups) {
            guard();
            let bytes;
            try {
                bytes = await this._readBytes(address, count, width, model.svd.endian);
                guard();
                if (bytes.length !== count) throw new Error("Incomplete peripheral register read");
            } catch (error) {
                guard();
                if (!tolerateErrors) throw error;
                for (const register of group) {
                    try {
                        if (group.length === 1) throw error;
                        values.set(register.path, await this._readRegister(model, register, guard));
                    } catch (failure) {
                        guard();
                        values.set(register.path, {
                            path: register.path,
                            error: failure.message,
                            code: failure.code || "PERIPHERAL_READ_FAILED"
                        });
                    }
                }
                continue;
            }
            decodeGroup(group, bytes);
        }
        return values;
    }

    _readContext() {
        const session = this.debugBridge.agentStatus();
        if (session.state !== "paused" || !session.session?.id) return { session };
        return {
            session,
            sessionId: session.session.id,
            stopEpoch: session.epoch,
            inspectionEpoch: this.debugBridge.inspectionEpoch || 0
        };
    }

    async readForView(targets, generation) {
        if (this.accessProvider) return this._withAccess("readForView", [targets, generation]);
        const model = await this.model();
        const guard = this._guard();
        const cached = new Map();
        const targetRegisters = new Map();
        const registers = [];
        const errors = new Map();
        const requested = [...new Set(targets)];
        for (const target of requested) {
            guard();
            try {
                const { register, field } = resolveTarget(model, target);
                if (field?.access === "write-only")
                    throw Object.assign(new Error(`Field is write-only: ${field.path}`), {
                        code: "PERIPHERAL_READ_NOT_ALLOWED"
                    });
                assertReadable(register);
                if (!cached.has(register.path)) {
                    cached.set(register.path, register);
                    registers.push(register);
                }
                targetRegisters.set(target, register);
            } catch (error) {
                guard();
                if (
                    [
                        "TARGET_NOT_PAUSED",
                        "DEBUG_STATE_CHANGED",
                        "DEBUG_SESSION_NOT_ACTIVE",
                        "DEBUG_SESSION_CONFLICT"
                    ].includes(error.code)
                )
                    throw error;
                errors.set(target, {
                    path: target,
                    error: error.message,
                    code: error.code || "PERIPHERAL_READ_FAILED"
                });
            }
            guard();
        }
        const values = await this._readRegisters(model, registers, guard, true);
        guard();
        const output = targets.map((target) => {
            if (errors.has(target)) return errors.get(target);
            const register = targetRegisters.get(target);
            const value = values.get(register.path);
            delete value._value;
            delete value._bytes;
            return value;
        });
        return { ...this._readContext(), registers: output };
    }

    async read(params = {}) {
        if (params.includeFields !== undefined && typeof params.includeFields !== "boolean")
            throw Object.assign(new Error("includeFields must be boolean"), { code: "INVALID_PARAMS" });
        if (params.partial === true) {
            if (
                !Array.isArray(params.targets) ||
                !params.targets.length ||
                params.targets.length > 64 ||
                params.targets.some((t) => typeof t !== "string" || !t.trim())
            )
                throw Object.assign(new Error("Choose 1..64 SVD targets"), { code: "INVALID_PARAMS" });
            const result = await this.readForView(params.targets, params.accessGeneration);
            if (params.includeFields === false) for (const row of result.registers) delete row.fields;
            const failedIndices = [];
            for (let index = 0; index < result.registers.length; index++) {
                if (result.registers[index]?.error) failedIndices.push(index);
            }
            const failed = failedIndices.length;
            const succeeded = result.registers.length - failed;
            return {
                ...result,
                partial: failed > 0,
                status: failed === 0 ? "ok" : succeeded > 0 ? "partial" : "error",
                succeeded,
                failed,
                ...(failed > 0 ? { failedIndices } : {})
            };
        }
        if (this.accessProvider) return this._withAccess("read", [params]);
        const model = await this.model();
        const guard = this._guard();
        const resolvedTargets = [];
        const invalidTargets = [];
        for (const target of array(params.targets)) {
            try {
                resolvedTargets.push(resolveTarget(model, target));
            } catch (error) {
                if (error.code !== "SVD_TARGET_NOT_FOUND") throw error;
                invalidTargets.push(String(target || "").trim());
            }
        }
        if (invalidTargets.length)
            throw Object.assign(new Error(`SVD targets were not found: ${invalidTargets.join(", ")}`), {
                code: "SVD_TARGET_NOT_FOUND",
                details: { target: invalidTargets[0], invalidTargets }
            });
        const unique = new Map();
        for (const resolved of resolvedTargets) {
            if (resolved.field?.access === "write-only")
                throw Object.assign(new Error(`Field is write-only: ${resolved.field.path}`), {
                    code: "PERIPHERAL_READ_NOT_ALLOWED"
                });
            unique.set(resolved.register.path, resolved.register);
        }
        if (!unique.size)
            throw Object.assign(new Error("No peripheral targets supplied"), { code: "NO_PERIPHERAL_TARGETS" });
        const values = await this._readRegisters(model, [...unique.values()], guard);
        guard();
        const registers = [];
        for (const register of unique.values()) {
            const decoded = values.get(register.path);
            delete decoded._value;
            delete decoded._bytes;
            if (params.includeFields === false) delete decoded.fields;
            registers.push(decoded);
        }
        return { svd: model.svd, ...this._readContext(), registers };
    }

    async _writePlan(model, writes, guard = this._guard(true)) {
        guard();
        const grouped = new Map();
        const seenTargets = new Set();
        for (const input of array(writes)) {
            const target = String(input?.target || "").trim();
            const resolved = resolveTarget(model, target);
            assertWritable(resolved.register, resolved.field);
            const normalizedTarget = (resolved.field?.path || resolved.register.path).toLowerCase();
            if (seenTargets.has(normalizedTarget))
                throw Object.assign(new Error(`Peripheral target was requested more than once: ${target}`), {
                    code: "DUPLICATE_PERIPHERAL_WRITE"
                });
            seenTargets.add(normalizedTarget);
            const key = resolved.register.path;
            if (!grouped.has(key)) grouped.set(key, { register: resolved.register, changes: [] });
            grouped.get(key).changes.push({ target, field: resolved.field, raw: input?.value });
        }
        if (!grouped.size)
            throw Object.assign(new Error("No peripheral writes supplied"), { code: "NO_PERIPHERAL_WRITES" });
        const items = [];
        for (const { register, changes } of grouped.values()) {
            const snapshot = await this._readRegister(model, register, guard);
            let written = snapshot._value;
            let writtenMask = 0n;
            const requested = [];
            for (const change of changes) {
                if (!change.field) {
                    if (changes.length !== 1)
                        throw Object.assign(
                            new Error(`A whole-register write cannot be combined with field writes: ${register.path}`),
                            {
                                code: "DUPLICATE_PERIPHERAL_WRITE"
                            }
                        );
                    written = parseWriteValue(change.raw, null, register.size);
                } else {
                    const value = parseWriteValue(change.raw, change.field, change.field.bitWidth);
                    const shift = BigInt(change.field.bitOffset);
                    const mask = ((1n << BigInt(change.field.bitWidth)) - 1n) << shift;
                    if ((writtenMask & mask) !== 0n)
                        throw Object.assign(
                            new Error(`Overlapping peripheral field writes in ${register.path}: ${change.target}`),
                            { code: "DUPLICATE_PERIPHERAL_WRITE" }
                        );
                    writtenMask |= mask;
                    written = (written & ~mask) | (value << shift);
                }
                requested.push({ target: change.target, value: String(change.raw) });
            }
            assertRegisterConstraints(register, written, snapshot._value);
            items.push({
                target: requested.map((entry) => entry.target).join(","),
                register: register.path,
                address: register.addressText,
                addressNumber: register.address,
                size: register.size,
                access: register.access,
                previous: snapshot.value,
                requested,
                written: hex(written, register.size),
                bytes: encodeInteger(written, register.bytes, model.svd.endian)
            });
        }
        return {
            svd: model.svd,
            session: this.debugBridge.agentStatus(),
            ...(this.transport
                ? { connection: this.transport.connection, accessMode: this.transport.access.mode }
                : {}),
            items
        };
    }

    write(params = {}) {
        const pending = (this.writeQueue || Promise.resolve()).then(() => this._write(params));
        this.writeQueue = pending.catch(() => {});
        return pending;
    }

    writeFromUi(params = {}) {
        const pending = (this.writeQueue || Promise.resolve()).then(() => this._write(params, true));
        this.writeQueue = pending.catch(() => {});
        return pending;
    }

    async _write(params, fromUi = false) {
        if (this.accessProvider) return this._withAccess("_write", [params, fromUi], true);
        let model, guard, plan;
        try {
            model = await this.model();
            guard = this._guard(true);
            plan = await this._writePlan(model, params.writes, guard);
            guard();
        } catch (error) {
            if (error && typeof error === "object" && !error.stage) error.stage = "plan";
            throw error;
        }
        let permissionMode = fromUi ? "direct-ui" : "once";
        if (!fromUi) {
            try {
                if (!params.confirmationId) {
                    const permission = this.authorization.request(plan);
                    if (permission.confirmationRequired) return permission;
                }
                permissionMode = this.authorization.authorize(plan, params.confirmationId).mode;
            } catch (error) {
                if (error && typeof error === "object" && !error.stage) error.stage = "authorize";
                throw error;
            }
        }
        const results = [];
        let attempted = null;
        let acknowledged = false;
        try {
            for (const item of plan.items) {
                acknowledged = false;
                guard();
                attempted = item.register;
                const register = model.registersByPath.get(item.register.toLowerCase());
                const response = this.transport
                    ? await this.transport.write(
                          item.addressNumber,
                          item.bytes,
                          encodeInteger(BigInt(item.previous), register.bytes, model.svd.endian),
                          model.svd.endian
                      )
                    : await this.debugBridge.writePausedMemory(item.addressNumber, item.bytes);
                acknowledged = true;
                if (!this.transport) guard();
                const readBack = this.transport
                    ? {
                          value: response.readBack
                              ? hex(decodeInteger(response.readBack, model.svd.endian), register.size)
                              : null
                      }
                    : await this._readRegister(model, register, guard);
                const verified = readBack.value === item.written;
                if (!verified && !this.transport?.live)
                    throw Object.assign(new Error(`Peripheral write read-back mismatch for ${item.register}`), {
                        code: "PERIPHERAL_WRITE_VERIFY_FAILED",
                        stage: "verify",
                        details: { expected: item.written, readBack: readBack.value }
                    });
                results.push({
                    target: item.target,
                    register: item.register,
                    address: item.address,
                    previous: item.previous,
                    written: item.written,
                    readBack: readBack.value,
                    verified,
                    verification: verified ? "matched" : readBack.value === null ? "unavailable" : "different",
                    ...(response?.readBackError ? { diagnostic: response.readBackError } : {})
                });
            }
        } catch (error) {
            if (error && typeof error === "object" && !error.stage) error.stage = "execute";
            error.details = {
                ...error.details,
                completed: results,
                attempted,
                writeAcknowledged: error.details?.writeAcknowledged ?? acknowledged,
                resultUnknown: error.details?.resultUnknown ?? (attempted !== null && !acknowledged)
            };
            error.retryable = false;
            throw error;
        }
        return {
            svd: model.svd,
            session: this.debugBridge.agentStatus(),
            permission: { mode: permissionMode },
            results
        };
    }
}

module.exports = {
    SvdPeripheralService,
    parseSvd,
    resolveTarget,
    decodeInteger,
    encodeInteger,
    fieldValue,
    hex,
    integer,
    assertReadable,
    assertWritable
};
