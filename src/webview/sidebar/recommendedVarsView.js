"use strict";
(function (root, factory) {
    if (typeof module === "object" && module.exports) module.exports = factory();
    else root.EmberProbeRecommendedVarsView = factory();
})(globalThis, function () {
    const RM_RECOMMENDED_PRESETS = [
        {
            id: "heavyA",
            labelZh: "重装 A 板（底盘）",
            labelEn: "Heavy-A (Chassis)",
            match: /heavy[_\-\s]?a|重装\s*a|底盘|chassis/i,
            vars: [
                "chassis_cmd_recv",
                "motor_lf",
                "motor_rf",
                "motor_lb",
                "motor_rb",
                "chassis_vx_ramp",
                "chassis_vy_ramp",
                "power_p_pred"
            ]
        },
        {
            id: "heavyC",
            labelZh: "重装 C 板（云台）",
            labelEn: "Heavy-C (Gimbal)",
            match: /heavy[_\-\s]?c|重装\s*c|云台|gimbal/i,
            vars: [
                "gimbal_cmd",
                "gimbal_fb_recv",
                "shoot_cmd",
                "pitch_motor",
                "yaw_motor",
                "chassis_cmd",
                "friction_l",
                "friction_r",
                "loader"
            ]
        },
        {
            id: "sentry",
            labelZh: "哨兵（双云台）",
            labelEn: "Sentry (Dual-Yaw)",
            match: /sentry|哨兵/i,
            vars: [
                "sentry_big_yaw_target_rad",
                "sentry_big_yaw_position_rad",
                "sentry_big_yaw_torque_nm",
                "sentry_big_yaw_world_rad",
                "sentry_rt_pitch_lqi_enable",
                "sentry_rt_pitch_lqi_kp",
                "sentry_rt_rotate_speed_dps",
                "chassis_power_limit_override_w",
                "gimbal_cmd",
                "shoot_cmd"
            ]
        },
        {
            id: "infantry",
            labelZh: "步兵（单板整车）",
            labelEn: "Infantry",
            match: /infantry|basic_framework|步兵/i,
            vars: [
                "chassis_cmd",
                "gimbal_cmd",
                "shoot_cmd",
                "pitch_motor",
                "yaw_motor",
                "motor_lf",
                "motor_rf",
                "motor_lb",
                "motor_rb",
                "loader"
            ]
        }
    ];

    function create({ document, liveBox, state, getLang, isTypesReady, onToggle, onWriteBack }) {
        let activeSlot = null;

        function detectPreset() {
            const hints = [
                activeSlot?.binding?.key,
                activeSlot?.binding?.label,
                activeSlot?.binding?.elf,
                activeSlot?.alias,
                document.querySelector('[data-command="mcu-vscode.selectElf"] .val')?.textContent || ""
            ]
                .filter(Boolean)
                .join(" ");

            for (const preset of RM_RECOMMENDED_PRESETS) {
                if (preset.match.test(hints)) return preset;
            }
            if (state.symbols.has("sentry_big_yaw_target_rad") || state.symbols.has("sentry_rt_rotate_speed_dps")) {
                return RM_RECOMMENDED_PRESETS.find((p) => p.id === "sentry");
            }
            if (state.symbols.has("chassis_cmd_recv") && !state.symbols.has("gimbal_cmd")) {
                return RM_RECOMMENDED_PRESETS.find((p) => p.id === "heavyA");
            }
            if (state.symbols.has("gimbal_cmd") && !state.symbols.has("motor_lf")) {
                return RM_RECOMMENDED_PRESETS.find((p) => p.id === "heavyC");
            }
            if (state.symbols.has("chassis_cmd") && state.symbols.has("gimbal_cmd")) {
                return RM_RECOMMENDED_PRESETS.find((p) => p.id === "infantry");
            }
            return null;
        }

        function render() {
            if (!liveBox) return;
            let box = document.getElementById("recommendedVarsBox");
            if (!box) {
                box = document.createElement("div");
                box.id = "recommendedVarsBox";
                box.className = "recommended-vars-box";
                const watchLabel = liveBox.previousElementSibling;
                if (watchLabel) watchLabel.before(box);
                else liveBox.before(box);
            }

            const preset = detectPreset();
            if (!preset || !state.symbols.size) {
                box.hidden = true;
                box.textContent = "";
                return;
            }

            const resolved = preset.vars.map((name) => state.symbols.get(name)).filter(Boolean);
            if (!resolved.length) {
                box.hidden = true;
                box.textContent = "";
                return;
            }

            const lang = getLang();
            const typesReady = isTypesReady();
            box.hidden = false;
            box.textContent = "";

            const head = document.createElement("div");
            head.className = "recommended-vars-head";
            const title = document.createElement("span");
            title.className = "recommended-vars-title";
            const slotTag = activeSlot?.alias
                ? ` · ${activeSlot.alias}`
                : Number.isInteger(activeSlot?.slot)
                  ? ` · ${lang === "zh" ? "槽位" : "Slot"} ${activeSlot.slot}`
                  : "";
            title.textContent =
                (lang === "zh" ? `推荐读取 · ${preset.labelZh}` : `Recommended · ${preset.labelEn}`) + slotTag;

            const watchedSet = new Set(state.watch.map((item) => item.name));
            const missing = resolved.filter((sym) => !watchedSet.has(sym.name));

            const headActions = document.createElement("span");
            headActions.className = "recommended-vars-actions";
            const addAllBtn = document.createElement("button");
            addAllBtn.type = "button";
            addAllBtn.className = "mini primary recommended-add-all";
            addAllBtn.disabled = !typesReady || missing.length === 0;
            addAllBtn.textContent =
                missing.length === 0
                    ? lang === "zh"
                        ? "已全部加入"
                        : "All added"
                    : lang === "zh"
                      ? `一键加入 (${missing.length})`
                      : `Add all (${missing.length})`;
            addAllBtn.onclick = () => {
                for (const sym of missing) onToggle(sym);
            };
            headActions.append(addAllBtn);

            if (typeof onWriteBack === "function") {
                const writeBackBtn = document.createElement("button");
                writeBackBtn.type = "button";
                writeBackBtn.className = "mini recommended-write-back";
                writeBackBtn.textContent = lang === "zh" ? "写回代码" : "Write Back";
                writeBackBtn.title =
                    lang === "zh"
                        ? "将当前实时读写的变量值写回 config/<robot>_2027/*.h（需确认）"
                        : "Write current live variable value back to config/<robot>_2027/*.h";
                writeBackBtn.onclick = () => {
                    const liveItems = [];
                    for (const item of state.write || []) {
                        if (Number.isFinite(Number(item.value))) {
                            liveItems.push({ name: item.name, value: Number(item.value), source: "write" });
                        }
                    }
                    for (const item of state.watch || []) {
                        const v = state.values?.get?.(item.name);
                        const num = typeof v === "number" ? v : Number(v?.value ?? v?.raw);
                        if (Number.isFinite(num) && !liveItems.some((x) => x.name === item.name)) {
                            liveItems.push({ name: item.name, value: num, source: "watch" });
                        }
                    }
                    onWriteBack({ presetId: preset.id, items: liveItems });
                };
                headActions.append(writeBackBtn);
            }
            head.append(title, headActions);

            const chips = document.createElement("div");
            chips.className = "recommended-vars-chips";
            for (const sym of resolved) {
                const watched = watchedSet.has(sym.name);
                const btn = document.createElement("button");
                btn.type = "button";
                btn.className = "recommended-var-chip" + (watched ? " active" : "");
                btn.disabled = !typesReady || !!sym.layoutError;
                btn.textContent = (watched ? "✓ " : "+ ") + sym.name;
                btn.title = watched
                    ? lang === "zh"
                        ? "点击移出实时读取"
                        : "Click to remove from live watch"
                    : lang === "zh"
                      ? "点击加入实时读取"
                      : "Click to add to live watch";
                btn.onclick = () => onToggle(sym);
                chips.appendChild(btn);
            }

            box.append(head, chips);
        }

        return {
            render,
            setActiveSlot(slotCtx) {
                activeSlot = slotCtx || null;
                render();
            }
        };
    }

    return { create };
});
