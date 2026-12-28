/*
 * Static content for the VS Code shell mock: file tree, source files,
 * debug session data, terminal output and the command palette list.
 */
(function (root, factory) {
    if (typeof module === "object" && module.exports) module.exports = factory();
    else root.EmberProbeShellData = factory();
})(globalThis, function () {
    "use strict";

    var MAIN_C = [
        "/**",
        " * @file    main.c",
        " * @brief   EmberProbeDemo — FOC 电机控制器演示 (STM32F407ZGTx)",
        " *",
        " * 通过 EmberProbe 扩展可以实时观察下列全局变量、外设寄存器与 FreeRTOS 任务。",
        " */",
        "",
        '#include "main.h"',
        '#include "cmsis_os.h"',
        '#include "FreeRTOS.h"',
        '#include "task.h"',
        '#include "queue.h"',
        '#include "pid.h"',
        '#include "imu.h"',
        '#include "adc.h"',
        "",
        "#define CONTROL_PERIOD_MS   1",
        "#define SENSOR_PERIOD_MS    5",
        "#define COMMS_PERIOD_MS     20",
        "#define MOTOR_POLE_PAIRS    7",
        "",
        "/* 实时变量面板观察的全局量 */",
        "float    g_sensor_temp   = 36.4f;",
        "uint16_t g_motor_rpm     = 0;",
        "float    g_bus_voltage   = 24.0f;",
        "float    g_bus_current   = 0.0f;",
        "uint32_t g_error_count   = 0;",
        "uint16_t g_warn_count    = 0;",
        "uint8_t  g_state         = 0;",
        "uint16_t g_target_rpm    = 1500;",
        "float    g_pid_kp        = 1.85f;",
        "float    g_pid_ki        = 0.42f;",
        "float    g_pid_kd        = 0.06f;",
        "float    g_setpoint      = 0.0f;",
        "float    g_measured      = 0.0f;",
        "uint16_t g_pwm_duty      = 0;",
        "uint32_t g_uart_tx_count = 0;",
        "uint32_t g_uart_rx_count = 0;",
        "uint32_t g_can_last_id   = 0;",
        "uint32_t g_watchdog_kick = 0;",
        "uint32_t g_heap_used     = 0;",
        "uint32_t g_stack_high_water = 0;",
        "uint32_t g_loop_time_us  = 0;",
        "float    g_control_dt    = 0.001f;",
        "const float g_temp_limit = 85.0f;",
        "bool     g_motor_enabled = true;",
        "uint32_t g_debug_counter = 0;",
        "uint16_t g_adc_samples[16];",
        "imu_sample_t g_imu;",
        "",
        "static PID_HandleTypeDef pid;",
        "static QueueHandle_t sensorQueue;",
        "static osThreadId_t controlTaskHandle;",
        "",
        "/**",
        " * @brief  初始化 ADC、TIM2 PWM 与编码器接口",
        " */",
        "static void Motor_Init(void)",
        "{",
        "    MX_ADC1_Init();",
        "    MX_TIM2_Init();",
        "    HAL_TIM_PWM_Start(&htim2, TIM_CHANNEL_1);",
        "    pid_init(&pid, g_pid_kp, g_pid_ki, g_pid_kd, 0.001f);",
        "    g_state = MOTOR_STATE_IDLE;",
        "}",
        "",
        "/**",
        " * @brief  读取母线电压/电流与 NTC 温度",
        " */",
        "static void Sensor_Update(void)",
        "{",
        "    g_bus_voltage = adc_to_voltage(ADC_CH_BUS_V) * 11.0f;",
        "    g_bus_current = adc_to_voltage(ADC_CH_BUS_I) / 0.02f;",
        "    g_sensor_temp = ntc_to_celsius(adc_to_voltage(ADC_CH_NTC));",
        "",
        "    for (uint8_t i = 0; i < 16; i++) {",
        "        g_adc_samples[i] = hadc1.Instance->DR & 0x0FFFu;",
        "    }",
        "",
        "    if (g_sensor_temp > g_temp_limit) {",
        "        g_state = MOTOR_STATE_FAULT;",
        "        g_error_count++;",
        "    }",
        "}",
        "",
        "/**",
        " * @brief  1 kHz 电流环 + 位置环控制任务",
        " */",
        "static void ControlTask(void *argument)",
        "{",
        "    TickType_t lastWake = xTaskGetTickCount();",
        "    (void)argument;",
        "",
        "    Motor_Init();",
        "    for (;;) {",
        "        uint32_t startUs = DWT->CYCCNT;",
        "        Sensor_Update();",
        "",
        "        g_setpoint = (float)g_target_rpm;",
        "        g_measured = encoder_get_rpm() / MOTOR_POLE_PAIRS;",
        "",
        "        /* 断点所在行：EmberProbe 会在这里暂停并显示实时变量 */",
        "        g_motor_rpm = (uint16_t)pid_update(&pid, g_setpoint, g_measured);",
        "",
        "        if (g_motor_enabled && g_state != MOTOR_STATE_FAULT) {",
        "            g_pwm_duty = (uint16_t)fabsf(pid.output) * 2;",
        "            __HAL_TIM_SET_COMPARE(&htim2, TIM_CHANNEL_1, g_pwm_duty);",
        "            g_state = MOTOR_STATE_RUNNING;",
        "        } else {",
        "            __HAL_TIM_SET_COMPARE(&htim2, TIM_CHANNEL_1, 0);",
        "            g_state = MOTOR_STATE_IDLE;",
        "        }",
        "",
        "        g_imu = imu_read();",
        "        g_watchdog_kick = HAL_GetTick();",
        "        g_loop_time_us = (DWT->CYCCNT - startUs) / (SystemCoreClock / 1000000U);",
        "        g_debug_counter++;",
        "",
        "        vTaskDelayUntil(&lastWake, pdMS_TO_TICKS(CONTROL_PERIOD_MS));",
        "    }",
        "}",
        "",
        "/**",
        " * @brief  5 ms 传感器融合任务",
        " */",
        "static void SensorTask(void *argument)",
        "{",
        "    imu_sample_t sample;",
        "    (void)argument;",
        "",
        "    for (;;) {",
        "        if (imu_data_ready()) {",
        "            sample = imu_read();",
        "            xQueueSend(sensorQueue, &sample, 0);",
        "        }",
        "        vTaskDelay(pdMS_TO_TICKS(SENSOR_PERIOD_MS));",
        "    }",
        "}",
        "",
        "/**",
        " * @brief  20 ms 通信任务：USB-CDC / CAN 遥测",
        " */",
        "static void CommsTask(void *argument)",
        "{",
        "    (void)argument;",
        "    for (;;) {",
        "        telemetry_send(&g_telemetry_frame);",
        "        g_uart_tx_count++;",
        "        if (can_receive(&g_can_last_id, 0)) g_uart_rx_count++;",
        "        vTaskDelay(pdMS_TO_TICKS(COMMS_PERIOD_MS));",
        "    }",
        "}",
        "",
        "int main(void)",
        "{",
        "    HAL_Init();",
        "    SystemClock_Config();",
        "    MX_GPIO_Init();",
        "    MX_USART1_UART_Init();",
        "    MX_CAN1_Init();",
        "    osKernelInitialize();",
        "",
        "    sensorQueue = xQueueCreate(4, sizeof(imu_sample_t));",
        "    controlTaskHandle = osThreadNew(ControlTask, NULL, &controlTaskAttr);",
        "    osThreadNew(SensorTask, NULL, &sensorTaskAttr);",
        "    osThreadNew(CommsTask, NULL, &commsTaskAttr);",
        "    osThreadNew(LoggerTask, NULL, &loggerTaskAttr);",
        "",
        "    osKernelStart();",
        "    for (;;) {",
        "        /* 不应到达这里 */",
        "    }",
        "}"
    ].join("\n");

    var FREERTOS_CONFIG = [
        "#ifndef FREERTOS_CONFIG_H",
        "#define FREERTOS_CONFIG_H",
        "",
        "#define configUSE_PREEMPTION                    1",
        "#define configUSE_IDLE_HOOK                     0",
        "#define configUSE_TICK_HOOK                     0",
        "#define configCPU_CLOCK_HZ                      (SystemCoreClock)",
        "#define configTICK_RATE_HZ                      ((TickType_t)1000)",
        "#define configMAX_PRIORITIES                    (7)",
        "#define configMINIMAL_STACK_SIZE                ((uint16_t)128)",
        "#define configTOTAL_HEAP_SIZE                   ((size_t)(40 * 1024))",
        "#define configUSE_TRACE_FACILITY                1",
        "#define configUSE_STATS_FORMATTING_FUNCTIONS    1",
        "#define configGENERATE_RUN_TIME_STATS           1",
        "",
        "#endif /* FREERTOS_CONFIG_H */"
    ].join("\n");

    var README_MD = [
        "# EmberProbeDemo",
        "",
        "STM32F407ZGTx 无刷电机控制演示工程，用于配合 EmberProbe 扩展进行烧录、调试、",
        "实时变量采样、外设寄存器查看与 FreeRTOS 任务分析。",
        "",
        "## 构建",
        "",
        "```bash",
        "cmake --preset Debug",
        "cmake --build --preset Debug",
        "```",
        "",
        "## 快速开始",
        "",
        "1. 在活动栏中打开 **EmberProbe** 视图。",
        "2. 选择 ELF 与调试器（J-Link），点击 **烧录**。",
        "3. 点击 **调试** 进入 DAP 调试会话。",
        "4. 使用 **实时变量查看** 打开波形面板观察 `g_motor_rpm` 等变量。",
        "",
        "> 本页面是界面复刻演示，所有数据均为模拟值。"
    ].join("\n");

    var PID_C = [
        "/**",
        " * @file    pid.c",
        " * @brief   Discrete PID controller implementation",
        " */",
        "",
        '#include "pid.h"',
        "",
        "void pid_init(PID_HandleTypeDef *h, float kp, float ki, float kd, float dt)",
        "{",
        "    h->kp = kp;",
        "    h->ki = ki;",
        "    h->kd = kd;",
        "    h->dt = dt;",
        "    h->integral = 0.0f;",
        "    h->prev_error = 0.0f;",
        "    h->output = 0.0f;",
        "}",
        "",
        "float pid_update(PID_HandleTypeDef *h, float setpoint, float measured)",
        "{",
        "    float error = setpoint - measured;",
        "    h->integral += h->ki * error * h->dt;",
        "    float deriv = (error - h->prev_error) / h->dt;",
        "    h->prev_error = error;",
        "    h->output = h->kp * error + h->integral + h->kd * deriv;",
        "    return h->output;",
        "}"
    ].join("\n");

    var TASKS_C = [
        "/**",
        " * @file    tasks.c",
        " * @brief   FreeRTOS kernel task scheduler (excerpt)",
        " */",
        "",
        '#include "FreeRTOS.h"',
        '#include "task.h"',
        "",
        "static void prvCheckTasksWaitingTermination(void)",
        "{",
        "    BaseType_t deleted = pdFALSE;",
        "    if (uxDeletedTasksWaitingCleanUp > 0U) {",
        "        taskENTER_CRITICAL();",
        "        deleted = uxDeletedTasksWaitingCleanUp;",
        "        taskEXIT_CRITICAL();",
        "    }",
        "    (void)deleted;",
        "}",
        "",
        "static void prvIdleTask(void *pvParameters)",
        "{",
        "    (void)pvParameters;",
        "    for (;;) {",
        "        prvCheckTasksWaitingTermination();",
        "        if (listCURRENT_LIST_LENGTH(&pxReadyTasksLists[tskIDLE_PRIORITY]) > 1U) {",
        "            taskYIELD();",
        "        }",
        "        portYIELD();",
        "    }",
        "}"
    ].join("\n");

    var FILES = {
        "main.c": { label: "main.c", language: "C", path: "Core/Src/main.c", content: MAIN_C, modified: true },
        "pid.c": { label: "pid.c", language: "C", path: "Core/Src/pid.c", content: PID_C, modified: false },
        "tasks.c": {
            label: "tasks.c",
            language: "C",
            path: "Middlewares/Third_Party/FreeRTOS/tasks.c",
            content: TASKS_C,
            modified: false
        },
        "FreeRTOSConfig.h": {
            label: "FreeRTOSConfig.h",
            language: "C",
            path: "Core/Inc/FreeRTOSConfig.h",
            content: FREERTOS_CONFIG,
            modified: false
        },
        "README.md": {
            label: "README.md",
            language: "Markdown",
            path: "README.md",
            content: README_MD,
            modified: false
        }
    };

    var EXPLORER = [
        {
            type: "folder",
            label: ".vscode",
            open: false,
            children: [
                { type: "file", label: "c_cpp_properties.json" },
                { type: "file", label: "launch.json" },
                { type: "file", label: "tasks.json" }
            ]
        },
        {
            type: "folder",
            label: "Core",
            open: true,
            children: [
                {
                    type: "folder",
                    label: "Inc",
                    open: false,
                    children: [
                        { type: "file", label: "main.h" },
                        { type: "file", label: "FreeRTOSConfig.h" },
                        { type: "file", label: "stm32f4xx_hal_conf.h" },
                        { type: "file", label: "pid.h" },
                        { type: "file", label: "imu.h" }
                    ]
                },
                {
                    type: "folder",
                    label: "Src",
                    open: true,
                    children: [
                        { type: "file", label: "main.c", modified: true },
                        { type: "file", label: "freertos.c", modified: true },
                        { type: "file", label: "stm32f4xx_it.c" },
                        { type: "file", label: "system_stm32f4xx.c" },
                        { type: "file", label: "pid.c" },
                        { type: "file", label: "imu.c" }
                    ]
                }
            ]
        },
        {
            type: "folder",
            label: "Drivers",
            open: false,
            children: [
                {
                    type: "folder",
                    label: "STM32F4xx_HAL_Driver",
                    open: false,
                    children: [
                        { type: "file", label: "stm32f4xx_hal_adc.c" },
                        { type: "file", label: "stm32f4xx_hal_tim.c" }
                    ]
                },
                {
                    type: "folder",
                    label: "CMSIS",
                    open: false,
                    children: [
                        { type: "file", label: "core_cm4.h" },
                        { type: "file", label: "stm32f407xx.h" }
                    ]
                }
            ]
        },
        {
            type: "folder",
            label: "Middlewares",
            open: false,
            children: [
                {
                    type: "folder",
                    label: "Third_Party",
                    open: false,
                    children: [
                        {
                            type: "folder",
                            label: "FreeRTOS",
                            open: false,
                            children: [
                                { type: "file", label: "tasks.c" },
                                { type: "file", label: "queue.c" }
                            ]
                        }
                    ]
                }
            ]
        },
        {
            type: "folder",
            label: "build",
            open: false,
            children: [
                {
                    type: "folder",
                    label: "Debug",
                    open: false,
                    children: [
                        { type: "file", label: "EmberProbeDemo.elf" },
                        { type: "file", label: "EmberProbeDemo.map" },
                        { type: "file", label: "EmberProbeDemo.bin" }
                    ]
                }
            ]
        },
        { type: "file", label: ".mxproject" },
        { type: "file", label: "EmberProbeDemo.ioc" },
        { type: "file", label: "README.md" }
    ];

    var SEARCH_RESULTS = [
        {
            file: "Core/Src/main.c",
            matches: [
                { line: 24, text: "uint16_t g_motor_rpm     = 0;" },
                { line: 87, text: "g_motor_rpm = (uint16_t)pid_update(&pid, g_setpoint, g_measured);" },
                { line: 110, text: "g_measured = encoder_get_rpm() / MOTOR_POLE_PAIRS;" }
            ]
        },
        {
            file: "Core/Src/pid.c",
            matches: [
                { line: 41, text: "float pid_update(PID_HandleTypeDef *h, float setpoint, float measured)" },
                { line: 58, text: "h->integral += h->ki * h->error * h->dt;" }
            ]
        },
        {
            file: "Core/Inc/pid.h",
            matches: [{ line: 18, text: "float pid_update(PID_HandleTypeDef *h, float setpoint, float measured);" }]
        }
    ];

    var SCM_CHANGES = [
        { label: "Core/Src/main.c", status: "M", folder: "Core/Src" },
        { label: "Core/Src/freertos.c", status: "M", folder: "Core/Src" },
        { label: "Core/Src/pid.c", status: "U", folder: "Core/Src" },
        { label: "Core/Inc/pid.h", status: "U", folder: "Core/Inc" }
    ];

    var DEBUG = {
        name: "EmberProbe (J-Link)",
        frame: "ControlTask()",
        file: "main.c",
        breakpoints: [],
        callStack: [
            { name: "ControlTask", detail: "main.c:103", active: true },
            { name: "vTaskDelayUntil", detail: "tasks.c:1682" },
            { name: "prvPortStartFirstTask", detail: "port.c:412" }
        ],
        variables: [
            {
                name: "pid",
                value: "{…}",
                type: "PID_HandleTypeDef",
                children: [
                    { name: "kp", value: "1.85", type: "float" },
                    { name: "ki", value: "0.42", type: "float" },
                    { name: "kd", value: "0.06", type: "float" },
                    { name: "integral", value: "18.437", type: "float" },
                    { name: "output", value: "742.16", type: "float" }
                ]
            },
            { name: "g_sensor_temp", value: "36.412", type: "float" },
            { name: "g_motor_rpm", value: "1447", type: "uint16_t" },
            {
                name: "g_imu",
                value: "{…}",
                type: "imu_sample_t",
                children: [
                    {
                        name: "accel",
                        value: "[3]",
                        type: "float[3]",
                        children: [
                            { name: "[0]", value: "0.0214", type: "float" },
                            { name: "[1]", value: "-0.0087", type: "float" },
                            { name: "[2]", value: "0.9812", type: "float" }
                        ]
                    },
                    { name: "gyro", value: "[3]", type: "float[3]" },
                    { name: "temp", value: "36.81", type: "float" },
                    { name: "timestamp", value: "0x1F4A03C2", type: "uint32_t" }
                ]
            },
            // Values follow the built-in debugger's STL summaries (src/debug/stl.js).
            {
                name: "g_history",
                value: "vector length 10, capacity 16",
                type: "std::vector<float>",
                children: [
                    { name: "[0]", value: "36.41", type: "float" },
                    { name: "[1]", value: "36.42", type: "float" },
                    { name: "[2]", value: "36.4", type: "float" },
                    { name: "[3]", value: "36.38", type: "float" },
                    { name: "[4]", value: "36.39", type: "float" },
                    { name: "[5]", value: "36.43", type: "float" },
                    { name: "[6]", value: "36.45", type: "float" },
                    { name: "[7]", value: "36.44", type: "float" },
                    { name: "[8]", value: "36.42", type: "float" },
                    { name: "[9]", value: "36.4", type: "float" }
                ]
            },
            {
                name: "g_fw_version",
                value: '"1.4.2" (length 5)',
                type: "std::string",
                children: [
                    { name: "[0]", value: "49 '1'", type: "char" },
                    { name: "[1]", value: "46 '.'", type: "char" },
                    { name: "[2]", value: "52 '4'", type: "char" },
                    { name: "[3]", value: "46 '.'", type: "char" },
                    { name: "[4]", value: "50 '2'", type: "char" }
                ]
            },
            {
                name: "g_params",
                value: "map length 3",
                type: "std::map<unsigned short, float>",
                children: [
                    {
                        name: "[0]",
                        value: "1",
                        children: [
                            { name: "key", value: "1", type: "const unsigned short" },
                            { name: "value", value: "1.85", type: "float" }
                        ]
                    },
                    {
                        name: "[1]",
                        value: "2",
                        children: [
                            { name: "key", value: "2", type: "const unsigned short" },
                            { name: "value", value: "0.42", type: "float" }
                        ]
                    },
                    {
                        name: "[2]",
                        value: "3",
                        children: [
                            { name: "key", value: "3", type: "const unsigned short" },
                            { name: "value", value: "0.06", type: "float" }
                        ]
                    }
                ]
            },
            {
                name: "g_rx_queue",
                value: "deque length 3",
                type: "std::deque<unsigned short>",
                children: [
                    { name: "[0]", value: "1447", type: "unsigned short" },
                    { name: "[1]", value: "1452", type: "unsigned short" },
                    { name: "[2]", value: "1449", type: "unsigned short" }
                ]
            },
            {
                name: "g_offset",
                value: "optional engaged",
                type: "std::optional<float>",
                children: [{ name: "value", value: "0.125", type: "float" }]
            },
            {
                name: "g_driver",
                value: "unique_ptr 0x20001a40",
                type: "std::unique_ptr<Driver>",
                children: [
                    {
                        name: "value",
                        value: "{…}",
                        type: "Driver",
                        children: [
                            { name: "duty", value: "0.62", type: "float" },
                            { name: "fault", value: "false", type: "bool" }
                        ]
                    }
                ]
            },
            {
                name: "g_last_error",
                value: "variant index 0: int",
                type: "std::variant<int, float>",
                children: [{ name: "value", value: "0", type: "int" }]
            },
            {
                name: "g_telemetry_frame",
                value: "{…}",
                type: "telemetry_frame_t",
                children: [
                    { name: "rpm", value: "1447", type: "uint16_t" },
                    { name: "voltage", value: "24.02", type: "float" },
                    { name: "current", value: "1.83", type: "float" }
                ]
            }
        ],
        watch: [
            { name: "g_motor_rpm", value: "1447", type: "uint16_t" },
            { name: "pid.integral", value: "18.437", type: "float" },
            { name: "g_imu.temp", value: "36.81", type: "float" }
        ]
    };

    var OUTPUT_LINES = [
        { cls: "title", text: "EmberProbe 芯片诊断 — 2026/10/5 14:32:08" },
        { cls: "", text: "目标: stm32f4x.cpu" },
        {
            cls: "",
            text: "解析: Core=Cortex-M4，Core Rev=r0p1，Device ID=0x1007 0x6435，Revision ID=0x1007，Flash=1024 KB，UID=0x002E 004D 3038 5157 3236 3813，State=halted"
        },
        { cls: "", text: "" },
        { cls: "dim", text: "命令:" },
        { cls: "", text: "  -c init" },
        { cls: "", text: "  -c reset halt" },
        { cls: "", text: "  -c flash probe 0" },
        { cls: "", text: "  -c mdw 0xE0042000 4" },
        { cls: "", text: "  -c mdw 0x1FFF7A10 4" },
        { cls: "", text: "" },
        { cls: "dim", text: "原始输出:" },
        { cls: "", text: "  device id = 0x10076435" },
        { cls: "", text: "  flash size = 1024 kbytes" },
        { cls: "", text: "  unique id = 0x002E004D 30385157 32363813" }
    ];

    var PROBLEMS = [
        { severity: "warning", file: "main.c", line: 47, message: '未使用的变量 "g_debug_counter"', source: "clangd" },
        {
            severity: "warning",
            file: "main.c",
            line: 74,
            message: "隐式转换可能丢失精度: double -> float",
            source: "clangd"
        }
    ];

    // The English window: every Chinese string an English recording or tour shows.
    var ENGLISH = {
        文件: "File",
        编辑: "Edit",
        选择: "Selection",
        查看: "View",
        转到: "Go",
        运行: "Run",
        帮助: "Help",
        主菜单: "Main menu",
        活动栏: "Activity bar",
        后退: "Back",
        前进: "Forward",
        搜索或运行命令: "Search or run a command",
        切换主侧边栏: "Toggle Primary Side Bar",
        切换面板: "Toggle Panel",
        切换辅助侧边栏: "Toggle Secondary Side Bar",
        自定义布局: "Customize Layout",
        最小化: "Minimize",
        最大化: "Maximize",
        关闭: "Close",
        搜索: "Search",
        源代码管理: "Source Control",
        扩展: "Extensions",
        账户: "Accounts",
        管理: "Manage",
        新建文件: "New File",
        新建文件夹: "New Folder",
        刷新: "Refresh",
        全部折叠: "Collapse All",
        大纲: "Outline",
        时间线: "Timeline",
        替换: "Replace",
        更多操作: "More Actions",
        提交: "Commit",
        图表: "Graph",
        开始调试: "Start Debugging",
        启动调试: "Start Debugging",
        打开: "Open",
        添加: "Add",
        切换激活断点: "Toggle Breakpoints",
        清除扩展搜索结果: "Clear Extensions Search",
        禁用: "Disable",
        卸载: "Uninstall",
        切换版本: "Switch Version",
        推荐: "Recommended",
        侧边栏: "Side Bar",
        拖动调整宽度: "Drag to resize",
        拆分编辑器: "Split Editor",
        实时变量查看: "Live Watch",
        "搜索 RTT 终端": "Find in RTT Terminal",
        "清除 RTT 输出": "Clear RTT Output",
        新建终端: "New Terminal",
        拆分终端: "Split Terminal",
        最大化面板: "Maximize Panel",
        关闭面板: "Close Panel",
        辅助侧边栏: "Secondary Side Bar",
        "没有打开的视图。": "No views are open.",
        拖动调试工具栏: "Drag debug toolbar",
        继续: "Continue",
        暂停: "Pause",
        单步跳过: "Step Over",
        单步调试: "Step Into",
        单步跳出: "Step Out",
        重启: "Restart",
        停止: "Stop",
        打开远程窗口: "Open a Remote Window",
        当前分支: "Current Branch",
        同步更改: "Synchronize Changes",
        "问题（0 个错误，2 个警告）": "problems (0 errors, 2 warnings)",
        调试会话: "Debug Session",
        通知: "Notifications",
        输入命令名称: "Type a command",
        确定: "OK",
        主侧边栏: "Primary Side Bar",
        面板: "Panel",
        颜色主题: "Color Theme",
        "深色现代 · Dark Modern": "Dark Modern",
        "浅色现代 · Light Modern": "Light Modern",
        首选项: "Preferences",
        下载程序: "Flash firmware",
        "检查 OpenOCD 环境": "Check OpenOCD Environment",
        "下载/配置官方 SVD": "Download or Configure Official SVD",
        "显示 EmberProbe (Flash & Debug)": "Show EmberProbe (Flash & Debug)",
        显示资源管理器: "Show Explorer",
        切换终端: "Toggle Terminal",
        重新加载窗口: "Reload Window",
        开发者: "Developer",
        视图: "View",
        调试: "Debug",
        "OpenOCD 0.12.0 可用（J-Link · SWD 4000 kHz）": "OpenOCD 0.12.0 available (J-Link · SWD 4000 kHz)",
        "SVD 已配置：STM32F407.svd": "SVD configured for STM32F407.svd",
        工作区设置: "Workspace Settings",
        芯片诊断: "Chip Diagnostics",
        "该文件未包含在复刻演示中：": "File unavailable in this simulation: ",
        账户同步为演示占位: "Account sync is unavailable in the simulation.",
        "菜单「": "Menu “",
        "」为演示占位，请使用 Ctrl+Shift+P 命令面板": "” is simulated. Use the Command Palette (Ctrl+Shift+P).",
        窗口控制为演示占位: "Window controls are simulated.",
        "已提交：": "Committed: ",
        请输入提交消息: "Enter a commit message",
        "检测到 2 个问题（0 个错误，2 个警告）": "2 problems (0 errors, 2 warnings)",
        "3 个文件中有 6 个结果": "6 results in 3 files",
        "消息（按 Ctrl+Enter 提交）": "Message (Ctrl+Enter to commit)",
        "STM32 烧录、DAP 调试、实时变量采样、SVD 外设查看与 FreeRTOS 任务分析":
            "MCU flashing, debugging, live sampling, peripherals and FreeRTOS tasks",
        "IntelliSense、调试与代码浏览": "IntelliSense, debugging and code navigation",
        "FOC 电机控制器演示": "FOC motor controller demo",
        "通过 EmberProbe 扩展可以实时观察下列全局变量、外设寄存器与 FreeRTOS 任务。":
            "Watch these globals, peripheral registers and FreeRTOS tasks live with EmberProbe.",
        实时变量面板观察的全局量: "Globals watched in the live values panel",
        "初始化 ADC、TIM2 PWM 与编码器接口": "Initialize the ADC, TIM2 PWM and encoder interface",
        "读取母线电压/电流与 NTC 温度": "Read bus voltage, bus current and NTC temperature",
        "1 kHz 电流环 + 位置环控制任务": "1 kHz current and position control task",
        "断点所在行：EmberProbe 会在这里暂停并显示实时变量":
            "Breakpoint line: EmberProbe pauses here and shows live values",
        "5 ms 传感器融合任务": "5 ms sensor fusion task",
        "20 ms 通信任务：USB-CDC / CAN 遥测": "20 ms communication task: USB-CDC and CAN telemetry",
        不应到达这里: "Should never get here",
        "EmberProbe DAP 会话已启动": "EmberProbe DAP session started",
        已加载符号: "Symbols loaded",
        " 个全局变量": " globals",
        " 个 FreeRTOS 任务": " FreeRTOS tasks",
        断点命中: "Breakpoint hit",
        调试控制台: "Debug Console",
        运行和调试: "Run and Debug",
        调用堆栈: "Call Stack",
        资源管理器: "Explorer",
        "空格: 4": "Spaces: 4",
        问题: "Problems",
        输出: "Output",
        终端: "Terminal",
        任务: "Tasks",
        变量: "Variables",
        监视: "Watch",
        断点: "Breakpoints"
    };
    var ENGLISH_KEYS = Object.keys(ENGLISH).sort(function (a, b) {
        return b.length - a.length;
    });

    function translate(text) {
        return ENGLISH_KEYS.reduce(function (result, key) {
            return result.split(key).join(ENGLISH[key]);
        }, text);
    }

    function useEnglish() {
        for (const command of COMMANDS) {
            command.title = translate(command.title);
            command.category = translate(command.category || "");
            if (command.action.startsWith("toast:")) command.action = translate(command.action);
        }
        Object.keys(FILES).forEach(function (name) {
            FILES[name].content = translate(FILES[name].content);
        });
    }

    function translateDocument(root) {
        for (const node of root.querySelectorAll("[title], [aria-label], [placeholder]")) {
            for (const attr of ["title", "aria-label", "placeholder"]) {
                if (node.hasAttribute(attr)) node.setAttribute(attr, translate(node.getAttribute(attr)));
            }
        }
        var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) walker.currentNode.textContent = translate(walker.currentNode.textContent);
    }

    var COMMANDS = [
        { id: "workbench.action.selectTheme", title: "颜色主题", category: "首选项", action: "theme" },
        { id: "mockup.theme.light", title: "浅色现代 · Light Modern", category: "颜色主题", action: "theme:light" },
        { id: "mockup.theme.dark", title: "深色现代 · Dark Modern", category: "颜色主题", action: "theme:dark" },
        { id: "mcu-vscode.debug", title: "启动调试", category: "EmberProbe", action: "debug", key: "F5" },
        { id: "mcu-vscode.download", title: "下载程序", category: "EmberProbe", action: "download" },
        { id: "mcu-vscode.openLiveWatch", title: "实时变量查看", category: "EmberProbe", action: "livewatch" },
        {
            id: "workbench.action.openWorkspaceSettingsFile",
            title: "RTT 工作区设置 (JSON)",
            category: "EmberProbe",
            action: "rttSettings"
        },
        {
            id: "mcu-vscode.checkOpenOcd",
            title: "检查 OpenOCD 环境",
            category: "EmberProbe",
            action: "toast:OpenOCD 0.12.0 可用（J-Link · SWD 4000 kHz）"
        },
        {
            id: "mcu-vscode.downloadOfficialSvd",
            title: "下载/配置官方 SVD",
            category: "EmberProbe",
            action: "toast:SVD 已配置：STM32F407.svd"
        },
        {
            id: "workbench.view.emberprobe",
            title: "显示 EmberProbe (Flash & Debug)",
            category: "视图",
            action: "view:emberprobe"
        },
        { id: "workbench.view.explorer", title: "显示资源管理器", category: "视图", action: "view:explorer" },
        {
            id: "workbench.action.terminal.toggle",
            title: "切换终端",
            category: "视图",
            action: "panel:terminal",
            key: "Ctrl+`"
        },
        {
            id: "workbench.action.toggleSidebar",
            title: "切换主侧边栏",
            category: "视图",
            action: "toggleSidebar",
            key: "Ctrl+B"
        },
        {
            id: "workbench.action.togglePanel",
            title: "切换面板",
            category: "视图",
            action: "togglePanel",
            key: "Ctrl+J"
        },
        { id: "debug.continue", title: "继续", category: "调试", action: "resume", key: "F5" },
        { id: "debug.pause", title: "暂停", category: "调试", action: "pause", key: "F6" },
        { id: "debug.stepOver", title: "单步跳过", category: "调试", action: "step", key: "F10" },
        { id: "debug.stepInto", title: "单步调试", category: "调试", action: "step", key: "F11" },
        { id: "debug.stop", title: "停止", category: "调试", action: "stopDebug", key: "Shift+F5" },
        { id: "workbench.action.reloadWindow", title: "重新加载窗口", category: "开发者", action: "reload" }
    ];

    return {
        FILES: FILES,
        translate: translate,
        useEnglish: useEnglish,
        translateDocument: translateDocument,
        EXPLORER: EXPLORER,
        SEARCH_RESULTS: SEARCH_RESULTS,
        SCM_CHANGES: SCM_CHANGES,
        DEBUG: DEBUG,
        OUTPUT_LINES: OUTPUT_LINES,
        PROBLEMS: PROBLEMS,
        COMMANDS: COMMANDS
    };
});
