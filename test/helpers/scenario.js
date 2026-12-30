"use strict";
// Runs one named test scenario (sync or async) and prefixes any failure with its name,
// so a failing assertion identifies the scenario without a test framework.
function scenario(name, run) {
    const fail = (error) => {
        error.message = name + ": " + error.message;
        if (error.stack) error.stack = name + ": " + error.stack;
        throw error;
    };
    try {
        const result = run();
        return result && typeof result.then === "function" ? result.catch(fail) : result;
    } catch (error) {
        return fail(error);
    }
}
// Keep synchronous view tests synchronous, and release async fixtures only after the last assertion.
function withCleanup(run, cleanup) {
    let result;
    try {
        result = run();
    } catch (error) {
        cleanup();
        throw error;
    }
    if (result && typeof result.then === "function") return Promise.resolve(result).finally(cleanup);
    cleanup();
    return result;
}

async function withConnection(opening, run) {
    const connection = await opening;
    try {
        return await run(connection);
    } finally {
        await connection.close();
    }
}

module.exports = { withCleanup, withConnection, scenario };
