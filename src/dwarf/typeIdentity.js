"use strict";

const { OP, invoke } = require("../elfWasm");
const { WASM_SESSION } = require("./parser");
const { hasLiveSession, openGraphSession } = require("./types");

const MAX_TOTAL_COMPARISON_NODES = 1 << 20;

function createTypeComparer(parsed) {
    const reused = hasLiveSession(parsed);
    const handle = reused ? parsed[WASM_SESSION].handle : openGraphSession(parsed);
    let total = 0;
    const recent = new Map();
    const compare = (left, right, omissions) => {
        const key = left + ":" + right;
        let result = recent.get(key);
        if (!result) {
            if (total >= MAX_TOTAL_COMPARISON_NODES) return false;
            const resp = invoke(OP.GRAPH_TYPE_COMPARE, {
                sessionId: handle.sessionId,
                left: left === undefined ? null : left,
                right: right === undefined ? null : right
            });
            total += resp.nodes;
            result = { same: resp.same, missing: { left: resp.leftOmissions, right: resp.rightOmissions } };
            if (recent.size >= 64) recent.delete(recent.keys().next().value);
            recent.set(key, result);
        }
        if (result.same && omissions) Object.assign(omissions, result.missing);
        return result.same;
    };
    compare.close = () => {
        if (!reused) handle.close();
    };
    return compare;
}

module.exports = {
    createTypeComparer
};
