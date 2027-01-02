"use strict";
// Shared JSON Schema validator with informative Ajv error messages (naming unknown properties,
// missing required fields, and allowed enum values instead of Ajv's bare errorsText output).
const AjvModule = require("ajv");
const addFormatsModule = require("ajv-formats");

const Ajv = /** @type {any} */ (AjvModule.default || AjvModule);
const addFormats = /** @type {any} */ (addFormatsModule.default || addFormatsModule);

function formatInstancePath(instancePath) {
    if (!instancePath) return "input";
    return instancePath
        .split("/")
        .slice(1)
        .map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"))
        .join(".");
}

function formatAjvError(err) {
    const loc = formatInstancePath(err.instancePath);
    if (err.keyword === "additionalProperties" && err.params?.additionalProperty) {
        return `${loc} has unknown property "${err.params.additionalProperty}"`;
    }
    if (err.keyword === "required" && err.params?.missingProperty) {
        return `${loc} is missing required property "${err.params.missingProperty}"`;
    }
    if (err.keyword === "enum" && Array.isArray(err.params?.allowedValues)) {
        const allowed = err.params.allowedValues.map((value) => JSON.stringify(value)).join(", ");
        return `${loc} must be one of: ${allowed}`;
    }
    if (err.keyword === "const" && err.params && "allowedValue" in err.params) {
        return `${loc} must be ${JSON.stringify(err.params.allowedValue)}`;
    }
    if (err.keyword === "oneOf") {
        return `${loc} must match exactly one allowed parameter combination`;
    }
    if (err.keyword === "anyOf") {
        return `${loc} must match one of the allowed types or schemas`;
    }
    return `${loc} ${err.message || "is invalid"}`;
}

function formatAjvErrors(errors) {
    if (!Array.isArray(errors) || !errors.length) return "validation failed";
    // Prefer concrete property/type/enum errors over generic branch wrappers when both exist.
    const concrete = errors.filter(
        (err) => err.keyword !== "oneOf" && err.keyword !== "anyOf" && err.keyword !== "if" && err.keyword !== "not"
    );
    const chosen = concrete.length ? concrete : errors;
    const seen = new Set();
    const parts = [];
    for (const err of chosen) {
        const text = formatAjvError(err);
        if (!seen.has(text)) {
            seen.add(text);
            parts.push(text);
        }
        if (parts.length >= 6) break;
    }
    return parts.join("; ");
}

function createDefaultAjv() {
    const ajv = new Ajv({
        strict: false,
        validateFormats: true,
        validateSchema: false,
        allErrors: true
    });
    addFormats(ajv);
    return ajv;
}

function createSchemaValidator(ajv = createDefaultAjv()) {
    return {
        getValidator(schema) {
            const compiled =
                schema && "$id" in schema && typeof schema.$id === "string"
                    ? ajv.getSchema(schema.$id) || ajv.compile(schema)
                    : ajv.compile(schema);
            return (input) => {
                const valid = Boolean(compiled(input));
                if (valid) {
                    return { valid: true, data: input, errorMessage: undefined };
                }
                return {
                    valid: false,
                    data: undefined,
                    errorMessage: formatAjvErrors(compiled.errors)
                };
            };
        }
    };
}

module.exports = { createSchemaValidator, formatAjvErrors };
