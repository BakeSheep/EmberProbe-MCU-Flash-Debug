"use strict";
const assert = require("assert");

// Check only the named fields. Preserve strict identity and allow class accessors.
function assertFields(actual, expected) {
    for (const [field, value] of Object.entries(expected)) {
        try {
            assert.strictEqual(actual[field], value);
        } catch (error) {
            error.message = field + ": " + error.message;
            throw error;
        }
    }
}

// Keep order, length, duplicates and the complete diff when checking a projected list.
function assertColumn(rows, field, expected, message) {
    assert.deepStrictEqual(
        rows.map((row) => row[field]),
        expected,
        message
    );
}

function rejectsCode(operation, code, message) {
    return assert.rejects(operation, { code }, message);
}

function throwsCode(operation, code, message) {
    assert.throws(operation, { code }, message);
}

module.exports = { assertFields, assertColumn, rejectsCode, throwsCode };
