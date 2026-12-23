"use strict";
// Preserve unrelated settings and comments; targeted YAML edits also retain other plugins' exact source text.
const jsonc = require("jsonc-parser");
const toml = require("toml-eslint-parser");
const YAML = require("yaml");
const { isDeepStrictEqual } = require("util");
const { CLIENTS, SERVER_NAME } = require("./mcpClientConfig");

// Older releases wrote this binding into user-level configuration, which sent every project to one window. Merging
// removes it, and the entry reads as outdated until then.
const STALE_BINDING = "EMBERPROBE_WORKSPACE";
const ELECTRON_NODE_ENV = "ELECTRON_RUN_AS_NODE";
const PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const TOML_CLIENTS = new Set(["codex", "grokbuild"]);
const DEFAULT_CLEAR_KEYS = Object.freeze(["url", "httpUrl", "headers", "http_headers"]);
const JSON_CLIENTS = Object.freeze({
    claude: { path: ["mcpServers"], envKey: "env", lenient: false, normalizeExistingType: true },
    gemini: { path: ["mcpServers"], envKey: "env", lenient: false, normalizeExistingType: true },
    cursor: { path: ["mcpServers"], envKey: "env", lenient: true, normalizeExistingType: true },
    antigravity: {
        path: ["mcpServers"],
        envKey: "env",
        lenient: false,
        clearKeys: [...DEFAULT_CLEAR_KEYS, "serverUrl"],
        enableExistingDisabled: true,
        normalizeExistingType: true
    },
    opencode: { path: ["mcp"], envKey: "environment", lenient: true },
    copilotCli: { path: ["mcpServers"], envKey: "env", lenient: true, preserveIfPresent: ["tools"] },
    kimi: {
        path: ["mcpServers"],
        envKey: "env",
        lenient: false,
        clearKeys: [...DEFAULT_CLEAR_KEYS, "type", "transport"]
    },
    mcode: { path: ["mcpServers"], envKey: "env", lenient: false },
    workbuddy: {
        path: ["mcpServers"],
        envKey: "env",
        lenient: true,
        clearDisabled: true,
        protectConnector: true,
        normalizeExistingType: true
    },
    codebuddy: {
        path: ["mcpServers"],
        envKey: "env",
        lenient: true,
        allowNullServers: true,
        enableClearLists: ["disabledMcpServers"],
        disabledLists: ["disabledMcpServers"]
    },
    pi: { path: ["mcpServers"], envKey: "env", lenient: false },
    omp: {
        path: ["mcpServers"],
        envKey: "env",
        lenient: false,
        enableClearLists: ["disabledServers", "enabledServers"],
        removeClearLists: ["disabledServers", "enabledServers"],
        disabledLists: ["disabledServers"]
    },
    zcode: { path: ["mcp", "servers"], envKey: "env", lenient: false },
    qoder: { path: ["mcpServers"], envKey: "env", lenient: true, clearKeys: [...DEFAULT_CLEAR_KEYS, "transport"] }
});

function invalid(format) {
    // Parser messages may contain user configuration (including credentials); never surface them in notifications.
    return new Error(`Invalid or unsupported ${format} MCP configuration`);
}

function assertObject(value, format) {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid(format);
}

function jsonOptions(client) {
    const options = JSON_CLIENTS[client];
    if (!options) throw new Error(`No configuration file adapter for MCP client: ${client}`);
    return options;
}

function jsonTree(text, client) {
    const { lenient } = jsonOptions(client);
    const errors = [];
    const tree = jsonc.parseTree(text && text.trim() ? text : "{}", errors, {
        allowTrailingComma: lenient,
        disallowComments: !lenient
    });
    if (errors.length || tree?.type !== "object") throw invalid("JSON");
    const visit = (node) => {
        if (node.type === "object") {
            const keys = node.children.map((property) => property.children[0].value);
            if (new Set(keys).size !== keys.length) throw invalid("JSON");
        }
        for (const child of node.children || []) visit(child);
    };
    visit(tree);
    return tree;
}

function jsonValueAt(object, keys) {
    let current = object;
    for (const key of keys) current = current?.[key];
    return current;
}

function validateJsonContainers(tree, serverPath, allowNullServers) {
    for (let depth = 1; depth <= serverPath.length; depth++) {
        const node = jsonc.findNodeAtLocation(tree, serverPath.slice(0, depth));
        if (!node) continue;
        if (depth === serverPath.length && allowNullServers && node.type === "null") continue;
        if (node.type !== "object") throw invalid("JSON");
    }
}

function removeFromJsonList(text, client, listKey, formattingOptions) {
    const node = jsonc.findNodeAtLocation(jsonTree(text, client), [listKey]);
    if (!node) return text;
    if (node.type !== "array") throw invalid("JSON");
    const indices = [];
    for (let index = 0; index < (node.children || []).length; index++) {
        if (jsonc.getNodeValue(node.children[index]) === SERVER_NAME) indices.push(index);
    }
    let next = text;
    for (let index = indices.length - 1; index >= 0; index--) {
        next = jsonc.applyEdits(next, jsonc.modify(next, [listKey, indices[index]], undefined, { formattingOptions }));
    }
    return next;
}

function assertNotWorkBuddyConnector(entry) {
    if (entry?.type === "object" && jsonc.getNodeValue(entry)?.managedBy === "connector") {
        throw new Error("WorkBuddy connector manages EmberProbe; edit it in WorkBuddy Connectors");
    }
}

function editJson(text, client, snippet) {
    const options = jsonOptions(client);
    const { path: serverPath, envKey } = options;
    let next = text.trim() ? text : "{}";
    const formattingOptions = { insertSpaces: true, tabSize: 4, eol: text.includes("\r\n") ? "\r\n" : "\n" };
    const tree = jsonTree(next, client);
    validateJsonContainers(tree, serverPath, options.allowNullServers);
    const location = [...serverPath, SERVER_NAME];
    const entry = jsonc.findNodeAtLocation(tree, location);
    if (entry && entry.type !== "object") throw invalid("JSON");
    if (options.protectConnector) assertNotWorkBuddyConnector(entry);
    const desired = jsonValueAt(JSON.parse(snippet), location);
    const environment = jsonc.findNodeAtLocation(tree, [...location, envKey]);
    if (environment && environment.type !== "object") throw invalid("JSON");
    if (options.allowNullServers && jsonc.findNodeAtLocation(tree, serverPath)?.type === "null") {
        next = jsonc.applyEdits(next, jsonc.modify(next, serverPath, {}, { formattingOptions }));
    }
    const set = (keys, value) => {
        if (value === undefined && !jsonc.findNodeAtLocation(jsonTree(next, client), [...location, ...keys])) return;
        next = jsonc.applyEdits(next, jsonc.modify(next, [...location, ...keys], value, { formattingOptions }));
    };
    for (const key of options.clearKeys || DEFAULT_CLEAR_KEYS) set([key], undefined);
    if (options.normalizeExistingType && jsonc.findNodeAtLocation(tree, [...location, "type"])) set(["type"], "stdio");
    if (options.clearDisabled && jsonc.findNodeAtLocation(tree, [...location, "disabled"]))
        set(["disabled"], undefined);
    if (options.enableExistingDisabled) {
        const disabled = jsonc.findNodeAtLocation(tree, [...location, "disabled"]);
        if (disabled && jsonc.getNodeValue(disabled) === true) set(["disabled"], false);
    }
    const preserve = new Set(options.preserveIfPresent || []);
    for (const [key, value] of Object.entries(desired)) {
        if (preserve.has(key) && jsonc.findNodeAtLocation(tree, [...location, key])) continue;
        if (key === envKey) {
            for (const [name, item] of Object.entries(value)) set([envKey, name], item);
        } else set([key], value);
    }
    const currentTree = jsonTree(next, client);
    const hadStaleEnv =
        !!jsonc.findNodeAtLocation(currentTree, [...location, envKey, STALE_BINDING]) ||
        (!desired[envKey]?.[ELECTRON_NODE_ENV] &&
            !!jsonc.findNodeAtLocation(currentTree, [...location, envKey, ELECTRON_NODE_ENV]));
    set([envKey, STALE_BINDING], undefined);
    if (!desired[envKey]?.[ELECTRON_NODE_ENV]) set([envKey, ELECTRON_NODE_ENV], undefined);
    if (hadStaleEnv && !desired[envKey]) {
        const remainingEnv = jsonc.findNodeAtLocation(jsonTree(next, client), [...location, envKey]);
        if (remainingEnv && !remainingEnv.children?.length) {
            const rawEnv = next.slice(remainingEnv.offset, remainingEnv.offset + remainingEnv.length);
            if (!/\/\/|\/\*/.test(rawEnv)) set([envKey], undefined);
        }
    }
    for (const listKey of options.enableClearLists || []) {
        next = removeFromJsonList(next, client, listKey, formattingOptions);
    }
    jsonTree(next, client);
    return next;
}

function removeJson(text, client) {
    if (!text.trim()) return text;
    const options = jsonOptions(client);
    const formattingOptions = { insertSpaces: true, tabSize: 4, eol: text.includes("\r\n") ? "\r\n" : "\n" };
    const tree = jsonTree(text, client);
    validateJsonContainers(tree, options.path, options.allowNullServers);
    const location = [...options.path, SERVER_NAME];
    const entry = jsonc.findNodeAtLocation(tree, location);
    if (options.protectConnector) assertNotWorkBuddyConnector(entry);
    let next = entry ? jsonc.applyEdits(text, jsonc.modify(text, location, undefined, { formattingOptions })) : text;
    for (const listKey of options.removeClearLists || []) {
        next = removeFromJsonList(next, client, listKey, formattingOptions);
    }
    jsonTree(next, client);
    return next;
}

function parseToml(text) {
    try {
        const ast = toml.parseForESLint(text).ast;
        // The parser's static-value helper uses ordinary objects. Refuse prototype keys before invoking it, including
        // keys inside arrays/inline tables; no user-owned configuration may mutate shared JavaScript prototypes.
        toml.traverseNodes(ast, {
            enterNode(node) {
                if (
                    node.type === "TOMLKey" &&
                    keyParts(node).some((key) => ["__proto__", "constructor", "prototype"].includes(key))
                )
                    throw invalid("TOML");
            },
            leaveNode() {}
        });
        return ast;
    } catch {
        throw invalid("TOML");
    }
}

function tomlValue(value) {
    if (Array.isArray(value)) return `[${value.map(tomlValue).join(", ")}]`;
    return JSON.stringify(value).replace(/\u007f/g, "\\u007f");
}

function keyParts(key) {
    return key.keys.map((part) => (part.type === "TOMLBare" ? part.name : part.value));
}

function startsWith(keys, prefix) {
    return prefix.every((key, index) => key === keys[index]);
}

function tomlAssignments(ast) {
    const assignments = [];
    const tables = [];
    const walk = (body, prefix, parent) => {
        for (const node of body) {
            if (node.type === "TOMLTable") {
                tables.push(node);
                walk(node.body, node.resolvedKey, node);
            } else {
                const keys = [...prefix, ...keyParts(node.key)];
                assignments.push({ node, keys, parent });
                if (node.value.type === "TOMLInlineTable") walk(node.value.body, keys, node.value);
            }
        }
    };
    walk(ast.body[0].body, [], ast.body[0]);
    return { assignments, tables };
}

function setToml(text, keys, value) {
    const { assignments, tables } = tomlAssignments(parseToml(text));
    const exact = assignments.find((entry) => isDeepStrictEqual(entry.keys, keys));
    if (exact) {
        if (value !== undefined) {
            const current = toml.getStaticTOMLValue(exact.node.value);
            if (isDeepStrictEqual(current, value)) return text;
            const [start, end] = exact.node.value.range;
            return text.slice(0, start) + tomlValue(value) + text.slice(end);
        }
        let [start, end] = exact.node.range;
        if (exact.parent.type === "TOMLInlineTable") {
            const index = exact.parent.body.indexOf(exact.node);
            if (index < exact.parent.body.length - 1) end = exact.parent.body[index + 1].range[0];
            else if (index > 0) start = exact.parent.body[index - 1].range[1];
        } else if (start === 0 || text[start - 1] === "\n") {
            const lineRest = /^[ \t]*\r?\n/.exec(text.slice(end));
            if (lineRest) end += lineRest[0].length;
        }
        return text.slice(0, start) + text.slice(end);
    }
    if (value === undefined) return text;
    const ancestor = assignments
        .filter((entry) => startsWith(keys, entry.keys))
        .sort((a, b) => b.keys.length - a.keys.length)[0];
    const suffix = (prefix) => keys.slice(prefix.length).map(tomlValue).join(".");
    if (ancestor) {
        if (ancestor.node.value.type !== "TOMLInlineTable") throw invalid("TOML");
        const node = ancestor.node.value;
        const at = node.range[1] - 1;
        return (
            text.slice(0, at) +
            `${node.body.length ? ", " : ""}${suffix(ancestor.keys)} = ${tomlValue(value)}` +
            text.slice(at)
        );
    }
    const table = tables
        .filter((node) => startsWith(keys, node.resolvedKey))
        .sort((a, b) => b.resolvedKey.length - a.resolvedKey.length)[0];
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    if (table) {
        if (table.kind !== "standard") throw invalid("TOML");
        const lineEnd = text.indexOf("\n", table.key.range[1]);
        const at = lineEnd < 0 ? text.length : lineEnd + 1;
        const prefix = lineEnd < 0 ? eol : "";
        return text.slice(0, at) + `${prefix}${suffix(table.resolvedKey)} = ${tomlValue(value)}${eol}` + text.slice(at);
    }
    return `${suffix([])} = ${tomlValue(value)}${eol}${text}`;
}

function removeEmptyTomlEnv(text, root) {
    const ast = parseToml(text);
    const { assignments, tables } = tomlAssignments(ast);
    const envPath = [...root, "env"];
    const envTable = tables.find((table) => isDeepStrictEqual(table.resolvedKey, envPath));
    if (envTable && !envTable.body.length) {
        const hasChildTable = tables.some(
            (table) =>
                table !== envTable &&
                table.resolvedKey.length > envPath.length &&
                startsWith(table.resolvedKey, envPath)
        );
        const lineEnd = text.indexOf("\n", envTable.range[1]);
        const spanEnd = lineEnd < 0 ? text.length : lineEnd + 1;
        const hasComment = (ast.comments || []).some(
            (comment) => comment.range[0] >= envTable.range[0] && comment.range[1] <= spanEnd
        );
        if (!hasChildTable && !hasComment) {
            let [start, end] = envTable.range;
            const trailing = /^[ \t]*\r?\n/.exec(text.slice(end));
            if (trailing) end += trailing[0].length;
            const blankBefore = /(\r?\n)\1$/.exec(text.slice(0, start));
            if (blankBefore && (!text.slice(end).trim() || /^[ \t]*\[/.test(text.slice(end)))) {
                start -= blankBefore[1].length;
            }
            return text.slice(0, start) + text.slice(end);
        }
    }
    const inlineEnv = assignments.find(
        (entry) => isDeepStrictEqual(entry.keys, envPath) && entry.node.value.type === "TOMLInlineTable"
    );
    if (inlineEnv && !inlineEnv.node.value.body.length) return setToml(text, envPath, undefined);
    return text;
}

function removeTomlSubtree(text, prefix) {
    let next = text;
    for (;;) {
        const { assignments, tables } = tomlAssignments(parseToml(next));
        const table = tables.find((node) => startsWith(node.resolvedKey, prefix));
        if (table) {
            next = next.slice(0, table.range[0]) + next.slice(table.range[1]).replace(/^\r?\n/, "");
            continue;
        }
        const entry = assignments.find((item) => startsWith(item.keys, prefix));
        if (!entry) return next;
        next = setToml(next, entry.keys, undefined);
    }
}

function editToml(text, snippet) {
    const ast = parseToml(text);
    const config = toml.getStaticTOMLValue(ast);
    if (config.mcp_servers !== undefined) assertObject(config.mcp_servers, "TOML");
    const current = config.mcp_servers?.[SERVER_NAME];
    if (current !== undefined) {
        assertObject(current, "TOML");
        if (current.env !== undefined) assertObject(current.env, "TOML");
    }
    const desired = toml.getStaticTOMLValue(parseToml(snippet)).mcp_servers[SERVER_NAME];
    if (current === undefined) {
        const appended = text + (text && !text.endsWith("\n") ? "\n" : "") + snippet;
        try {
            parseToml(appended);
            return appended;
        } catch {
            // An inline mcp_servers table cannot be reopened; edit its members in place below.
        }
    }
    let next = text;
    const root = ["mcp_servers", SERVER_NAME];
    for (const field of ["url", "type", "headers", "http_headers"]) next = removeTomlSubtree(next, [...root, field]);
    for (const [key, value] of Object.entries(desired)) {
        if (key === "env") {
            for (const [name, item] of Object.entries(value)) next = setToml(next, [...root, key, name], item);
        } else next = setToml(next, [...root, key], value);
    }
    let removedEnvKey = false;
    for (const key of [STALE_BINDING, ...(!desired.env?.[ELECTRON_NODE_ENV] ? [ELECTRON_NODE_ENV] : [])]) {
        const updated = setToml(next, [...root, "env", key], undefined);
        if (updated !== next) {
            removedEnvKey = true;
            next = updated;
        }
    }
    if (removedEnvKey && !desired.env) next = removeEmptyTomlEnv(next, root);
    parseToml(next);
    return next;
}

function removeToml(text) {
    return removeTomlSubtree(text, ["mcp_servers", SERVER_NAME]);
}

function yamlTargets(text) {
    const document = YAML.parseDocument(text, { keepSourceTokens: true, logLevel: "silent" });
    if (document.errors.length || (document.contents && !YAML.isSeq(document.contents))) throw invalid("DSH YAML");
    const targets = [];
    const ids = [];
    const inspect = (node) => {
        if (!YAML.isMap(node)) throw invalid("DSH YAML");
        const id = node.get("id");
        if (id) ids.push(id);
        const config = node.get("config", true);
        const matches = YAML.isMap(config) && config.get("serverName") === SERVER_NAME;
        if (id === "mcp-emberprobe" || matches) {
            if (node.get("name") !== "@deepseek-ai/dsh-mcp-client" || !matches) throw invalid("DSH YAML");
            targets.push(node);
        }
        return node;
    };
    const sequence = YAML.isSeq(document.contents) ? document.contents : null;
    for (const node of sequence?.items || []) {
        const map = inspect(node);
        const insert = map.get("insert", true);
        if (insert) {
            if (!YAML.isSeq(insert)) throw invalid("DSH YAML");
            for (const item of insert.items) inspect(item);
        }
    }
    if (targets.length > 1 || ids.filter((id) => id === (targets[0]?.get("id") || "mcp-emberprobe")).length > 1)
        throw invalid("DSH YAML");
    return { document, targets };
}

function editDsh(text, snippet) {
    const { document, targets } = yamlTargets(text);
    const desired = YAML.parse(snippet)[0].insert[0];
    if (targets.length) {
        const node = targets[0];
        // Replacing a tagged/anchored node can change evaluation or strand aliases. Keep it for manual editing.
        YAML.visit(node, (_, value) => {
            if (YAML.isAlias(value) || (YAML.isNode(value) && (value.tag || value.anchor))) throw invalid("DSH YAML");
        });
        const current = node.toJSON();
        assertObject(current.config, "DSH YAML");
        if (current.config.env !== undefined) assertObject(current.config.env, "DSH YAML");
        const config = { ...current.config, ...desired.config, env: { ...current.config.env, ...desired.config.env } };
        for (const key of ["url", "headers"]) delete config[key];
        delete config.env[STALE_BINDING];
        if (!desired.config.env?.[ELECTRON_NODE_ENV]) delete config.env[ELECTRON_NODE_ENV];
        if (!Object.keys(config.env).length) delete config.env;
        const merged = { ...current, config, ...(current.disabled !== undefined ? { disabled: false } : {}) };
        if (isDeepStrictEqual(current, merged)) return text;
        const [start, end] = node.range;
        const eol = text.slice(start, end).endsWith("\n") ? (text.includes("\r\n") ? "\r\n" : "\n") : "";
        const next = text.slice(0, start) + flowJson(merged) + eol + text.slice(end);
        yamlTargets(next);
        return next;
    }
    const seq = YAML.isSeq(document.contents) ? document.contents : null;
    if (seq?.flow && seq.items.length) {
        const at = seq.range[1] - 1;
        const next = text.slice(0, at) + `, ${flowJson({ insert: [desired] })}` + text.slice(at);
        yamlTargets(next);
        return next;
    }
    if (seq && !seq.items.length) return text.slice(0, seq.range[0]) + snippet + text.slice(seq.range[1]);
    return text + (text && !text.endsWith("\n") ? "\n" : "") + snippet;
}

function flowJson(value) {
    return JSON.stringify(value).replace(
        /[\u0085\u2028\u2029]/g,
        (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`
    );
}

// Removes the EmberProbe plugin line by line, so the other plugins keep their exact source text.
function removeDsh(text) {
    const { document, targets } = yamlTargets(text);
    if (!targets.length) return text;
    const [node] = targets;
    YAML.visit(node, (_, value) => {
        if (YAML.isAlias(value) || (YAML.isNode(value) && (value.tag || value.anchor))) throw invalid("DSH YAML");
    });
    // yamlTargets found a target, so the document is a sequence of maps.
    const plugins = /** @type {any} */ (document.contents);
    const outer = plugins.items.find((item) => item === node || item.get("insert", true)?.items.includes(node));
    const insert = outer === node ? null : outer.get("insert", true);
    const onlyPlugin = outer === node || (outer.items.length === 1 && insert.items.length === 1);
    const victim = onlyPlugin ? outer : node;
    const start = text.lastIndexOf("\n", victim.range[0] - 1) + 1;
    if (!/^\s*-\s+$/.test(text.slice(start, victim.range[0]))) throw invalid("DSH YAML");
    const next = text.slice(0, start) + text.slice(victim.range[2]);
    yamlTargets(next);
    return next;
}

function assertPlainYamlNode(node, format) {
    if (!node) return;
    if (YAML.isAlias(node) || (YAML.isNode(node) && (node.tag || node.anchor))) throw invalid(format);
}

function assertPlainYamlSubtree(node, format) {
    YAML.visit(node, (_, value) => {
        if (YAML.isAlias(value) || (YAML.isNode(value) && (value.tag || value.anchor))) throw invalid(format);
    });
}

function assertNoYamlProtoKeys(node, format) {
    YAML.visit(node, (_, value) => {
        if (YAML.isPair(value) && YAML.isScalar(value.key) && PROTO_KEYS.has(String(value.key.value))) {
            throw invalid(format);
        }
    });
}

function hermesDocument(text) {
    const document = YAML.parseDocument(text, { keepSourceTokens: true, logLevel: "silent", uniqueKeys: true });
    if (document.errors.length || (document.contents && !YAML.isMap(document.contents))) throw invalid("Hermes YAML");
    const root = /** @type {any} */ (YAML.isMap(document.contents) ? document.contents : null);
    const servers = /** @type {any} */ (root ? root.get("mcp_servers", true) : undefined);
    const nullServers = YAML.isScalar(servers) && servers.value === null;
    if (servers !== undefined && !nullServers && !YAML.isMap(servers)) throw invalid("Hermes YAML");
    if (YAML.isMap(servers)) assertNoYamlProtoKeys(servers, "Hermes YAML");
    const entry = /** @type {any} */ (YAML.isMap(servers) ? servers.get(SERVER_NAME, true) : undefined);
    if (entry !== undefined && !YAML.isMap(entry)) throw invalid("Hermes YAML");
    return { document, root, servers, nullServers, entry };
}

function withEol(text, output) {
    return text.includes("\r\n") ? output.replace(/\r?\n/g, "\r\n") : output;
}

function mergeHermesEntry(current, desired) {
    assertObject(current, "Hermes YAML");
    if (current.env !== undefined) assertObject(current.env, "Hermes YAML");
    const merged = { ...current };
    for (const key of ["url", "headers", "transport", "type"]) delete merged[key];
    merged.command = desired.command;
    if (desired.args) merged.args = desired.args;
    else delete merged.args;
    const env = current.env || desired.env ? { ...current.env, ...desired.env } : undefined;
    const hadStaleEnv = !!(
        env &&
        (Object.hasOwn(env, STALE_BINDING) ||
            (!desired.env?.[ELECTRON_NODE_ENV] && Object.hasOwn(env, ELECTRON_NODE_ENV)))
    );
    if (env) {
        delete env[STALE_BINDING];
        if (!desired.env?.[ELECTRON_NODE_ENV]) delete env[ELECTRON_NODE_ENV];
        if (!Object.keys(env).length && hadStaleEnv && !desired.env) delete merged.env;
        else merged.env = env;
    }
    merged.enabled = true;
    return { merged, hadStaleEnv };
}

function editHermes(text, snippet) {
    const { document, root, servers, nullServers, entry } = hermesDocument(text);
    const desired = YAML.parse(snippet).mcp_servers[SERVER_NAME];
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    if (!root || (servers === undefined && !root.flow)) {
        const body = eol === "\r\n" ? snippet.replace(/\n/g, "\r\n") : snippet;
        const next = text + (text && !text.endsWith("\n") ? eol : "") + body;
        hermesDocument(next);
        return next;
    }
    if (servers === undefined) {
        assertPlainYamlNode(root, "Hermes YAML");
        root.set("mcp_servers", document.createNode({ [SERVER_NAME]: desired }));
        const next = withEol(text, document.toString());
        hermesDocument(next);
        return next;
    }
    assertPlainYamlNode(servers, "Hermes YAML");
    if (entry) {
        assertPlainYamlSubtree(entry, "Hermes YAML");
        const current = entry.toJSON();
        const { merged, hadStaleEnv } = mergeHermesEntry(current, desired);
        if (isDeepStrictEqual(current, merged)) return text;
        for (const key of ["url", "headers", "transport", "type"]) entry.delete(key);
        entry.set("command", desired.command);
        if (desired.args) entry.set("args", document.createNode(desired.args));
        else entry.delete("args");
        let envNode = entry.get("env", true);
        if (envNode !== undefined && !YAML.isMap(envNode)) throw invalid("Hermes YAML");
        if (desired.env) {
            if (!envNode) {
                entry.set("env", document.createNode(desired.env));
                envNode = entry.get("env", true);
            } else {
                for (const [name, value] of Object.entries(desired.env)) envNode.set(name, value);
            }
        }
        if (YAML.isMap(envNode)) {
            envNode.delete(STALE_BINDING);
            if (!desired.env?.[ELECTRON_NODE_ENV]) envNode.delete(ELECTRON_NODE_ENV);
            if (hadStaleEnv && !desired.env && !envNode.items.length && !envNode.comment && !envNode.commentBefore) {
                entry.delete("env");
            }
        }
        entry.set("enabled", true);
    } else if (nullServers) {
        root.set("mcp_servers", document.createNode({ [SERVER_NAME]: desired }));
    } else {
        servers.set(SERVER_NAME, document.createNode(desired));
    }
    const next = withEol(text, document.toString());
    hermesDocument(next);
    return next;
}

function removeHermes(text) {
    if (!text.trim()) return text;
    const { document, servers, entry } = hermesDocument(text);
    if (!entry) return text;
    assertPlainYamlNode(servers, "Hermes YAML");
    assertPlainYamlSubtree(entry, "Hermes YAML");
    servers.delete(SERVER_NAME);
    const next = withEol(text, document.toString());
    hermesDocument(next);
    return next;
}

function assertAdapter(client) {
    if (!CLIENTS.includes(client) || client === "json")
        throw new Error(`No configuration file adapter for MCP client: ${client}`);
}

function editConfig(client, text, snippet) {
    assertAdapter(client);
    if (TOML_CLIENTS.has(client)) return editToml(text, snippet);
    if (client === "dsh") return editDsh(text, snippet);
    if (client === "hermes") return editHermes(text, snippet);
    return editJson(text, client, snippet);
}

function removeConfig(client, text) {
    assertAdapter(client);
    if (TOML_CLIENTS.has(client)) return removeToml(text);
    if (client === "dsh") return removeDsh(text);
    if (client === "hermes") return removeHermes(text);
    return removeJson(text, client);
}

/** The EmberProbe entry in a client's configuration text, or undefined when there is none. */
function readEntry(client, text) {
    assertAdapter(client);
    if (TOML_CLIENTS.has(client)) return toml.getStaticTOMLValue(parseToml(text)).mcp_servers?.[SERVER_NAME];
    if (client === "dsh") return yamlTargets(text).targets[0]?.toJSON();
    if (client === "hermes") return hermesDocument(text).entry?.toJSON();
    const { path: serverPath, allowNullServers } = jsonOptions(client);
    const tree = jsonTree(text, client);
    validateJsonContainers(tree, serverPath, allowNullServers);
    const node = jsonc.findNodeAtLocation(tree, [...serverPath, SERVER_NAME]);
    return node && jsonc.getNodeValue(node);
}

/**
 * Whether an existing EmberProbe configuration matches what an installation would write, including top-level
 * client denylists (such as CodeBuddy's disabledMcpServers and Oh My Pi's disabledServers).
 */
function isConfigUpToDate(client, text, snippet) {
    const entry = readEntry(client, text);
    if (entry === undefined) return false;
    if (!isDeepStrictEqual(entry, readEntry(client, editConfig(client, text, snippet)))) return false;
    const disabledLists = JSON_CLIENTS[client]?.disabledLists;
    if (disabledLists?.length) {
        const tree = jsonTree(text, client);
        for (const listKey of disabledLists) {
            const node = jsonc.findNodeAtLocation(tree, [listKey]);
            if (
                node?.type === "array" &&
                (node.children || []).some((child) => jsonc.getNodeValue(child) === SERVER_NAME)
            ) {
                return false;
            }
        }
    }
    return true;
}

module.exports = { editConfig, isConfigUpToDate, readEntry, removeConfig, yamlTargets };
