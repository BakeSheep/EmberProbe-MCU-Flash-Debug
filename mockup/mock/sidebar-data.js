/*
 * Fake extension-host payloads for the EmberProbe sidebar webview.
 * Runs inside the mock shell page (browser) and can also be required by Node
 * tooling (smoke test) because of the UMD wrapper.
 */
(function (root, factory) {
    if (typeof module === "object" && module.exports) module.exports = factory();
    else root.EmberProbeSidebarData = factory();
})(globalThis, function () {
    "use strict";

    var VERSION = "mock-elf-8f3c21";
    var SVD_PATH = "C:\\Users\\dev\\.emberprobe\\svd\\STM32F407.svd";
    var ELF_PATH = "C:\\Users\\dev\\EmberProbeDemo\\build\\Debug\\EmberProbeDemo.elf";

    /* ------------------------------------------------------------------ symbols */

    function scalar(name, address, size, typeName, watchType, extra) {
        return Object.assign(
            {
                name: name,
                displayName: name,
                address: address,
                size: size,
                typeName: typeName,
                watchType: watchType,
                isComposite: false,
                hasDwarfWriteType: /^(u|i|f)\d+$/.test(watchType)
            },
            extra || {}
        );
    }

    function arrayLayout(typeName, watchType, count) {
        var width = /64/.test(watchType) ? 8 : /16/.test(watchType) ? 2 : /8/.test(watchType) ? 1 : 4;
        return {
            kind: "array",
            typeName: typeName,
            byteSize: width * count,
            totalElements: count,
            elementType: { typeName: typeName.replace(/\[.*\]/, ""), watchType: watchType, byteSize: width }
        };
    }

    function structMember(name, offset, watchType, typeName) {
        return { name: name, offset: offset, watchType: watchType, typeName: typeName };
    }

    var IMU_LAYOUT = {
        kind: "struct",
        typeName: "imu_sample_t",
        byteSize: 32,
        members: [
            { name: "accel", offset: 0, compositeLayout: arrayLayout("float[3]", "f32", 3) },
            { name: "gyro", offset: 12, compositeLayout: arrayLayout("float[3]", "f32", 3) },
            structMember("temp", 24, "f32", "float"),
            structMember("timestamp", 28, "u32", "uint32_t")
        ]
    };

    var ADC_LAYOUT = arrayLayout("uint16_t[16]", "u16", 16);

    var MOTOR_MODE_ENUM = {
        typeName: "motor_mode_t",
        entries: [
            { name: "MODE_FAULT", value: "-1" },
            { name: "MODE_IDLE", value: "0" },
            { name: "MODE_RUN", value: "1" },
            { name: "MODE_BRAKE", value: "2" }
        ]
    };
    var APP_STATE_ENUM = {
        typeName: "app::State",
        entries: [
            { name: "app::State::Idle", value: "0" },
            { name: "app::State::Active", value: "3" },
            { name: "app::State::Ready", value: "3" }
        ]
    };

    var SENSOR_LAYOUT = {
        kind: "struct",
        typeName: "sensor_t",
        byteSize: 12,
        members: [
            structMember("id", 0, "u16", "uint16_t"),
            structMember("value", 4, "f32", "float"),
            structMember("mode", 8, "i8", "motor_mode_t")
        ]
    };

    // Type graph of `sensor_t *`, what the extension sends so a pointer row can open onto its target.
    var SENSOR_POINTER_GRAPH = {
        root: 4,
        types: [
            { kind: "scalar", typeName: "uint16_t", byteSize: 2, watchType: "u16" },
            { kind: "scalar", typeName: "float", byteSize: 4, watchType: "f32" },
            { kind: "scalar", typeName: "motor_mode_t", byteSize: 1, watchType: "i8" },
            {
                kind: "class",
                typeName: "sensor_t",
                byteSize: 12,
                fields: [
                    { name: "id", type: 0, offset: 0 },
                    { name: "value", type: 1, offset: 4 },
                    { name: "mode", type: 2, offset: 8 }
                ]
            },
            { kind: "pointer", typeName: "sensor_t *", byteSize: 4, target: 3, pointerTarget: "data" }
        ]
    };

    var MOTOR_GRAPH = {
        root: 9,
        types: [
            { kind: "scalar", typeName: "float", byteSize: 4, watchType: "f32" },
            { kind: "scalar", typeName: "app::State", byteSize: 1, watchType: "u8" },
            { kind: "pointer", typeName: "void (**)(void)", byteSize: 4, target: 0, pointerTarget: "function" },
            {
                kind: "class",
                typeName: "std::atomic<float>",
                stdSummary: { kind: "value", targets: ["_M_fp"] },
                fields: [{ name: "_M_fp", memberRole: "internal", type: 0 }]
            },
            { kind: "pointer", typeName: "Driver *", byteSize: 4, target: 0, pointerTarget: "incomplete" },
            {
                kind: "class",
                typeName: "std::unique_ptr<Driver>",
                stdSummary: { kind: "value", targets: ["_M_head_impl"] },
                fields: [{ name: "_M_head_impl", memberRole: "internal", type: 4 }]
            },
            { kind: "pointer", typeName: "void (*)(void)", byteSize: 4, target: 0, pointerTarget: "function" },
            {
                kind: "class",
                typeName: "std::function<void()>",
                stdSummary: { kind: "function", targets: ["_M_invoker"], presence: ["_M_manager"] },
                fields: [
                    { name: "_M_invoker", memberRole: "internal", type: 6 },
                    { name: "_M_manager", memberRole: "internal", type: 6 }
                ]
            },
            { kind: "pointer", typeName: "const char *", byteSize: 4, target: 0, pointerTarget: "data" },
            {
                kind: "class",
                typeName: "app::Motor",
                byteSize: 48,
                fields: [
                    { name: "_vptr.Motor", memberRole: "artificial", type: 2, offset: 0 },
                    { name: "name", type: 8, offset: 4 },
                    { name: "state", type: 1, offset: 8 },
                    { name: "speed", type: 3, offset: 12 },
                    { name: "driver", type: 5, offset: 16 },
                    { name: "on_fault", type: 7, offset: 20 }
                ]
            }
        ]
    };

    function composite(name, address, size, typeName, layout, extra) {
        return Object.assign(
            {
                name: name,
                displayName: name,
                address: address,
                size: size,
                typeName: typeName,
                watchType: "",
                isComposite: true,
                hasRuntimeLayout: false,
                hasDwarfWriteType: false,
                compositeLayout: layout
            },
            extra || {}
        );
    }

    var RPM_TYPE = { kind: "scalar", typeName: "uint16_t", byteSize: 2, watchType: "u16" };
    function rpmGraph(type) {
        return { root: 1, types: [RPM_TYPE, type] };
    }
    function rpmContainer(name, address, byteSize, stl) {
        var typeName = "std::" + stl + "<uint16_t>";
        var runtimeLayout = rpmGraph({
            kind: "class",
            typeName: typeName,
            byteSize: byteSize,
            fields: [],
            stl: stl,
            args: [0]
        });
        var layout = {
            kind: "class",
            typeName: typeName,
            byteSize: byteSize,
            members: [],
            runtimeLayout: runtimeLayout
        };
        return composite(name, address, byteSize, typeName, layout, {
            hasRuntimeLayout: true,
            runtimeLayout: runtimeLayout
        });
    }

    var SYMBOLS = [
        scalar("g_sensor_temp", 0x20000040, 4, "float", "f32"),
        scalar("g_motor_rpm", 0x20000044, 2, "uint16_t", "u16"),
        scalar("g_bus_voltage", 0x20000048, 4, "float", "f32"),
        scalar("g_bus_current", 0x2000004c, 4, "float", "f32"),
        scalar("g_error_count", 0x20000050, 4, "uint32_t", "u32"),
        scalar("g_warn_count", 0x20000054, 2, "uint16_t", "u16"),
        scalar("g_state", 0x20000058, 1, "uint8_t", "u8"),
        scalar("g_target_rpm", 0x20000060, 2, "uint16_t", "u16"),
        scalar("g_pid_kp", 0x20000064, 4, "float", "f32"),
        scalar("g_pid_ki", 0x20000068, 4, "float", "f32"),
        scalar("g_pid_kd", 0x2000006c, 4, "float", "f32"),
        scalar("g_setpoint", 0x20000070, 4, "float", "f32"),
        scalar("g_measured", 0x20000074, 4, "float", "f32"),
        scalar("g_pwm_duty", 0x20000078, 2, "uint16_t", "u16"),
        scalar("g_uart_tx_count", 0x2000007c, 4, "uint32_t", "u32"),
        scalar("g_uart_rx_count", 0x20000080, 4, "uint32_t", "u32"),
        scalar("g_can_last_id", 0x20000084, 4, "uint32_t", "u32"),
        scalar("g_watchdog_kick", 0x20000088, 4, "uint32_t", "u32"),
        scalar("g_heap_used", 0x2000008c, 4, "uint32_t", "u32"),
        scalar("g_stack_high_water", 0x20000090, 4, "uint32_t", "u32"),
        scalar("g_loop_time_us", 0x20000094, 4, "uint32_t", "u32"),
        scalar("g_control_dt", 0x20000098, 4, "float", "f32"),
        scalar("g_temp_limit", 0x2000009c, 4, "const float", "f32", { isConst: true }),
        scalar("g_motor_enabled", 0x200000a0, 1, "bool", "u8", { isBoolean: true }),
        scalar("g_debug_counter", 0x200000a4, 4, "uint32_t", "u32"),
        scalar("system_core_clock", 0x200000a8, 4, "uint32_t", "u32"),
        scalar("SystemCoreClock", 0x200000ac, 4, "uint32_t", "u32"),
        composite("g_adc_samples", 0x200000c0, 32, "uint16_t[16]", ADC_LAYOUT),
        composite("g_imu", 0x20000100, 32, "imu_sample_t", IMU_LAYOUT),
        // Enums: the host sends each sample's enumText; the page only shows it.
        scalar("g_motor_mode", 0x200000b0, 1, "motor_mode_t", "i8", { isEnum: true, enumInfo: MOTOR_MODE_ENUM }),
        scalar("g_app_state", 0x200000b1, 1, "app::State", "u8", { isEnum: true, enumInfo: APP_STATE_ENUM }),
        // Pointers: the cell shows the target the host resolved; a data pointer opens onto its target.
        scalar("g_active_sensor", 0x200000b4, 4, "sensor_t *", "u32", {
            isPointer: true,
            pointerTarget: "data",
            hasRuntimeLayout: true,
            hasDwarfWriteType: false,
            runtimeLayout: SENSOR_POINTER_GRAPH
        }),
        scalar("g_on_fault", 0x200000b8, 4, "void (*)(int)", "u32", {
            isPointer: true,
            pointerTarget: "function",
            hasDwarfWriteType: false
        }),
        scalar("g_banner", 0x200000bc, 4, "const char *", "u32", {
            isPointer: true,
            pointerTarget: "data",
            hasDwarfWriteType: false
        }),
        scalar("g_pending", 0x200000a8, 4, "sensor_t *", "u32", {
            isPointer: true,
            pointerTarget: "data",
            hasDwarfWriteType: false
        }),
        scalar("g_target_rpm_ref", 0x20000230, 4, "uint16_t &", "u16", {
            isReference: true,
            hasRuntimeLayout: true,
            hasDwarfWriteType: false,
            runtimeLayout: rpmGraph({ kind: "reference", typeName: "uint16_t &", byteSize: 4, target: 0 })
        }),
        rpmContainer("g_rpm_history", 0x20000234, 12, "vector"),
        rpmContainer("g_speed_limit", 0x20000240, 4, "optional"),
        composite("g_sensors", 0x20000200, 36, "sensor_t[3]", {
            kind: "array",
            typeName: "sensor_t[3]",
            byteSize: 36,
            totalElements: 3,
            elementType: { typeName: "sensor_t", byteSize: 12, compositeLayout: SENSOR_LAYOUT }
        }),
        // A C++ object read through its type graph: library members show as one row, internals stay hidden.
        Object.assign(composite("g_motor", 0x20000300, 48, "app::Motor", null), {
            displayName: "g_motor",
            hasRuntimeLayout: true,
            runtimeLayout: MOTOR_GRAPH
        })
    ];

    function symbolFor(name) {
        return (
            SYMBOLS.find(function (symbol) {
                return symbol.name === name;
            }) || null
        );
    }

    // Scalar member paths the mock accepts from the write list: the host resolves a path's type before storing it.
    var MEMBER_TYPES = {};
    function collectLayoutTypes(layout, path) {
        if (!layout) return;
        (layout.members || []).forEach(function (member) {
            var memberPath = member.name ? path + "." + member.name : path;
            if (member.compositeLayout) collectLayoutTypes(member.compositeLayout, memberPath);
            else if (member.watchType) MEMBER_TYPES[memberPath] = member.watchType;
        });
        if (layout.kind === "array" && layout.elementType) {
            for (var index = 0; index < (layout.totalElements || 0); index++) {
                var elementPath = path + "[" + index + "]";
                if (layout.elementType.compositeLayout)
                    collectLayoutTypes(layout.elementType.compositeLayout, elementPath);
                else if (layout.elementType.watchType) MEMBER_TYPES[elementPath] = layout.elementType.watchType;
            }
        }
    }
    SYMBOLS.forEach(function (symbol) {
        if (symbol.compositeLayout) collectLayoutTypes(symbol.compositeLayout, symbol.name);
    });
    // Visible runtime scalar leaves carry their sampled storage address.
    MEMBER_TYPES["g_motor.speed._M_fp"] = "f32";
    MEMBER_TYPES["g_active_sensor.value.value"] = "f32";

    // The type phase the extension posts for both pages (src/services/elfViewController.js).
    function variableTypes() {
        return SYMBOLS.map(function (symbol) {
            return Object.assign(
                {
                    name: symbol.name,
                    displayName: symbol.displayName,
                    typeName: symbol.typeName,
                    watchType: symbol.watchType,
                    isComposite: !!symbol.isComposite,
                    hasRuntimeLayout: !!symbol.hasRuntimeLayout,
                    unsupportedReason: symbol.unsupportedReason || "",
                    hasDwarfWriteType: !!symbol.hasDwarfWriteType,
                    sourceFile: "",
                    origin: "user"
                },
                symbol.enumInfo ? { enumInfo: symbol.enumInfo, isEnum: true } : {},
                symbol.isBoolean ? { isBoolean: true } : {},
                symbol.isConst ? { isConst: true } : {},
                symbol.isPointer ? { isPointer: true, pointerTarget: symbol.pointerTarget } : {},
                symbol.isReference ? { isReference: true } : {}
            );
        });
    }

    // What resolveCompositeLayout answers: a composite's layout, or the type graph a pointer opens onto.
    function layoutResult(name) {
        var symbol = SYMBOLS.find(function (item) {
            return item.name === name;
        });
        if (symbol && symbol.isComposite && symbol.compositeLayout) return { layout: symbol.compositeLayout };
        if (symbol && symbol.runtimeLayout) return { layout: { runtimeLayout: symbol.runtimeLayout } };
        return { error: "未找到复合布局" };
    }

    /* ------------------------------------------------------------- watch lists */

    function watchItem(name) {
        var symbol = SYMBOLS.filter(function (entry) {
            return entry.name === name;
        })[0];
        if (!symbol) throw new Error("Unknown mock symbol: " + name);
        if (symbol.isComposite)
            return Object.assign(
                {
                    name: symbol.name,
                    displayName: symbol.displayName,
                    address: symbol.address,
                    size: symbol.size,
                    type: "",
                    isComposite: true,
                    compositeLayout: symbol.compositeLayout
                },
                symbol.runtimeLayout ? { typeName: symbol.typeName, runtimeLayout: symbol.runtimeLayout } : {}
            );
        // The display fields the extension keeps on a watch item (src/validation.js).
        var extra = {};
        ["enumInfo", "isBoolean", "isPointer", "pointerTarget", "isReference"].forEach(function (key) {
            if (symbol[key] !== undefined) extra[key] = symbol[key];
        });
        if (symbol.isPointer || symbol.isReference) extra.typeName = symbol.typeName;
        if (symbol.isReference) extra.runtimeLayout = symbol.runtimeLayout;
        return Object.assign(
            {
                name: symbol.name,
                displayName: symbol.displayName,
                address: symbol.address,
                size: symbol.size,
                type: symbol.watchType
            },
            extra
        );
    }

    function sidebarWatchList() {
        return ["g_sensor_temp", "g_motor_rpm", "g_bus_voltage", "g_imu"].map(watchItem);
    }

    function sidebarWriteList() {
        return [
            Object.assign(watchItem("g_target_rpm"), { min: 0, max: 3000 }),
            Object.assign(watchItem("g_pid_kp"), { min: 0, max: 5 })
        ];
    }

    function graphWatchList() {
        return ["g_sensor_temp", "g_motor_rpm", "g_bus_voltage"].map(watchItem);
    }

    /* ------------------------------------------------------------------- memory */

    function memoryAnalysis() {
        return {
            type: "memoryAnalysis",
            state: "ready",
            requestId: Date.now(),
            result: {
                elf: { path: ELF_PATH },
                flash: { total: 917504, estimated: false },
                ram: { total: 42880, estimated: true },
                regions: [
                    {
                        name: "FLASH",
                        used: 917504,
                        capacity: 1048576,
                        percent: 87.5,
                        sectionBytes: 917504,
                        sections: [
                            {
                                name: ".isr_vector",
                                runtimeAddress: "0x08000000",
                                loadAddress: "0x08000000",
                                size: 372,
                                role: "runtime",
                                address: "0x08000000"
                            },
                            {
                                name: ".text",
                                runtimeAddress: "0x080000cc",
                                loadAddress: "0x080000cc",
                                size: 764120,
                                role: "runtime",
                                address: "0x080000cc"
                            },
                            {
                                name: ".rodata",
                                runtimeAddress: "0x080ba9d4",
                                loadAddress: "0x080ba9d4",
                                size: 142836,
                                role: "runtime",
                                address: "0x080ba9d4"
                            },
                            {
                                name: ".ARM.extab",
                                runtimeAddress: "0x080ddb88",
                                loadAddress: "0x080ddb88",
                                size: 1120,
                                role: "runtime",
                                address: "0x080ddb88"
                            },
                            {
                                name: ".ARM",
                                runtimeAddress: "0x080ddff0",
                                loadAddress: "0x080ddff0",
                                size: 8280,
                                role: "runtime",
                                address: "0x080ddff0"
                            },
                            {
                                name: ".data",
                                runtimeAddress: "0x20000000",
                                loadAddress: "0x080dfff8",
                                size: 776,
                                role: "load",
                                address: "0x080dfff8"
                            }
                        ]
                    },
                    {
                        name: "RAM",
                        used: 42880,
                        capacity: 131072,
                        percent: 32.7,
                        sectionBytes: 42880,
                        sections: [
                            {
                                name: ".data",
                                runtimeAddress: "0x20000000",
                                loadAddress: "0x080dfff8",
                                size: 776,
                                role: "runtime",
                                address: "0x20000000"
                            },
                            {
                                name: ".bss",
                                runtimeAddress: "0x2000030c",
                                loadAddress: "—",
                                size: 35456,
                                role: "runtime",
                                address: "0x2000030c"
                            },
                            {
                                name: ".heap",
                                runtimeAddress: "0x20008dc0",
                                loadAddress: "—",
                                size: 4096,
                                role: "runtime",
                                address: "0x20008dc0"
                            },
                            {
                                name: ".stack",
                                runtimeAddress: "0x20009dc0",
                                loadAddress: "—",
                                size: 2552,
                                role: "runtime",
                                address: "0x20009dc0"
                            }
                        ]
                    },
                    {
                        name: "CCMRAM",
                        used: 1088,
                        capacity: 65536,
                        percent: 1.66,
                        sectionBytes: 1088,
                        sections: [
                            {
                                name: ".ccmram",
                                runtimeAddress: "0x10000000",
                                loadAddress: "—",
                                size: 1088,
                                role: "runtime",
                                address: "0x10000000"
                            }
                        ]
                    }
                ],
                diagnostics: [],
                source: {
                    elf: { path: ELF_PATH },
                    mapFile: "C:\\Users\\dev\\EmberProbeDemo\\build\\Debug\\EmberProbeDemo.map"
                },
                topSymbols: [
                    { name: "g_adc_samples", displayName: "g_adc_samples", section: ".bss", size: 32 },
                    { name: "g_imu", displayName: "g_imu", section: ".bss", size: 32 },
                    { name: "g_motor_state", displayName: "g_motor_state", section: ".bss", size: 24 },
                    { name: "g_uart_rx_buffer", displayName: "g_uart_rx_buffer", section: ".bss", size: 1024 },
                    { name: "g_can_filter", displayName: "g_can_filter", section: ".data", size: 16 },
                    { name: "g_pid_kp", displayName: "g_pid_kp", section: ".data", size: 4 }
                ]
            }
        };
    }

    /* --------------------------------------------------------------- chip info */

    function chipInfo() {
        return {
            type: "chipInfo",
            info: {
                core: "Cortex-M4",
                coreRevision: "r0p1",
                deviceId: "0x1007 0x6435",
                revId: "0x1007",
                designer: "STMicroelectronics",
                designerCode: "JEP106:020 STMicroelectronics",
                romDesigner: "",
                romPart: "0x435",
                flashSize: "1024 KB",
                endian: "little",
                uid: "0x002E 004D 3038 5157 3236 3813",
                targetState: "running",
                haltReason: "",
                pc: "",
                sp: "",
                lr: "",
                probe: "J-Link",
                probeName: "J-Link V11",
                probeVersion: "V11 compiled Nov 24 2024 10:12:05",
                transport: "SWD",
                clock: "4000 kHz",
                voltage: "3.30 V",
                targetName: "STM32F407ZGTx",
                authenticity: "genuine",
                series: "STM32F4",
                chip: "STM32F407ZG",
                readAt: Date.now() - 45000,
                stateError: ""
            }
        };
    }

    function chipInfoStatus(state, key) {
        return { type: "chipInfoStatus", state: state, key: key || "" };
    }

    /* --------------------------------------------------------------------- rtos */

    var RTOS_SESSION = "mock-debug-session-1";

    function rtosDebugStatus(state, stopEpoch) {
        return {
            type: "rtosDebugStatus",
            state: state,
            stopEpoch: stopEpoch || 0,
            inspectionEpoch: 1,
            sessionId: state === "none" ? "" : RTOS_SESSION,
            supported: state !== "none",
            sessions:
                state === "none"
                    ? []
                    : [{ id: RTOS_SESSION, name: "EmberProbe (J-Link)", serverGroup: "Cortex-M4", targetProcessor: 0 }]
        };
    }

    function rtosSnapshot(stopEpoch) {
        function task(name, state, priority, base, tcb, stackBase, savedSp, total, unused, runtime) {
            return {
                taskKey: name + ":" + tcb,
                name: name,
                state: state,
                priority: priority,
                basePriority: base,
                tcbAddress: tcb,
                threadId: "",
                stack: {
                    baseAddress: stackBase,
                    savedPointer: savedSp,
                    totalBytes: total,
                    fillEstimate: { complete: true, usedPercent: ((total - unused) / total) * 100, unusedBytes: unused }
                },
                runtime: { counter: runtime }
            };
        }
        return {
            type: "rtosSnapshot",
            sessionId: RTOS_SESSION,
            stopEpoch: stopEpoch,
            inspectionEpoch: 1,
            partial: false,
            diagnostics: [],
            tasks: [
                task("IDLE", "Ready", 0, 0, "0x20000210", "0x20001000", "0x200011d0", 512, 428, 1284421),
                task("Tmr Svc", "Blocked", 2, 2, "0x20000298", "0x20001200", "0x200012e4", 512, 356, 88114),
                task("SensorTask", "Blocked", 4, 4, "0x20000320", "0x20001400", "0x20001508", 1024, 772, 302118),
                task("ControlTask", "Running", 5, 5, "0x200003a8", "0x20001800", "0x2000189c", 1024, 624, 664022),
                task("CommsTask", "Blocked", 3, 3, "0x20000430", "0x20001c00", "0x20001d44", 2048, 1610, 201775),
                task("LoggerTask", "Suspended", 1, 1, "0x200004b8", "0x20002400", "0x200024f8", 1024, 940, 12987)
            ]
        };
    }

    /* -------------------------------------------------------------- peripherals */

    function field(name, bitOffset, bitWidth, access, extra) {
        return Object.assign(
            {
                name: name,
                path: "", // filled by register builder
                description: name,
                bitOffset: bitOffset,
                bitWidth: bitWidth,
                access: access
            },
            extra || {}
        );
    }

    function reg(base, name, offset, access, fields, description) {
        var path = base + "." + name;
        var mapped = (fields || []).map(function (item) {
            return Object.assign({}, item, { path: path + "." + item.name });
        });
        return {
            path: path,
            name: name,
            description: description || name,
            address: "0x" + (offset | 0).toString(16).toUpperCase(),
            size: 32,
            access: access,
            fields: mapped
        };
    }

    function bits(prefix, count, width, access, start) {
        var list = [];
        for (var i = 0; i < count; i++) list.push(field(prefix + i, (start || 0) + i * width, width, access));
        return list;
    }

    function gpioRegisters(port) {
        return [
            reg(port, "MODER", 0x00, "read-write", bits("MODER", 16, 2, "read-write")),
            reg(port, "OTYPER", 0x04, "read-write", bits("OT", 16, 1, "read-write")),
            reg(port, "OSPEEDR", 0x08, "read-write", bits("OSPEEDR", 16, 2, "read-write")),
            reg(port, "PUPDR", 0x0c, "read-write", bits("PUPDR", 16, 2, "read-write")),
            reg(port, "IDR", 0x10, "read-only", bits("IDR", 16, 1, "read-only")),
            reg(port, "ODR", 0x14, "read-write", bits("ODR", 16, 1, "read-write")),
            reg(
                port,
                "BSRR",
                0x18,
                "write-only",
                bits("BS", 16, 1, "write-only").concat(bits("BR", 16, 1, "write-only", 16))
            ),
            reg(port, "AFRL", 0x20, "read-write", bits("AFRL", 8, 4, "read-write")),
            reg(port, "AFRH", 0x24, "read-write", bits("AFRH", 8, 4, "read-write"))
        ];
    }

    var PERIPHERALS = [
        { name: "GPIOA", description: "General-purpose I/Os (port A)", registers: gpioRegisters("GPIOA") },
        {
            name: "TIM2",
            description: "Advanced-timer / general-purpose timer 2",
            registers: [
                reg("TIM2", "CR1", 0x00, "read-write", [
                    field("CEN", 0, 1, "read-write", {
                        enumerations: [
                            { name: "Disabled", value: 0 },
                            { name: "Enabled", value: 1 }
                        ]
                    }),
                    field("UDIS", 1, 1, "read-write"),
                    field("URS", 2, 1, "read-write"),
                    field("OPM", 3, 1, "read-write"),
                    field("DIR", 4, 1, "read-write", {
                        enumerations: [
                            { name: "Up", value: 0 },
                            { name: "Down", value: 1 }
                        ]
                    }),
                    field("CMS", 5, 2, "read-write"),
                    field("ARPE", 7, 1, "read-write"),
                    field("CKD", 8, 2, "read-write")
                ]),
                reg("TIM2", "SR", 0x10, "read-write", [
                    field("UIF", 0, 1, "read-write"),
                    field("CC1IF", 1, 1, "read-write"),
                    field("CC2IF", 2, 1, "read-write"),
                    field("CC3IF", 3, 1, "read-write"),
                    field("CC4IF", 4, 1, "read-write"),
                    field("TIF", 6, 1, "read-write")
                ]),
                reg("TIM2", "EGR", 0x14, "write-only", [
                    field("UG", 0, 1, "write-only"),
                    field("CC1G", 1, 1, "write-only")
                ]),
                reg("TIM2", "CNT", 0x24, "read-write", [field("CNT", 0, 32, "read-write")]),
                reg("TIM2", "PSC", 0x28, "read-write", [field("PSC", 0, 16, "read-write")]),
                reg("TIM2", "ARR", 0x2c, "read-write", [field("ARR", 0, 16, "read-write")]),
                reg("TIM2", "CCR1", 0x34, "read-write", [field("CCR1", 0, 16, "read-write")])
            ]
        },
        {
            name: "USART1",
            description: "Universal synchronous asynchronous receiver transmitter",
            registers: [
                reg("USART1", "SR", 0x00, "read-only", [
                    field("PE", 0, 1, "read-only"),
                    field("FE", 1, 1, "read-only"),
                    field("NE", 2, 1, "read-only"),
                    field("ORE", 3, 1, "read-only"),
                    field("IDLE", 4, 1, "read-only"),
                    field("RXNE", 5, 1, "read-only"),
                    field("TC", 6, 1, "read-only"),
                    field("TXE", 7, 1, "read-only"),
                    field("LBD", 8, 1, "read-only"),
                    field("CTS", 9, 1, "read-only")
                ]),
                reg("USART1", "DR", 0x04, "read-write", [field("DR", 0, 9, "read-write")]),
                reg("USART1", "BRR", 0x08, "read-write", [
                    field("DIV_Fraction", 0, 4, "read-write"),
                    field("DIV_Mantissa", 4, 12, "read-write")
                ]),
                reg("USART1", "CR1", 0x0c, "read-write", [
                    field("SBK", 0, 1, "read-write"),
                    field("RWU", 1, 1, "read-write"),
                    field("RE", 2, 1, "read-write"),
                    field("TE", 3, 1, "read-write"),
                    field("IDLEIE", 4, 1, "read-write"),
                    field("RXNEIE", 5, 1, "read-write"),
                    field("TCIE", 6, 1, "read-write"),
                    field("TXEIE", 7, 1, "read-write"),
                    field("PEIE", 8, 1, "read-write"),
                    field("PS", 9, 1, "read-write"),
                    field("PCE", 10, 1, "read-write"),
                    field("WAKE", 11, 1, "read-write"),
                    field("M", 12, 1, "read-write"),
                    field("UE", 13, 1, "read-write"),
                    field("OVER8", 15, 1, "read-write")
                ]),
                reg("USART1", "CR2", 0x10, "read-write", [field("STOP", 12, 2, "read-write")]),
                reg("USART1", "CR3", 0x14, "read-write", [
                    field("EIE", 0, 1, "read-write"),
                    field("HDSEL", 3, 1, "read-write")
                ]),
                reg("USART1", "GTPR", 0x18, "read-write", [
                    field("PSC", 0, 8, "read-write"),
                    field("GT", 8, 8, "read-write")
                ])
            ]
        },
        {
            name: "ADC1",
            description: "12-bit analog-to-digital converter",
            registers: [
                reg("ADC1", "SR", 0x00, "read-write", [
                    field("AWD", 0, 1, "read-write"),
                    field("EOC", 1, 1, "read-write"),
                    field("JEOC", 2, 1, "read-write"),
                    field("JSTRT", 3, 1, "read-write"),
                    field("STRT", 4, 1, "read-write"),
                    field("OVR", 5, 1, "read-write")
                ]),
                reg("ADC1", "CR1", 0x04, "read-write", [
                    field("AWDCH", 0, 5, "read-write"),
                    field("EOCIE", 5, 1, "read-write"),
                    field("AWDIE", 6, 1, "read-write"),
                    field("JEOCIE", 7, 1, "read-write"),
                    field("SCAN", 8, 1, "read-write"),
                    field("AWDSGL", 9, 1, "read-write"),
                    field("JAUTO", 10, 1, "read-write"),
                    field("DISCEN", 11, 1, "read-write"),
                    field("JDISCEN", 12, 1, "read-write"),
                    field("DISCNUM", 13, 3, "read-write"),
                    field("RES", 24, 2, "read-write"),
                    field("OVRIE", 26, 1, "read-write")
                ]),
                reg("ADC1", "CR2", 0x08, "read-write", [
                    field("ADON", 0, 1, "read-write"),
                    field("CONT", 1, 1, "read-write"),
                    field("DMA", 8, 1, "read-write"),
                    field("DDS", 9, 1, "read-write"),
                    field("EOCS", 10, 1, "read-write"),
                    field("ALIGN", 11, 1, "read-write"),
                    field("EXTSEL", 24, 4, "read-write"),
                    field("EXTEN", 28, 2, "read-write"),
                    field("SWSTART", 30, 1, "read-write")
                ]),
                reg("ADC1", "SMPR1", 0x0c, "read-write", [
                    field("SMP10", 0, 3, "read-write"),
                    field("SMP11", 3, 3, "read-write"),
                    field("SMP12", 6, 3, "read-write")
                ]),
                reg("ADC1", "DR", 0x4c, "read-only", [field("DATA", 0, 16, "read-only")])
            ]
        },
        {
            name: "RCC",
            description: "Reset and clock control",
            registers: [
                reg("RCC", "CR", 0x00, "read-write", [
                    field("HSION", 0, 1, "read-write"),
                    field("HSIRDY", 1, 1, "read-only"),
                    field("HSEON", 16, 1, "read-write"),
                    field("HSERDY", 17, 1, "read-only"),
                    field("HSEBYP", 18, 1, "read-write"),
                    field("CSSON", 19, 1, "read-write"),
                    field("PLLON", 24, 1, "read-write"),
                    field("PLLRDY", 25, 1, "read-only")
                ]),
                reg("RCC", "PLLCFGR", 0x04, "read-write", [
                    field("PLLM", 0, 6, "read-write"),
                    field("PLLN", 6, 9, "read-write"),
                    field("PLLP", 16, 2, "read-write"),
                    field("PLLSRC", 22, 1, "read-write"),
                    field("PLLQ", 24, 4, "read-write")
                ]),
                reg("RCC", "CFGR", 0x08, "read-write", [
                    field("SW", 0, 2, "read-write"),
                    field("SWS", 2, 2, "read-only"),
                    field("HPRE", 4, 4, "read-write"),
                    field("PPRE1", 10, 3, "read-write"),
                    field("PPRE2", 13, 3, "read-write")
                ]),
                reg("RCC", "AHB1ENR", 0x30, "read-write", [
                    field("GPIOAEN", 0, 1, "read-write"),
                    field("GPIOBEN", 1, 1, "read-write"),
                    field("GPIOCEN", 2, 1, "read-write"),
                    field("GPIODEN", 3, 1, "read-write"),
                    field("GPIOEEN", 4, 1, "read-write"),
                    field("CRCEN", 12, 1, "read-write"),
                    field("DMA1EN", 21, 1, "read-write"),
                    field("DMA2EN", 22, 1, "read-write"),
                    field("ETHMACEN", 25, 1, "read-write")
                ])
            ]
        },
        {
            name: "SYSCFG",
            description: "System configuration controller",
            registers: [
                reg("SYSCFG", "MEMRMP", 0x00, "read-write", [
                    field("MEM_MODE", 0, 3, "read-write"),
                    field("MII_RMII_SEL", 23, 1, "read-write")
                ]),
                reg("SYSCFG", "PMC", 0x04, "read-write", [field("MII_RMII_READ", 23, 1, "read-write")])
            ]
        }
    ];

    var REGISTER_VALUES = {
        "GPIOA.MODER": 0xab000400,
        "GPIOA.OTYPER": 0x0000,
        "GPIOA.OSPEEDR": 0x0c000000,
        "GPIOA.PUPDR": 0x64000000,
        "GPIOA.IDR": 0x000032c8,
        "GPIOA.ODR": 0x00003201,
        "GPIOA.AFRL": 0x7700,
        "GPIOA.AFRH": 0x0,
        "TIM2.CR1": 0x0001,
        "TIM2.SR": 0x0001,
        "TIM2.CNT": 0x0000a3c7,
        "TIM2.PSC": 0x0000,
        "TIM2.ARR": 0x0000ffff,
        "TIM2.CCR1": 0x00007fff,
        "USART1.SR": 0x00c0,
        "USART1.DR": 0x0041,
        "USART1.BRR": 0x0683,
        "USART1.CR1": 0x200c,
        "USART1.CR2": 0x0000,
        "USART1.CR3": 0x0000,
        "USART1.GTPR": 0x0000,
        "ADC1.SR": 0x0002,
        "ADC1.CR1": 0x0100,
        "ADC1.CR2": 0x0001,
        "ADC1.SMPR1": 0x0387,
        "ADC1.DR": 0x0b7d,
        "RCC.CR": 0x0303d001,
        "RCC.PLLCFGR": 0x24003008,
        "RCC.CFGR": 0x0000940a,
        "RCC.AHB1ENR": 0x0010001f,
        "SYSCFG.MEMRMP": 0x00000000,
        "SYSCFG.PMC": 0x00000000
    };

    function peripheralCatalog() {
        return {
            type: "peripheralCatalog",
            svd: { path: SVD_PATH, sha256: "mock-svd-sha256" },
            peripherals: PERIPHERALS.map(function (item) {
                return {
                    name: item.name,
                    description: item.description,
                    registerNames: item.registers.map(function (register) {
                        return register.name;
                    })
                };
            })
        };
    }

    function peripheralRegisters(name) {
        var peripheral = PERIPHERALS.filter(function (item) {
            return item.name === name;
        })[0];
        return { type: "peripheralRegisters", name: name, registers: peripheral ? peripheral.registers : [] };
    }

    function bitValue(value, offset, width) {
        return Number((BigInt(value >>> 0) >> BigInt(offset)) & ((1n << BigInt(width)) - 1n));
    }

    function enumFor(fieldName, value) {
        if (fieldName === "CEN") return value ? "Enabled" : "Disabled";
        return null;
    }

    function peripheralReadResult(targets, mutate) {
        var registers = (targets || []).map(function (path) {
            var current = REGISTER_VALUES[path];
            if (current === undefined) return { path: path, value: null, error: "寄存器未在模拟数据中定义" };
            if (mutate) {
                var mask = 0x1 << (Math.floor(Math.random() * 16) + 16);
                current = path.indexOf(".IDR") >= 0 ? current ^ mask : current;
                if (path.indexOf(".CNT") >= 0) current = (current + 0x3d) & 0xffffffff;
                REGISTER_VALUES[path] = current;
            }
            var peripheral = PERIPHERALS.filter(function (item) {
                return path.indexOf(item.name + ".") === 0;
            })[0];
            var register = peripheral
                ? peripheral.registers.filter(function (item) {
                      return item.path === path;
                  })[0]
                : null;
            var fields = register
                ? register.fields.map(function (item) {
                      var value = bitValue(current, item.bitOffset, item.bitWidth);
                      var enumText = enumFor(item.name, value);
                      return Object.assign(
                          { path: item.path, value: value },
                          enumText ? { enum: enumText, enumDescription: enumText } : {}
                      );
                  })
                : [];
            return { path: path, value: current, fields: fields };
        });
        return { type: "peripheralReadResult", session: { epoch: 1 }, registers: registers };
    }

    function peripheralWriteResult(target, value) {
        var parts = String(target || "").split(".");
        var base = parts.slice(0, 2).join(".");
        var peripheral = PERIPHERALS.find(function (item) {
            return item.name === parts[0];
        });
        var register =
            peripheral &&
            peripheral.registers.find(function (item) {
                return item.path === base;
            });
        var field =
            register &&
            parts.length === 3 &&
            register.fields.find(function (item) {
                return item.path === target;
            });
        var bits = field ? field.bitWidth : 32;
        var raw = String(value).trim().replace(/_/g, "");
        var enumeration =
            field &&
            (field.enumerations || []).find(function (item) {
                return item.name.toLowerCase() === raw.toLowerCase();
            });
        var numeric = enumeration
            ? Number(enumeration.value)
            : /^(?:\+?\d+|0x[0-9a-f]+|0b[01]+|#[01]+)$/i.test(raw)
              ? Number(raw[0] === "#" ? "0b" + raw.slice(1) : raw)
              : NaN;
        if (
            !register ||
            REGISTER_VALUES[base] === undefined ||
            parts.length > 3 ||
            (parts.length === 3 && !field) ||
            register.access === "read-only" ||
            (field && field.access === "read-only") ||
            !Number.isSafeInteger(numeric) ||
            numeric < 0 ||
            numeric >= 2 ** bits
        ) {
            return {
                type: "peripheralError",
                operation: "peripheralWriteRequest",
                target: target,
                message: "无效或只读的寄存器写入"
            };
        }
        if (field) {
            var mask = ((1n << BigInt(bits)) - 1n) << BigInt(field.bitOffset);
            REGISTER_VALUES[base] = Number(
                (BigInt(REGISTER_VALUES[base] >>> 0) & ~mask) | (BigInt(numeric) << BigInt(field.bitOffset))
            );
        } else REGISTER_VALUES[base] = numeric;
        return { type: "peripheralWriteResult", target: target, result: { results: [{ register: base }] } };
    }

    /* -------------------------------------------------------------- simulation */

    function createSimulator() {
        var overrides = new Map();
        // Everything a sample shows comes from this state, so nothing changes unless the target ran (tick).
        var state = {
            now: Date.now(),
            loopUs: 840,
            inReset: false,
            saved: null,
            temp: 36.4,
            rpm: 1450,
            voltage: 24.02,
            current: 1.82,
            errors: 3,
            warns: 12,
            adc: [],
            imu: { accel: [0.02, -0.01, 0.98], gyro: [0.4, -0.2, 0.1], temp: 36.8, timestamp: 0 }
        };
        for (var i = 0; i < 16; i++) state.adc.push(2048 + Math.round(Math.sin(i / 3) * 120));
        function noise(amount) {
            return (Math.random() - 0.5) * amount;
        }
        function round(value, digits) {
            var factor = Math.pow(10, digits);
            return Math.round(value * factor) / factor;
        }
        // Stopped at main after a reset: the firmware's runtime values have not been computed yet.
        var RESET_ZERO = [
            "g_sensor_temp",
            "g_motor_rpm",
            "g_bus_voltage",
            "g_bus_current",
            "g_error_count",
            "g_warn_count",
            "g_state",
            "g_measured",
            "g_pwm_duty",
            "g_uart_tx_count",
            "g_uart_rx_count",
            "g_watchdog_kick",
            "g_loop_time_us",
            "g_debug_counter"
        ];
        function reset() {
            overrides.clear();
            state.inReset = true;
        }
        function boot() {
            state.inReset = false;
        }
        function tick() {
            if (state.inReset) return;
            state.now = Date.now();
            const nextLoopUs = 840 + Math.round(noise(60));
            // Keep each simulated step observable even when the random noise repeats.
            state.loopUs = nextLoopUs === state.loopUs ? nextLoopUs + 1 : nextLoopUs;
            state.temp = round(state.temp + noise(0.06) + (36.5 - state.temp) * 0.02, 3);
            // The firmware's speed loop: the motor follows a written g_target_rpm.
            var targetRpm = overrides.has("g_target_rpm") ? overrides.get("g_target_rpm") : 1500;
            state.rpm = Math.max(0, Math.min(65535, Math.round(state.rpm + (targetRpm - state.rpm) * 0.04 + noise(6))));
            state.voltage = round(state.voltage + noise(0.02), 3);
            state.current = round(state.current + noise(0.01), 3);
            if (Math.random() < 0.004) state.errors += 1;
            if (Math.random() < 0.02) state.warns += 1;
            state.adc = state.adc.map(function (value, index) {
                return Math.max(
                    0,
                    Math.min(4095, Math.round(value + noise(10) + Math.sin(index + Date.now() / 400) * 2))
                );
            });
            state.imu.accel = state.imu.accel.map(function (value, index) {
                return round(value + noise(0.01) + (index === 2 ? 0 : 0), 4);
            });
            state.imu.gyro = state.imu.gyro.map(function (value) {
                return round(value + noise(0.02), 4);
            });
            state.imu.temp = round(state.temp + noise(0.05), 3);
            state.imu.timestamp = state.now >>> 0;
        }
        function scalarSamples(names, t, options) {
            var writeContext = options && Number.isSafeInteger(options.writeContext) ? options.writeContext : null;
            var values = {
                g_sensor_temp: state.temp,
                g_motor_rpm: state.rpm,
                g_bus_voltage: state.voltage,
                g_bus_current: state.current,
                g_error_count: state.errors,
                g_warn_count: state.warns,
                g_state: Math.floor(state.now / 2000) % 4,
                g_target_rpm: 1500,
                g_target_rpm_ref: overrides.get("g_target_rpm") ?? 1500,
                g_pid_kp: 1.85,
                g_pid_ki: 0.42,
                g_pid_kd: 0.06,
                g_setpoint: 1500,
                g_measured: state.rpm,
                g_pwm_duty: Math.min(1000, Math.round(state.rpm / 2)),
                g_uart_tx_count: 12844 + (Math.floor(state.now / 1000) % 1000),
                g_uart_rx_count: 9120 + (Math.floor(state.now / 1000) % 700),
                g_can_last_id: 0x18ff50e5,
                g_watchdog_kick: 88213,
                g_heap_used: 35456,
                g_stack_high_water: 412,
                g_loop_time_us: state.loopUs,
                g_control_dt: 0.001,
                g_temp_limit: 85,
                g_motor_enabled: 1,
                g_debug_counter: 991,
                system_core_clock: 168000000,
                SystemCoreClock: 168000000
            };
            if (state.inReset)
                RESET_ZERO.forEach(function (name) {
                    values[name] = 0;
                });
            var display = {
                g_motor_mode: { value: 1, enumText: "MODE_RUN(1)" },
                g_app_state: { value: 3, enumText: ".Active / .Ready(3)" },
                g_active_sensor: {
                    value: 0x2000020c,
                    valueText: "0x2000020C",
                    isPointer: true,
                    pointerInfo: { kind: "data", name: "g_sensors", index: 1, offset: 12 }
                },
                g_on_fault: {
                    value: 0x08001a41,
                    valueText: "0x08001A41",
                    isPointer: true,
                    pointerInfo: { kind: "function", name: "fault_handler", offset: 0 }
                },
                g_banner: {
                    value: 0x080c2f10,
                    valueText: "0x080C2F10",
                    isPointer: true,
                    pointerString: '"EmberProbe v1"'
                },
                g_pending: { value: 0, valueText: "0x00000000", isPointer: true }
            };
            return (names || [])
                .map(function (name) {
                    var sample = display[name]
                        ? Object.assign({ name: name, valueText: null, t: t }, display[name])
                        : { name: name, value: overrides.has(name) ? overrides.get(name) : values[name], t: t };
                    var symbol = symbolFor(name);
                    if (sample.value === undefined && !symbol) {
                        var member = memberSample(name, t);
                        if (member) sample = { ...member, name: name, t: t };
                    }
                    if (writeContext !== null && symbol && !symbol.isComposite) {
                        sample.writeContext = writeContext;
                        sample.address = symbol.isReference ? symbolFor("g_target_rpm").address : symbol.address;
                        sample.type = symbol.watchType;
                        sample.typeName = symbol.typeName;
                        if (symbol.isConst) sample.writeRestriction = "readOnly";
                        else if (symbol.isPointer || symbol.isReference) sample.writeRestriction = "pointer";
                        else if (!symbol.hasDwarfWriteType) sample.writeRestriction = "type";
                    }
                    return sample;
                })
                .filter(function (sample) {
                    return sample.value !== undefined;
                });
        }
        function write(name, value) {
            var symbol = symbolFor(name);
            var type = symbol && !symbol.isComposite ? symbol.watchType : MEMBER_TYPES[name];
            if (
                !type ||
                (symbol && (symbol.isConst || symbol.isComposite || symbol.isReference)) ||
                !Number.isFinite(value) ||
                (symbol && symbol.isBoolean && value !== 0 && value !== 1)
            )
                return false;
            var bits = Number(type.slice(1));
            if (
                type[0] !== "f" &&
                (!Number.isInteger(value) ||
                    value < (type[0] === "i" ? -(2 ** (bits - 1)) : 0) ||
                    value > (type[0] === "i" ? 2 ** (bits - 1) - 1 : 2 ** bits - 1))
            )
                return false;
            var stored = type === "f32" ? Math.fround(value) : value;
            if (!Number.isFinite(stored)) return false;
            overrides.set(name === "g_active_sensor.value.value" ? "g_sensors[1].value" : name, stored);
            return true;
        }
        // Member writes stay overrides too, so the next simulated sample shows the written value.
        function applyOverrides(node, path) {
            if (!node) return node;
            if (node.value !== undefined && overrides.has(path)) {
                node.value = overrides.get(path);
                node.valueText = null;
            }
            (node.members || []).forEach(function (member) {
                applyOverrides(member, member.name ? path + "." + member.name : path);
            });
            (node.elements || []).forEach(function (element) {
                applyOverrides(element, path + "[" + element.index + "]");
            });
            return node;
        }
        function treeResult(result) {
            result.tree = applyOverrides(result.tree, result.name);
            return result;
        }
        function memberSample(name, t) {
            // A selected branch or leaf must work even when its parent has no watch card.
            var parts = name.match(/^[^.\[]+|\.[^.\[]+|\[\d+\]/g) || [];
            for (var split = parts.length - 1; split > 0; split--) {
                var root = fixtureTree(parts.slice(0, split).join(""), t);
                if (!root) continue;
                var node = root.tree;
                for (var part of parts.slice(split)) {
                    node =
                        part[0] === "["
                            ? node?.elements?.find((entry) => entry.index === Number(part.slice(1, -1)))
                            : node?.members?.find((entry) => entry.name === part.slice(1));
                }
                if (node) return node;
            }
            return null;
        }
        function compositeSample(name, t) {
            var root = fixtureTree(name, t);
            if (root) return root;
            var tree = memberSample(name, t);
            return tree?.members || tree?.elements ? { name: name, t: t, tree: tree } : null;
        }
        function fixtureTree(name, t) {
            if (name === "g_imu") {
                return treeResult({
                    name: name,
                    t: t,
                    tree: {
                        kind: "struct",
                        typeName: "imu_sample_t",
                        byteSize: 32,
                        offset: 0,
                        members: [
                            {
                                name: "accel",
                                kind: "array",
                                typeName: "float[3]",
                                offset: 0,
                                elements: state.imu.accel.map(function (value, index) {
                                    return {
                                        index: index,
                                        offset: index * 4,
                                        value: value,
                                        valueText: null,
                                        type: "f32"
                                    };
                                })
                            },
                            {
                                name: "gyro",
                                kind: "array",
                                typeName: "float[3]",
                                offset: 12,
                                elements: state.imu.gyro.map(function (value, index) {
                                    return {
                                        index: index,
                                        offset: 12 + index * 4,
                                        value: value,
                                        valueText: null,
                                        type: "f32"
                                    };
                                })
                            },
                            {
                                name: "temp",
                                offset: 24,
                                value: state.imu.temp,
                                valueText: null,
                                type: "f32",
                                typeName: "float"
                            },
                            {
                                name: "timestamp",
                                offset: 28,
                                value: state.imu.timestamp,
                                valueText: null,
                                type: "u32",
                                typeName: "uint32_t"
                            }
                        ]
                    }
                });
            }
            if (name === "g_adc_samples") {
                return treeResult({
                    name: name,
                    t: t,
                    tree: {
                        kind: "array",
                        typeName: "uint16_t[16]",
                        byteSize: 32,
                        offset: 0,
                        elementType: { typeName: "uint16_t", watchType: "u16", byteSize: 2 },
                        elements: state.adc.map(function (value, index) {
                            return { index: index, offset: index * 2, value: value, valueText: null, type: "u16" };
                        })
                    }
                });
            }
            if (name === "g_sensors") {
                return treeResult({
                    name: name,
                    t: t,
                    tree: {
                        kind: "array",
                        typeName: "sensor_t[3]",
                        byteSize: 36,
                        offset: 0,
                        elements: [0, 1, 2].map(function (index) {
                            return { index: index, offset: index * 12, kind: "struct", members: sensorMembers(index) };
                        })
                    }
                });
            }
            if (name === "g_active_sensor.value") {
                var members = sensorMembers(1);
                var value = members.find(function (member) {
                    return member.name === "value";
                });
                value.address = symbolFor("g_sensors").address + 12 + value.offset;
                value.typeName = "float";
                value.writeRestriction = "";
                return treeResult({
                    name: name,
                    t: t,
                    tree: { kind: "class", typeName: "sensor_t", members: members }
                });
            }
            if (name === "g_motor") return treeResult({ name: name, t: t, tree: motorTree() });
            if (name === "g_rpm_history") {
                return {
                    name: name,
                    t: t,
                    tree: {
                        kind: "array",
                        typeName: symbolFor(name).typeName,
                        totalElements: 3,
                        elements: [1420, 1510, 1635].map(function (value, index) {
                            return { index: index, kind: "scalar", type: "u16", typeName: "uint16_t", value: value };
                        })
                    }
                };
            }
            if (name === "g_speed_limit") {
                return {
                    name: name,
                    t: t,
                    tree: {
                        kind: "class",
                        typeName: symbolFor(name).typeName,
                        members: [{ name: "value", kind: "scalar", type: "u16", typeName: "uint16_t", value: 2400 }]
                    }
                };
            }
            return null;
        }
        // The sensors the firmware polls; sensor 1 is the one g_active_sensor points to.
        function sensorMembers(index) {
            var values = [state.temp, round(state.voltage, 2), round(state.current, 3)];
            var override = overrides.get("g_sensors[" + index + "].value");
            return [
                { name: "id", offset: 0, kind: "scalar", value: index + 1, valueText: null, type: "u16" },
                {
                    name: "value",
                    offset: 4,
                    kind: "scalar",
                    value: override ?? values[index],
                    valueText: null,
                    type: "f32"
                },
                {
                    name: "mode",
                    offset: 8,
                    kind: "scalar",
                    value: index === 2 ? 0 : 1,
                    valueText: null,
                    type: "i8",
                    enumText: index === 2 ? "MODE_IDLE(0)" : "MODE_RUN(1)"
                }
            ];
        }
        function motorTree() {
            return {
                kind: "class",
                typeName: "app::Motor",
                members: [
                    {
                        name: "_vptr.Motor",
                        kind: "scalar",
                        type: "u32",
                        address: 0x20000300,
                        writeRestriction: "pointer",
                        memberRole: "artificial",
                        isPointer: true,
                        typeName: "void (**)(void)",
                        value: 0x080c3a28,
                        pointerInfo: { kind: "vtable", name: "vtable for app::Motor", dynamicTypeName: "app::Motor" }
                    },
                    {
                        name: "name",
                        kind: "scalar",
                        type: "u32",
                        address: 0x20000304,
                        writeRestriction: "pointer",
                        isPointer: true,
                        typeName: "const char *",
                        value: 0x080c2f40,
                        pointerString: '"left-wheel"'
                    },
                    {
                        name: "state",
                        kind: "scalar",
                        type: "u8",
                        address: 0x20000308,
                        writeRestriction: "type",
                        typeName: "app::State",
                        value: 3,
                        enumText: ".Active / .Ready(3)"
                    },
                    {
                        name: "speed",
                        kind: "class",
                        typeName: "std::atomic<float>",
                        stdSummary: { kind: "value", targets: ["_M_fp"] },
                        members: [
                            {
                                name: "_M_fp",
                                kind: "scalar",
                                type: "f32",
                                typeName: "float",
                                address: 0x2000030c,
                                writeRestriction: "",
                                memberRole: "internal",
                                value: state.rpm
                            }
                        ]
                    },
                    {
                        name: "driver",
                        kind: "class",
                        typeName: "std::unique_ptr<Driver>",
                        stdSummary: { kind: "value", targets: ["_M_head_impl"] },
                        members: [
                            {
                                name: "_M_head_impl",
                                kind: "scalar",
                                type: "u32",
                                address: 0x20000310,
                                writeRestriction: "pointer",
                                memberRole: "internal",
                                isPointer: true,
                                typeName: "Driver *",
                                value: 0x20000480,
                                pointerInfo: { kind: "data", name: "g_driver_pool", index: 0, offset: 0 }
                            }
                        ]
                    },
                    {
                        name: "on_fault",
                        kind: "class",
                        typeName: "std::function<void()>",
                        stdSummary: { kind: "function", targets: ["_M_invoker"], presence: ["_M_manager"] },
                        members: [
                            {
                                name: "_M_invoker",
                                kind: "scalar",
                                type: "u32",
                                address: 0x20000314,
                                writeRestriction: "pointer",
                                memberRole: "internal",
                                isPointer: true,
                                typeName: "void (*)(void)",
                                value: 0x08001a41,
                                pointerInfo: { kind: "function", name: "app::Motor::stop", offset: 0 }
                            },
                            {
                                name: "_M_manager",
                                kind: "scalar",
                                type: "u32",
                                address: 0x20000318,
                                writeRestriction: "unsupported",
                                memberRole: "internal",
                                isPointer: true,
                                typeName: "void (*)(void)",
                                value: 0x08001b11
                            }
                        ]
                    }
                ]
            };
        }
        return {
            tick: tick,
            reset: reset,
            boot: boot,
            scalarSamples: scalarSamples,
            compositeSample: compositeSample,
            write: write
        };
    }

    /* ------------------------------------------------------------------ probes */

    // Two J-Links (one still on the SEGGER USB driver) and a CMSIS-DAP probe with its USB serial.
    var PROBES = [
        {
            id: "USB\\VID_1366&PID_0101\\000801012345",
            family: "jlink",
            name: "J-Link",
            serial: "801012345",
            defaultConfig: "jlink.cfg",
            driver: "ready",
            chip: "STM32F4x · Cortex-M4 · UID …53534C32"
        },
        {
            id: "USB\\VID_1366&PID_0101\\000801067890",
            family: "jlink",
            name: "J-Link",
            serial: "801067890",
            defaultConfig: "jlink.cfg",
            driver: "repair",
            chip: "STM32H7x · Cortex-M7 · UID …32363235"
        },
        {
            id: "USB\\VID_C251&PID_F001\\202008431041543838597586",
            family: "cmsis-dap",
            name: "CMSIS-DAP",
            serial: "202008431041543838597586",
            defaultConfig: "cmsis-dap.cfg",
            driver: ""
        }
    ];

    // The extension's connectedProbes message for the selected device and any driver switched in the mock.
    // Automatic mode checks the chip it recorded and, among several J-Links, uses the one that chip is on.
    /* ---------------------------------------------------------------- sampling */

    // One sampling state shared by the sidebar and the waveform panel, as the fields the extension posts in
    // liveStatus (samplingCoordinator.status, debugLaunch.prepareProbe, debugSessionBridge.status).
    var SAMPLING_PHASES = {
        stopped: { mode: "stopped", key: "sb.stopped", source: "none", intent: false },
        connecting: { mode: "standalone-pending", key: "sb.stopped", source: "none", intent: true },
        sampling: { mode: "standalone-sampling", key: "sb.sampling", source: "openocd", intent: true, live: true },
        restoring: { mode: "standalone-pending", key: "live.restoring", source: "none", intent: true },
        "debug-waiting": { mode: "debug-running-waiting", key: "live.debugWaiting", source: "dap", intent: true },
        "debug-reading": {
            mode: "debug-paused-reading",
            key: "live.dapReading",
            source: "dap",
            intent: true,
            canRead: true
        },
        "debug-ready": { mode: "debug-paused-ready", key: "live.dapReady", source: "dap", intent: true, live: true },
        "debug-disabled": { mode: "debug-disabled", key: "sb.stopped", source: "dap", intent: false, canRead: true },
        "debug-sampling": {
            mode: "debug-running-sampling",
            key: "live.debugRuntimeSampling",
            source: "openocd",
            intent: true,
            live: true
        }
    };

    function samplingStatus(phase) {
        var entry = SAMPLING_PHASES[phase];
        var live = !!entry.live;
        return {
            type: "liveStatus",
            running: entry.intent,
            intentEnabled: entry.intent,
            canRead: live || !!entry.canRead,
            canWrite: live,
            haltWrite: live && entry.mode !== "debug-running-sampling",
            snapshotReady: live,
            source: entry.source,
            mode: entry.mode,
            key: entry.key
        };
    }

    function samplingActive(phase) {
        return phase === "sampling" || phase === "debug-sampling";
    }

    function connectedProbes(selectedId, drivers, automatic, read) {
        var selected =
            PROBES.find(function (probe) {
                return probe.id === selectedId;
            }) || PROBES[0];
        var sameFamily = PROBES.filter(function (probe) {
            return probe.family === selected.family;
        }).length;
        return {
            autoTarget: automatic ? selected.chip || "" : "",
            targetMismatch: null,
            type: "connectedProbes",
            debugger: selected.defaultConfig,
            override: false,
            family: selected.family,
            state: "selected",
            source:
                !automatic && selected.serial
                    ? "remembered"
                    : automatic && sameFamily > 1
                      ? "target-chip"
                      : "unique-device",
            probeSerial: selected.serial,
            deviceId: selected.id,
            error: null,
            devices: PROBES.map(function (probe) {
                var kind = (drivers && drivers[probe.id]) || probe.driver;
                return Object.assign(
                    {
                        id: probe.id,
                        family: probe.family,
                        name: probe.name,
                        serial: probe.serial,
                        trustedSerial: probe.serial,
                        defaultConfig: probe.defaultConfig,
                        matchesDebugger: probe.family === selected.family,
                        selected: probe.id === selected.id,
                        selectable: true
                    },
                    automatic && probe.chip ? { targetLabel: probe.chip } : {},
                    read && probe.selectable !== false ? { targetCore: "Cortex-M4" } : {},
                    kind ? { driver: { kind: kind, instanceId: probe.id } } : {}
                );
            })
        };
    }

    return {
        PROBES: PROBES,
        connectedProbes: connectedProbes,
        VERSION: VERSION,
        SVD_PATH: SVD_PATH,
        SYMBOLS: SYMBOLS,
        watchItem: watchItem,
        variableTypes: variableTypes,
        layoutResult: layoutResult,
        sidebarWatchList: sidebarWatchList,
        sidebarWriteList: sidebarWriteList,
        graphWatchList: graphWatchList,
        memoryAnalysis: memoryAnalysis,
        chipInfo: chipInfo,
        chipInfoStatus: chipInfoStatus,
        rtosDebugStatus: rtosDebugStatus,
        rtosSnapshot: rtosSnapshot,
        peripheralCatalog: peripheralCatalog,
        peripheralRegisters: peripheralRegisters,
        peripheralReadResult: peripheralReadResult,
        peripheralWriteResult: peripheralWriteResult,
        ELF_PATH: ELF_PATH,
        createSimulator: createSimulator,
        samplingStatus: samplingStatus,
        samplingActive: samplingActive
    };
});
