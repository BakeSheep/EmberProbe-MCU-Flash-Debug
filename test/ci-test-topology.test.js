"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const yaml = require("yaml");
const { buildCppMatrixSuites } = require("../scripts/run-gdb-tests");

const workflow = yaml.parse(fs.readFileSync(path.resolve(__dirname, "../.github/workflows/ci.yml"), "utf8"));
const cpp = workflow.jobs["cpp-gdb"];
const cppCommands = cpp.steps.filter((step) => typeof step.run === "string").map((step) => step.run);
const printerSteps = Object.values(workflow.jobs).flatMap((job) =>
    job.steps.filter((step) => typeof step.run === "string" && step.run.includes("printer-modes.test.js"))
);

assert.deepStrictEqual(cpp.strategy.matrix.gcc, [14, 15]);
assert.ok(!cpp.strategy.matrix.include && !cpp.strategy.matrix.exclude, "all GCC compatibility combinations must run");
assert.strictEqual(cppCommands.filter((command) => command === "node scripts/run-gdb-tests.js --cpp-matrix").length, 1);
assert.deepStrictEqual(
    buildCppMatrixSuites().map((suite) => [suite.file, suite.env.CPP_STANDARD, suite.env.CPP_DWARF]),
    [
        ["test/gdb/cpp-paused.test.js", "17", "4"],
        ["test/gdb/cpp-paused.test.js", "17", "5"],
        ["test/gdb/cpp-paused.test.js", "20", "4"],
        ["test/gdb/cpp-paused.test.js", "20", "5"]
    ],
    "all eight GCC x C++ standard x DWARF combinations must run"
);
assert.strictEqual(printerSteps.length, 1, "printer modes must run in exactly one step");
assert.strictEqual(
    printerSteps[0].if,
    "matrix.gcc == 14",
    "printer modes must run once on GCC 14 instead of across the full GCC matrix"
);
assert.deepStrictEqual(workflow.jobs.check.strategy.matrix.os, ["windows-latest", "ubuntu-latest", "macos-latest"]);
assert.ok(workflow.jobs.quality.steps.some((step) => step.run === "npm run quality"));

console.log("CI GDB test topology passed");
