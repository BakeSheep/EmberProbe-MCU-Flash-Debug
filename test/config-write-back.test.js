"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const {
    scoreMacroMatch,
    formatNumericReplacement,
    findConfigMacroCandidates,
    applyConfigMacroUpdate
} = require("../src/services/configWriteBack");

test("scoreMacroMatch ranks exact and token matches cleanly", () => {
    assert.equal(scoreMacroMatch("sentry_rt_pitch_lqi_kp", "SENTRY_RT_PITCH_LQI_KP"), 100);
    assert.ok(scoreMacroMatch("yaw_kd_near", "YAW_KD_NEAR") === 100);
    assert.ok(scoreMacroMatch("yaw_speed_kp", "YAW_SPEED_KP_LOW") >= 70);
    assert.equal(scoreMacroMatch("unrelated_foo", "PITCH_HORIZON_ECD"), 0);
});

test("formatNumericReplacement preserves float suffix and integer style", () => {
    assert.equal(formatNumericReplacement(6.25, "5.8", "f"), "6.25f");
    assert.equal(formatNumericReplacement(42, "40.0", "f"), "42.0f");
    assert.equal(formatNumericReplacement(1835.4, "1800", ""), "1835");
});

test("findConfigMacroCandidates and applyConfigMacroUpdate edit config header preserving comments", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ep-wb-"));
    try {
        const cfgDir = path.join(tmp, "config", "infantry_2027");
        await fs.mkdir(cfgDir, { recursive: true });
        const header = path.join(cfgDir, "config_gimbal.h");
        await fs.writeFile(
            header,
            [
                "#pragma once",
                "#define YAW_KD_NEAR (5.8f) /* near damping */",
                "#define YAW_SPEED_KP_LOW 20.0f",
                ""
            ].join("\n"),
            "utf8"
        );

        const cands = await findConfigMacroCandidates({
            workspaceRoot: tmp,
            presetId: "infantry",
            symbolName: "yaw_kd_near",
            value: 6.4
        });
        assert.equal(cands.length, 1);
        assert.equal(cands[0].macro, "YAW_KD_NEAR");
        assert.equal(cands[0].newValue, "6.4f");

        await applyConfigMacroUpdate(cands[0]);
        const updated = await fs.readFile(header, "utf8");
        assert.ok(updated.includes("#define YAW_KD_NEAR (6.4f) /* near damping */"));
        assert.ok(updated.includes("#define YAW_SPEED_KP_LOW 20.0f"));
    } finally {
        await fs.rm(tmp, { recursive: true, force: true });
    }
});
