"use strict";
const assert = require("assert");
const jsonc = require("jsonc-parser");
const YAML = require("yaml");
const { parseForESLint, getStaticTOMLValue } = require("toml-eslint-parser");
const { scenario } = require("./helpers/scenario");
const { editConfig, readEntry, removeConfig, yamlTargets } = require("../src/services/mcpConfigEdits");
const { configSnippet } = require("../src/services/mcpClientConfig");

const spec = { command: "C:\\Program Files\\Code.exe", args: ["C:\\用户\\mcp.js"], env: { ELECTRON_RUN_AS_NODE: "1" } };
const snippet = (client) => configSnippet(client, spec);
const parseToml = (text) => getStaticTOMLValue(parseForESLint(text).ast);

scenario("Merge JSON server fields without replacing user settings or custom options", () => {
    for (const client of ["claude", "gemini", "antigravity"]) {
        const original =
            '{"token":"kept","mcpServers":{"other":{"command":"keep"},"emberprobe":{"command":"old","env":{"CUSTOM":"keep"},"disabledTools":["flash_program"]}}}';
        const next = editConfig(client, original, snippet(client));
        const value = JSON.parse(next);
        assert.strictEqual(value.token, "kept");
        assert.strictEqual(value.mcpServers.other.command, "keep");
        assert.strictEqual(value.mcpServers.emberprobe.command, spec.command);
        assert.deepStrictEqual(value.mcpServers.emberprobe.disabledTools, ["flash_program"]);
        assert.deepStrictEqual(value.mcpServers.emberprobe.env, {
            CUSTOM: "keep",
            ...spec.env
        });
        assert.strictEqual(editConfig(client, next, snippet(client)), next, "reinstallation is byte-idempotent");
    }
});

scenario("Preserve OpenCode JSONC comments and CRLF while switching a remote entry to local", () => {
    const before =
        '{\r\n\t// model and credentials\r\n\t"model": "keep",\r\n\t"mcp": {"other":{"type":"remote","url":"https://keep"},"emberprobe":{"type":"remote","url":"https://old","headers":{"X":"secret"},"custom":123}},\r\n}\r\n';
    const next = editConfig("opencode", before, snippet("opencode"));
    assert.ok(next.startsWith('{\r\n\t// model and credentials\r\n\t"model": "keep",'));
    const value = jsonc.parse(next);
    assert.deepStrictEqual(value.mcp.other, { type: "remote", url: "https://keep" });
    assert.strictEqual(value.mcp.emberprobe.custom, 123);
    assert.deepStrictEqual(value.mcp.emberprobe.command, [spec.command, ...spec.args]);
    assert.ok(!Object.hasOwn(value.mcp.emberprobe, "url"));
    assert.ok(!Object.hasOwn(value.mcp.emberprobe, "headers"));
});

scenario("Reject ambiguous or malformed JSON without exposing its contents in errors", () => {
    for (const original of [
        '{"secret":"DO_NOT_ECHO",broken}',
        "[]",
        '{"mcpServers":[]}',
        '{"mcpServers":{"emberprobe":null}}',
        '{"mcpServers":{"emberprobe":{"env":[]}}}',
        '{"mcpServers":{},"mcpServers":{}}',
        '{"a":1,}',
        "// comment\n{}"
    ]) {
        assert.throws(
            () => editConfig("claude", original, snippet("claude")),
            (error) => {
                assert.ok(!error.message.includes("DO_NOT_ECHO"));
                return /JSON/.test(error.message);
            }
        );
    }
    assert.throws(() => editConfig("unknown", "{}", "{}"), /No configuration file adapter/);
});

scenario("Edit native TOML values while preserving models, comments and multiline strings", () => {
    const original =
        '# user header\nmodel = "keep"\nprompt = """\n[mcp_servers.emberprobe]\nnot a real table\n"""\n[mcp_servers.emberprobe] # server comment\ncommand = "old" # retain this comment\nurl = "https://old"\ndisabled_tools = ["flash_program"]\n[mcp_servers.emberprobe.env]\nCUSTOM = "keep"\n[mcp_servers.other]\ncommand = "keep"\n[model_providers.custom]\nbase_url = "https://keep"\n';
    const next = editConfig("codex", original, snippet("codex"));
    assert.ok(next.startsWith(original.slice(0, original.indexOf('command = "old"'))));
    assert.ok(next.includes("# retain this comment"));
    assert.ok(
        next.endsWith('[mcp_servers.other]\ncommand = "keep"\n[model_providers.custom]\nbase_url = "https://keep"\n')
    );
    const value = parseToml(next);
    assert.strictEqual(value.model, "keep");
    assert.strictEqual(value.mcp_servers.emberprobe.command, spec.command);
    assert.strictEqual(value.mcp_servers.emberprobe.tool_timeout_sec, 1800);
    assert.strictEqual(value.mcp_servers.emberprobe.env.CUSTOM, "keep");
    assert.ok(!Object.hasOwn(value.mcp_servers.emberprobe, "url"));
    assert.deepStrictEqual(value.mcp_servers.emberprobe.disabled_tools, ["flash_program"]);
    assert.strictEqual(editConfig("codex", next, snippet("codex")), next);
});

scenario("Reject malformed TOML tables, duplicate keys and invalid environment shapes", () => {
    for (const original of [
        'x = "DO_NOT_ECHO',
        "mcp_servers=3",
        "mcp_servers.emberprobe=false",
        "mcp_servers.emberprobe.env=[]",
        "x=1\nx=2"
    ]) {
        assert.throws(
            () => editConfig("codex", original, snippet("codex")),
            (error) => /TOML/.test(error.message) && !error.message.includes("DO_NOT_ECHO")
        );
    }
});

scenario("Reject TOML prototype keys before static conversion, including inline tables in arrays", () => {
    for (const text of [
        "[__proto__]\nemberprobePolluted = true",
        "items=[{__proto__.emberprobePolluted=true}]",
        "constructor.prototype.emberprobePolluted=true"
    ]) {
        assert.throws(() => editConfig("codex", text, snippet("codex")), /TOML/);
        assert.ok(!Object.hasOwn(Object.prototype, "emberprobePolluted"));
    }
});

scenario("Append DSH MCP patches without reserializing unrelated YAML tags or comments", () => {
    for (const original of [
        "",
        "# profile\n[]\n",
        '- id: native\n  config: !!js "() => 1"\n',
        "[{id: native, config: {keep: true}}]\n"
    ]) {
        const next = editConfig("dsh", original, snippet("dsh"));
        assert.strictEqual(yamlTargets(next).targets.length, 1);
        if (original.includes("!!js")) assert.ok(next.startsWith(original));
        if (original.startsWith("#")) assert.ok(next.startsWith("# profile\n"));
        assert.strictEqual(editConfig("dsh", next, snippet("dsh")), next);
    }
});

scenario("Remove only the JSON entry, keeping comments, settings and other servers", () => {
    const original = '{"token":"kept","mcpServers":{"other":{"command":"keep"},"emberprobe":{"command":"old"}}}';
    assert.deepStrictEqual(JSON.parse(removeConfig("claude", original)), {
        token: "kept",
        mcpServers: { other: { command: "keep" } }
    });
    const commented = '{\r\n\t// keep me\r\n\t"mcp": {"emberprobe": {"type":"local"}, "other": {}},\r\n}\r\n';
    const next = removeConfig("opencode", commented);
    assert.ok(next.includes("// keep me") && next.includes("\r\n"));
    assert.deepStrictEqual(jsonc.parse(next).mcp, { other: {} });
    assert.strictEqual(removeConfig("gemini", ""), "");
    assert.strictEqual(removeConfig("gemini", '{"mcpServers":{}}'), '{"mcpServers":{}}');
});

scenario("Refuse DSH duplicate servers, id collisions, aliases and tagged managed nodes", () => {
    const own = YAML.parse(snippet("dsh"))[0].insert[0];
    for (const text of [
        "config: {}",
        "- insert: {}",
        "- null",
        "- id: mcp-emberprobe\n  name: other",
        YAML.stringify([{ insert: [own, { ...own, id: "second" }] }]),
        YAML.stringify([{ id: "mcp-emberprobe", config: {} }, { insert: [own] }]),
        '- insert:\n    - &managed\n      id: mcp-emberprobe\n      name: "@deepseek-ai/dsh-mcp-client"\n      config: {serverName: emberprobe, transport: stdio, command: old}\n',
        '- insert:\n    - id: mcp-emberprobe\n      name: "@deepseek-ai/dsh-mcp-client"\n      config: {serverName: emberprobe, env: []}\n'
    ])
        assert.throws(() => editConfig("dsh", text, snippet("dsh")), /DSH YAML/);
});

scenario("Remove stale ELECTRON_RUN_AS_NODE when upgrading to a native node.exe spec", () => {
    const nodeSpec = { command: "D:\\nodejs\\node.exe", args: ["C:\\用户\\mcp.js"], env: {} };
    const nodeSnippet = (client) => configSnippet(client, nodeSpec);

    const jsonBefore = editConfig(
        "antigravity",
        '{"mcpServers":{"emberprobe":{"command":"old","env":{"CUSTOM":"keep","ELECTRON_RUN_AS_NODE":"1"}}}}',
        snippet("antigravity")
    );
    const jsonUpgraded = editConfig("antigravity", jsonBefore, nodeSnippet("antigravity"));
    const jsonParsed = JSON.parse(jsonUpgraded);
    assert.strictEqual(jsonParsed.mcpServers.emberprobe.command, nodeSpec.command);
    assert.deepStrictEqual(jsonParsed.mcpServers.emberprobe.env, { CUSTOM: "keep" });
    assert.strictEqual(editConfig("antigravity", jsonUpgraded, nodeSnippet("antigravity")), jsonUpgraded);

    const jsonOnlyElectron = editConfig("claude", "{}", snippet("claude"));
    const jsonClean = editConfig("claude", jsonOnlyElectron, nodeSnippet("claude"));
    assert.ok(!Object.hasOwn(JSON.parse(jsonClean).mcpServers.emberprobe, "env"));
    assert.strictEqual(editConfig("claude", jsonClean, nodeSnippet("claude")), jsonClean);

    // Pre-existing empty env without stale keys is preserved so status does not report outdated endlessly.
    const jsonEmptyEnv = '{"mcpServers":{"emberprobe":{"command":"old","env":{}}}}';
    const jsonEmptyPreserved = editConfig("claude", jsonEmptyEnv, nodeSnippet("claude"));
    assert.deepStrictEqual(JSON.parse(jsonEmptyPreserved).mcpServers.emberprobe.env, {});
    assert.strictEqual(editConfig("claude", jsonEmptyPreserved, nodeSnippet("claude")), jsonEmptyPreserved);

    // OpenCode uses `environment` and allows JSONC comments.
    const openCodeBefore =
        '{\n  // keep header\n  "mcp": {\n    "emberprobe": {\n      "type": "local",\n      "command": ["old"],\n      "environment": {\n        "ELECTRON_RUN_AS_NODE": "1"\n      }\n    }\n  }\n}\n';
    const openCodeUpgraded = editConfig("opencode", openCodeBefore, nodeSnippet("opencode"));
    assert.ok(openCodeUpgraded.includes("// keep header"));
    assert.ok(!Object.hasOwn(jsonc.parse(openCodeUpgraded).mcp.emberprobe, "environment"));
    assert.strictEqual(editConfig("opencode", openCodeUpgraded, nodeSnippet("opencode")), openCodeUpgraded);

    const openCodeCommentedEnv =
        '{\n  "mcp": {\n    "emberprobe": {\n      "type": "local",\n      "command": ["old"],\n      "environment": {\n        /* keep comment */\n      }\n    }\n  }\n}\n';
    const openCodeKeptComment = editConfig("opencode", openCodeCommentedEnv, nodeSnippet("opencode"));
    assert.ok(openCodeKeptComment.includes("/* keep comment */"));
    assert.deepStrictEqual(jsonc.parse(openCodeKeptComment).mcp.emberprobe.environment, {});
    assert.strictEqual(editConfig("opencode", openCodeKeptComment, nodeSnippet("opencode")), openCodeKeptComment);

    // Codex TOML: default Electron config (no custom env) drops [mcp_servers.emberprobe.env] completely.
    const tomlDefaultBefore = editConfig("codex", "", snippet("codex"));
    const tomlDefaultUpgraded = editConfig("codex", tomlDefaultBefore, nodeSnippet("codex"));
    assert.ok(!tomlDefaultUpgraded.includes("[mcp_servers.emberprobe.env]"));
    assert.ok(!tomlDefaultUpgraded.endsWith("\n\n"));
    assert.ok(!Object.hasOwn(parseToml(tomlDefaultUpgraded).mcp_servers.emberprobe, "env"));
    assert.strictEqual(editConfig("codex", tomlDefaultUpgraded, nodeSnippet("codex")), tomlDefaultUpgraded);

    // Codex TOML followed by another table removes the blank-separated env table without extra empty lines.
    const tomlWithOther = editConfig("codex", '[mcp_servers.other]\ncommand = "keep"\n', snippet("codex"));
    const tomlWithOtherUpgraded = editConfig("codex", tomlWithOther, nodeSnippet("codex"));
    assert.ok(!tomlWithOtherUpgraded.includes("[mcp_servers.emberprobe.env]"));
    assert.strictEqual(parseToml(tomlWithOtherUpgraded).mcp_servers.other.command, "keep");
    assert.strictEqual(editConfig("codex", tomlWithOtherUpgraded, nodeSnippet("codex")), tomlWithOtherUpgraded);

    // Codex TOML inline env & dotted env forms.
    const tomlInline = 'mcp_servers = { emberprobe = { command = "old", env = { ELECTRON_RUN_AS_NODE = "1" } } }\n';
    const tomlInlineUpgraded = editConfig("codex", tomlInline, nodeSnippet("codex"));
    assert.ok(!Object.hasOwn(parseToml(tomlInlineUpgraded).mcp_servers.emberprobe, "env"));
    assert.strictEqual(editConfig("codex", tomlInlineUpgraded, nodeSnippet("codex")), tomlInlineUpgraded);

    const tomlDotted = '[mcp_servers]\nemberprobe.command = "old"\nemberprobe.env.ELECTRON_RUN_AS_NODE = "1"\n';
    const tomlDottedUpgraded = editConfig("codex", tomlDotted, nodeSnippet("codex"));
    assert.ok(!Object.hasOwn(parseToml(tomlDottedUpgraded).mcp_servers.emberprobe, "env"));
    assert.strictEqual(editConfig("codex", tomlDottedUpgraded, nodeSnippet("codex")), tomlDottedUpgraded);

    // Codex TOML with custom env retains custom variables.
    const tomlBefore = editConfig("codex", '[mcp_servers.emberprobe.env]\nCUSTOM = "keep"\n', snippet("codex"));
    const tomlUpgraded = editConfig("codex", tomlBefore, nodeSnippet("codex"));
    const tomlParsed = parseToml(tomlUpgraded);
    assert.strictEqual(tomlParsed.mcp_servers.emberprobe.command, nodeSpec.command);
    assert.deepStrictEqual(tomlParsed.mcp_servers.emberprobe.env, { CUSTOM: "keep" });
    assert.strictEqual(editConfig("codex", tomlUpgraded, nodeSnippet("codex")), tomlUpgraded);

    // Pre-existing empty [mcp_servers.emberprobe.env] without stale keys is preserved.
    const tomlPreEmpty = '[mcp_servers.emberprobe]\ncommand = "old"\n[mcp_servers.emberprobe.env]\n';
    const tomlPreEmptyUpgraded = editConfig("codex", tomlPreEmpty, nodeSnippet("codex"));
    assert.ok(tomlPreEmptyUpgraded.includes("[mcp_servers.emberprobe.env]"));

    const dshBefore = editConfig("dsh", "", snippet("dsh"));
    const dshUpgraded = editConfig("dsh", dshBefore, nodeSnippet("dsh"));
    const dshEntry = yamlTargets(dshUpgraded).targets[0].toJSON();
    assert.strictEqual(dshEntry.config.command, nodeSpec.command);
    assert.ok(!Object.hasOwn(dshEntry.config, "env"));
    assert.strictEqual(editConfig("dsh", dshUpgraded, nodeSnippet("dsh")), dshUpgraded);
});

scenario("Edit and remove Grok Build TOML including HTTP header tables", () => {
    const original =
        '[models]\ndefault = "grok-4.7"\n\n[mcp_servers.emberprobe]\nurl = "https://old"\n\n[mcp_servers.emberprobe.headers]\nAuthorization = "Bearer old"\n\n[mcp_servers.other]\ncommand = "keep"\n';
    const next = editConfig("grokbuild", original, snippet("grokbuild"));
    const parsed = parseToml(next);
    assert.strictEqual(parsed.models.default, "grok-4.7");
    assert.strictEqual(parsed.mcp_servers.emberprobe.command, spec.command);
    assert.ok(!Object.hasOwn(parsed.mcp_servers.emberprobe, "url"));
    assert.ok(!Object.hasOwn(parsed.mcp_servers.emberprobe, "headers"));
    assert.ok(!Object.hasOwn(parsed.mcp_servers.emberprobe, "tool_timeout_sec"));
    assert.strictEqual(parsed.mcp_servers.other.command, "keep");
    assert.strictEqual(editConfig("grokbuild", next, snippet("grokbuild")), next);
    const removed = parseToml(removeConfig("grokbuild", next));
    assert.deepStrictEqual(Object.keys(removed.mcp_servers), ["other"]);
});

scenario("Edit, upgrade and remove Hermes YAML while preserving comments and native fields", () => {
    const emptyAdded = editConfig("hermes", "# hermes config\n", snippet("hermes"));
    assert.ok(emptyAdded.startsWith("# hermes config\n"));
    assert.strictEqual(YAML.parse(emptyAdded).mcp_servers.emberprobe.command, spec.command);
    assert.strictEqual(editConfig("hermes", emptyAdded, snippet("hermes")), emptyAdded);

    const existing =
        "# top comment\r\nmodel:\r\n  default: claude\r\nmcp_servers:\r\n  other:\r\n    command: npx\r\n  emberprobe:\r\n    url: https://old\r\n    transport: sse\r\n    headers:\r\n      X-Old: secret\r\n    enabled: false\r\n    timeout: 60 # keep comment\r\n    connect_timeout: 10\r\n    auth: oauth\r\n    env:\r\n      CUSTOM: keep\r\n      EMBERPROBE_WORKSPACE: /old\r\n";
    const updated = editConfig("hermes", existing, snippet("hermes"));
    assert.ok(updated.includes("# top comment\r\n"));
    assert.ok(updated.includes("# keep comment"));
    const entry = readEntry("hermes", updated);
    assert.strictEqual(entry.command, spec.command);
    assert.deepStrictEqual(entry.args, spec.args);
    assert.strictEqual(entry.enabled, true);
    assert.strictEqual(entry.timeout, 60);
    assert.strictEqual(entry.connect_timeout, 10);
    assert.strictEqual(entry.auth, "oauth");
    assert.deepStrictEqual(entry.env, { CUSTOM: "keep", ...spec.env });
    assert.ok(!Object.hasOwn(entry, "url") && !Object.hasOwn(entry, "headers") && !Object.hasOwn(entry, "transport"));
    assert.strictEqual(editConfig("hermes", updated, snippet("hermes")), updated);

    // Upgrading to a POSIX/native spec without args or env clears stale ELECTRON_RUN_AS_NODE and args.
    const posixSnippet = configSnippet("hermes", { command: "/s/mcp", args: [], env: {} });
    const onlyStale = editConfig("hermes", "", snippet("hermes"));
    const downgraded = editConfig("hermes", onlyStale, posixSnippet);
    assert.deepStrictEqual(readEntry("hermes", downgraded), { command: "/s/mcp", enabled: true });
    assert.strictEqual(editConfig("hermes", downgraded, posixSnippet), downgraded);

    // Null mcp_servers header and flow root maps are handled cleanly.
    const fromNull = editConfig("hermes", "model:\n  default: a\nmcp_servers:\n", posixSnippet);
    assert.deepStrictEqual(readEntry("hermes", fromNull), { command: "/s/mcp", enabled: true });
    const fromFlow = editConfig("hermes", "{model: {default: a}}\n", posixSnippet);
    assert.deepStrictEqual(readEntry("hermes", fromFlow), { command: "/s/mcp", enabled: true });

    // Removal preserves unrelated sections and comments.
    const removed = removeConfig("hermes", updated);
    assert.ok(removed.includes("# top comment\r\n"));
    assert.strictEqual(readEntry("hermes", removed), undefined);
    assert.strictEqual(YAML.parse(removed).mcp_servers.other.command, "npx");
    assert.strictEqual(removeConfig("hermes", ""), "");
    assert.strictEqual(removeConfig("hermes", "model:\n  default: a\n"), "model:\n  default: a\n");

    // Reject malformed YAML, non-maps, duplicate keys, anchors/tags and prototype keys.
    for (const bad of [
        "secret: [DO_NOT_ECHO",
        "- item",
        "mcp_servers: []",
        "mcp_servers:\n  emberprobe: []",
        "mcp_servers:\n  emberprobe:\n    env: []",
        "mcp_servers:\n  emberprobe: &a\n    command: old",
        "mcp_servers:\n  emberprobe:\n    command: !custom old",
        "mcp_servers:\n  __proto__:\n    polluted: true",
        "mcp_servers:\n  a: {}\n  a: {}"
    ]) {
        assert.throws(
            () => editConfig("hermes", bad, snippet("hermes")),
            (error) => /Hermes YAML/.test(error.message) && !error.message.includes("DO_NOT_ECHO")
        );
    }
});

console.log("MCP native configuration edit tests passed");
