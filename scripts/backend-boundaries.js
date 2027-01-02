"use strict";

const path = require("path");

// Trusted backend-specific adapter implementation files under src/services/.
// Never ignore whole directories or core orchestrators here.
const ADAPTER_INTERNAL_FILES = Object.freeze([
    "src/services/debugServerController.js",
    "src/services/externalDebugService.js",
    "src/services/nativeDebug.js",
    "src/services/nativeFlashService.js",
    "src/services/nativeRttStream.js",
    "src/services/nativeSamplingService.js",
    "src/services/openocdExec.js",
    "src/services/openocdStatusService.js",
    "src/services/xrdapTargetSession.js"
]);

// Verified legacy backend couplings awaiting compat-layer removal (scripts/compat-layers.js).
// Each entry binds an exact normalized expression and reason; unused entries fail lint.
const LEGACY_EXCEPTIONS = Object.freeze({
    "src/services/hardwareBackend.js": [
        {
            expression: 'raw === "probe-rs"',
            reason: "Compat fallback when BackendRegistry is omitted in isolated tests"
        },
        {
            expression: '(options?.backendId || options?.samplingBackend) === "probe-rs"',
            reason: "Compat layer backend-worker-legacy-id-fields (scripts/compat-layers.js, removeIn 1.1.0)"
        }
    ],
    "src/services/samplingConfiguration.js": [
        {
            expression: 'requested === "openocd"',
            reason: "Compat layer probe-rs-sampling-backend-setting (scripts/compat-layers.js, removeIn 1.0.0)"
        },
        {
            expression: 'config.get("samplingBackend", "") === "probe-rs"',
            reason: "Compat layer probe-rs-sampling-backend-setting (scripts/compat-layers.js, removeIn 1.0.0)"
        }
    ],
    "src/hardware/flashCommon.js": [
        {
            expression: 'config?.backend === "probe-rs"',
            reason: "Compat layer mcp-legacy-preflight-without-flash-plan (scripts/compat-layers.js, removeIn 1.1.0)"
        }
    ]
});

const BUILTIN_BACKENDS = new Set(["openocd", "probe-rs", "external-gdb", "xrdap", "near-dap"]);
const BACKEND_KEY_NAME = /^(?:backend(?:Id)?|[a-z][A-Za-z0-9]*Backend(?:Id)?|providerId)$/;
const BACKEND_CALL_NAME = /^(?:(?:get|active|configured|resolve|effective)[A-Za-z0-9]*Backend(?:Id)?|backend(?:Id)?)$/;
const PRIVATE_MODULE =
    /(?:^|\/)(?:backends\/[^/]+\/|backends\/(?!index$|router$|registry$|contract$|workerRegistry$)|xrdapTargetSession$|xrdapControllerHelper$|xrdapSession$|xrdapPlan$|xrdapRtt$|xrdapFrames$|xrdapNative$|nearDap(?:Protocol|Transport|WifiTransport|Plan|StreamOps|Session|Discovery|Control|Flash)$|probeRsSession$|probeRsProcess$|probeRsPeripheral$|probeRsRtt$|probeRsReadPlan$|probeRsProtocol$|probeRsRuntimeRead$)/;
const NON_COMPOSITION_BACKEND_SERVICE =
    /(?:^|\/)(?:nativeSamplingService|nativeFlashService|nativeDebug|nativeRttStream|openocdStatusService)$/;
const NON_PROTOCOL_EXTERNAL_DEBUG = /(?:^|\/)externalDebugService$/;
const EXTERNAL_DEBUG_PROTOCOL_FILES = new Set([
    "src/composition.js",
    "src/services/debugConfiguration.js",
    "src/debug/session.js"
]);
const FORBIDDEN_BYPASS_PROPS = new Set(["usesOpenOcdFlow", "usesPassiveInventoryForAgent", "usesNativeDebugFlow"]);
const CONCRETE_SESSION =
    /^(?:ManagedOpenOcdSession|OpenOcdDebugController|ProbeRsSamplingSession|XrDapSamplingSession|NearDapSamplingSession|NativeDebugSession|OpenOcdRttTransport|NativeRttTransport|XrDapRttTransport|ProbeRsProcess)$/;

function unwrap(node) {
    let current = node;
    while (current?.type === "ChainExpression") current = current.expression;
    return current;
}

function singleStringValue(node) {
    const target = unwrap(node);
    if (target?.type === "Literal" && typeof target.value === "string") return target.value;
    if (target?.type === "TemplateLiteral" && !target.expressions.length) return target.quasis[0].value.cooked;
    return null;
}

function staticPropertyName(member) {
    if (!member || member.type !== "MemberExpression") return null;
    if (!member.computed && member.property?.type === "Identifier") return member.property.name;
    if (member.computed) return singleStringValue(member.property);
    return null;
}

function isTypeof(node) {
    const target = unwrap(node);
    return target?.type === "UnaryExpression" && target.operator === "typeof";
}

function isValidProtocolComparison(keyNode, id) {
    const target = unwrap(keyNode);
    if (!target) return false;
    // launch.json DAP protocol field servertype ("openocd" | "external"), not a backend ID.
    if (
        id === "external-gdb" &&
        target.type === "MemberExpression" &&
        staticPropertyName(target) === "mode" &&
        staticPropertyName(unwrap(target.object)) === "debug"
    )
        return true;
    if (id === "openocd") {
        if (target.type === "Identifier" && target.name === "servertype") return true;
        if (target.type === "MemberExpression" && staticPropertyName(target) === "servertype") return true;
    }
    return false;
}

function constructorName(callee) {
    const target = unwrap(callee);
    if (!target) return "";
    if (target.type === "Identifier") return target.name;
    if (target.type === "MemberExpression") {
        const prop = staticPropertyName(target);
        return prop ? prop.replace(/^_/, "") : "";
    }
    return "";
}

function create(context) {
    const file = path.relative(process.cwd(), context.filename).replace(/\\/g, "/");
    const optionMap = context.options?.[0]?.legacy;
    const legacyTable = optionMap !== undefined ? optionMap : LEGACY_EXCEPTIONS;
    const rawEntries = legacyTable[file] || [];
    const remaining = rawEntries.map((entry) =>
        typeof entry === "string" ? { expression: entry, reason: "" } : { ...entry }
    );
    // Resolve immutable bindings by lexical scope, including aliases hidden by nested scopes.
    const resolving = new Set();
    function follow(node, read, fallback) {
        let scope = context.sourceCode.getScope(node);
        while (scope && !scope.set.has(node.name)) scope = scope.upper;
        const binding = scope?.set.get(node.name);
        if (!binding || binding.defs.length !== 1 || resolving.has(binding) || resolving.size >= 32) return fallback;
        const def = binding.defs[0];
        if (
            def.type !== "Variable" ||
            def.parent?.kind !== "const" ||
            !def.node.init ||
            binding.references.some((ref) => ref.isWrite() && !ref.init)
        )
            return fallback;
        const pattern = def.node.id;
        if (pattern.type === "ObjectPattern" && read === isBackendIdentityNode) {
            return pattern.properties.some((p) => {
                if (p.type !== "Property" || (p.value.left || p.value).name !== node.name) return false;
                const key = p.computed ? singleStringValue(p.key) : p.key.name || p.key.value;
                return BACKEND_KEY_NAME.test(key);
            });
        }
        if (pattern.type !== "Identifier") return fallback;
        resolving.add(binding);
        try {
            return read(def.node.init);
        } finally {
            resolving.delete(binding);
        }
    }

    function extractStringValues(node) {
        const target = unwrap(node);
        if (!target) return [];
        if (target.type === "Identifier") return follow(target, extractStringValues, []);
        const direct = singleStringValue(target);
        if (direct !== null) return [direct];
        if (target.type === "ConditionalExpression") {
            return [...extractStringValues(target.consequent), ...extractStringValues(target.alternate)];
        }
        if (target.type === "LogicalExpression" && (target.operator === "||" || target.operator === "??")) {
            return [...extractStringValues(target.left), ...extractStringValues(target.right)];
        }
        return [];
    }

    function isBackendIdentityNode(node) {
        const target = unwrap(node);
        if (!target || target.type === "UnaryExpression") return false;
        if (target.type === "Identifier")
            return BACKEND_KEY_NAME.test(target.name) || follow(target, isBackendIdentityNode, false);
        if (target.type === "MemberExpression") {
            const prop = staticPropertyName(target);
            if (prop === "id") return isBackendIdentityNode(target.object);
            return Boolean(prop && BACKEND_KEY_NAME.test(prop));
        }
        if (target.type === "CallExpression") {
            const callee = unwrap(target.callee);
            if (callee?.type === "Identifier") {
                if (callee.name === "String" && target.arguments[0]) return isBackendIdentityNode(target.arguments[0]);
                return BACKEND_CALL_NAME.test(callee.name);
            }
            if (callee?.type === "MemberExpression") {
                const prop = staticPropertyName(callee);
                if (["trim", "toLowerCase", "toUpperCase", "toString"].includes(prop)) {
                    return isBackendIdentityNode(callee.object);
                }
                return Boolean(prop && BACKEND_CALL_NAME.test(prop));
            }
            return false;
        }
        if (target.type === "LogicalExpression") {
            if (target.operator === "&&") return isBackendIdentityNode(target.right);
            return isBackendIdentityNode(target.left) || isBackendIdentityNode(target.right);
        }
        if (target.type === "ConditionalExpression") {
            return isBackendIdentityNode(target.consequent) || isBackendIdentityNode(target.alternate);
        }
        return false;
    }

    function extractCollectionElements(node) {
        let target = unwrap(node);
        if (!target) return null;
        if (
            target.type === "CallExpression" &&
            target.callee?.type === "MemberExpression" &&
            target.callee.object?.name === "Object" &&
            staticPropertyName(target.callee) === "freeze" &&
            target.arguments[0]
        ) {
            target = unwrap(target.arguments[0]);
        }
        if (target.type === "ArrayExpression") return target.elements;
        if (target.type === "NewExpression" && target.callee?.type === "Identifier" && target.callee.name === "Set") {
            return target.arguments[0] ? extractCollectionElements(target.arguments[0]) : null;
        }
        if (target.type === "Identifier") return follow(target, extractCollectionElements, null);
        return null;
    }

    const code = (node) => context.sourceCode.getText(node).replace(/\s+/g, " ");

    function report(node) {
        const expression = code(node);
        const index = remaining.findIndex((entry) => entry.expression === expression);
        if (index >= 0) remaining.splice(index, 1);
        else context.report({ node, messageId: "coupled", data: { expression } });
    }

    function comparesIdentity(valueNode, keyNode) {
        if (isTypeof(keyNode) || isTypeof(valueNode)) return false;
        const values = extractStringValues(valueNode);
        if (!values.length) return false;
        return values.some((id) => {
            if (!id) return false;
            if (
                isValidProtocolComparison(keyNode, id) ||
                (!isBackendIdentityNode(keyNode) && isValidProtocolComparison(valueNode, id))
            )
                return false;
            return BUILTIN_BACKENDS.has(id) || isBackendIdentityNode(keyNode);
        });
    }

    return {
        BinaryExpression(node) {
            if (!["===", "!==", "==", "!="].includes(node.operator)) return;
            if (comparesIdentity(node.left, node.right) || comparesIdentity(node.right, node.left)) report(node);
        },
        SwitchCase(node) {
            if (node.test && comparesIdentity(node.test, node.parent.discriminant)) report(node.test);
        },
        CallExpression(node) {
            const arg = node.arguments[0];
            if (!arg) return;
            const callee = unwrap(node.callee);
            if (callee?.type === "Identifier" && callee.name === "require") {
                const spec = singleStringValue(arg);
                const stripped = spec ? spec.replace(/\.js$/, "") : "";
                if (
                    stripped &&
                    (PRIVATE_MODULE.test(stripped) ||
                        (file !== "src/composition.js" && NON_COMPOSITION_BACKEND_SERVICE.test(stripped)) ||
                        (!EXTERNAL_DEBUG_PROTOCOL_FILES.has(file) && NON_PROTOCOL_EXTERNAL_DEBUG.test(stripped)))
                ) {
                    report(node);
                }
                return;
            }
            if (callee?.type !== "MemberExpression") return;
            const method = staticPropertyName(callee);
            if (!["includes", "indexOf", "has"].includes(method)) return;
            const elements = extractCollectionElements(callee.object);
            if (elements && elements.some((entry) => entry && comparesIdentity(entry, arg))) report(node);
        },
        MemberExpression(node) {
            const prop = staticPropertyName(node);
            if (prop && FORBIDDEN_BYPASS_PROPS.has(prop)) report(node);
        },
        Property(node) {
            const key = node.computed ? singleStringValue(node.key) : node.key?.name || node.key?.value;
            if (key && FORBIDDEN_BYPASS_PROPS.has(key)) report(node);
        },
        NewExpression(node) {
            if (CONCRETE_SESSION.test(constructorName(node.callee))) report(node.callee);
        },
        "Program:exit"(node) {
            for (const entry of remaining) {
                context.report({ node, messageId: "obsolete", data: { expression: entry.expression } });
            }
        }
    };
}

const rule = {
    meta: {
        type: "problem",
        docs: {
            description: "Disallow backend-ID branching and concrete backend coupling in core/webview layers",
            adapterInternalFiles: ADAPTER_INTERNAL_FILES,
            legacyExceptions: LEGACY_EXCEPTIONS
        },
        schema: [
            {
                type: "object",
                properties: {
                    legacy: { type: "object" }
                },
                additionalProperties: false
            }
        ],
        messages: {
            coupled: "Route backend behavior through a registered facet instead of {{ expression }}",
            obsolete: "Remove the unused backend exception for {{ expression }}"
        }
    },
    create
};

module.exports = {
    files: [
        "src/services/**/*.js",
        "src/controllers/**/*.js",
        "src/webview/**/*.js",
        "src/debug/**/*.js",
        "src/mcp/**/*.js",
        "src/deployment/**/*.js",
        "src/hardware/flashCommon.js",
        "src/backends/{router,contract}.js",
        "src/flashAuthorization.js",
        "src/{composition,extension,mainViewProvider,modernView,samplingSession,samplingWorker}.js"
    ],
    ignores: [...ADAPTER_INTERNAL_FILES],
    plugins: { emberprobe: { rules: { "backend-boundaries": rule } } },
    rules: { "emberprobe/backend-boundaries": "error" }
};
