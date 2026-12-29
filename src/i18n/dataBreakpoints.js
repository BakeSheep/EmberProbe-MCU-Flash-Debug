"use strict";

const en = Object.freeze({
    "sb.dataWrite": "Break on Value Change",
    "sb.dataRead": "Break on Read",
    "sb.dataAccess": "Break on Access",
    "sb.dataMenu": "Data Breakpoints",
    "sb.dataPause": "Pause to Set / Manage Data Breakpoints",
    "sb.dataLoading": "Checking available data breakpoints…",
    "sb.dataNoSession": "Select an available EmberProbe built-in debug session",
    "sb.dataUnsupported": "Storage cannot be confirmed for this display item; select an addressable scalar or member",
    "sb.dataStale": "The debug session or variable changed; reopen the menu",
    "sb.dataCondition": "Edit Condition…",
    "sb.dataConditionPrompt": "Data breakpoint condition (leave empty to remove)",
    "sb.dataEnabled": "Enabled",
    "sb.dataDisabled": "Disabled",
    "sb.dataFailed": "Could not enable",
    "sb.dataStorage": "{address} · {bytes} bytes",
    "dbg.dataBreakpointUnsafe":
        "Cannot continue while an unconfirmed software watchpoint remains enabled. Delete or disable it in the GDB console, then retry.",
    "debug.dataBreakpointInvalid": "Invalid, stale, ambiguous, or unavailable data breakpoint target.",
    "debug.dataBreakpointSize":
        "Hardware data breakpoints require addressable, naturally aligned storage of 1, 2, or 4 bytes.",
    "debug.dataBreakpointLimit": "This session has reached the limit of 1024 data breakpoint identities.",
    "debug.dataBreakpointStorage":
        "{name}: fixed storage at {address}, {bytes} bytes (this session; after activation, re-enabling keeps this address).",
    "debug.dataBreakpointUnavailable": "Data breakpoint unavailable: {error}",
    "debug.dataBreakpointHitCondition": "Data breakpoint hit conditions are not supported.",
    "debug.dataBreakpointHardware":
        "GDB did not confirm a hardware watchpoint. Software watchpoints are not supported.",
    "debug.dataBreakpointResources":
        "Cannot arm the hardware data breakpoint. The target may have too few watchpoint resources or may not support this access type. GDB: {error}",
    "debug.dataBreakpointConflict":
        'Address {address} already has a "{access}" data breakpoint. OpenOCD cannot arm hardware watchpoints of different types at one address; remove it first, or keep a single "Break on Access".',
    "debug.dataBreakpointRemove": "Could not remove the previous data breakpoint; it remains tracked. GDB: {error}",
    "debug.dataBreakpointChanged": "GDB changed or disabled this data breakpoint; refresh or re-enable it in VS Code.",
    "debug.dataBreakpointStopped": "Data breakpoint: {name}",
    "debug.dataBreakpointValues": "Old value: {old}; new value: {new}",
    "debug.dataBreakpointValue": "Value: {value}"
});

const zh = Object.freeze({
    "sb.dataWrite": "值变化时中断",
    "sb.dataRead": "读取时中断",
    "sb.dataAccess": "访问时中断",
    "sb.dataMenu": "数据断点",
    "sb.dataPause": "暂停后设置／管理数据断点",
    "sb.dataLoading": "正在查询可用的数据断点…",
    "sb.dataNoSession": "需要选择一个可用的 EmberProbe 内置调试会话",
    "sb.dataUnsupported": "此显示项无法确认真实存储位置，请选择可寻址的标量变量或成员",
    "sb.dataStale": "调试会话或变量状态已改变，请重新打开菜单",
    "sb.dataCondition": "编辑条件…",
    "sb.dataConditionPrompt": "数据断点条件（留空移除条件）",
    "sb.dataEnabled": "已启用",
    "sb.dataDisabled": "已禁用",
    "sb.dataFailed": "未成功启用",
    "sb.dataStorage": "{address} · {bytes} 字节",
    "dbg.dataBreakpointUnsafe":
        "未确认的监视点仍处于启用状态，无法继续运行。请先在 GDB 控制台删除或禁用此监视点，再重试。",
    "debug.dataBreakpointInvalid": "数据断点目标无效、已过期、存在歧义或不可用。",
    "debug.dataBreakpointSize": "硬件数据断点要求存储可寻址、自然对齐，且大小为 1、2 或 4 字节。",
    "debug.dataBreakpointLimit": "当前会话已达到 1024 个数据断点标识的上限。",
    "debug.dataBreakpointStorage":
        "{name}：固定存储地址 {address}，{bytes} 字节（仅当前会话；首次启用后，重新启用仍监视此地址）。",
    "debug.dataBreakpointUnavailable": "数据断点不可用：{error}",
    "debug.dataBreakpointHitCondition": "数据断点暂不支持命中次数条件。",
    "debug.dataBreakpointHardware": "GDB 未确认此监视点为硬件监视点，不支持软件监视点。",
    "debug.dataBreakpointResources":
        "无法启用硬件数据断点：目标的硬件监视资源可能不足，或不支持此访问类型。GDB：{error}",
    "debug.dataBreakpointConflict":
        "地址 {address} 已有一个“{access}”数据断点。OpenOCD 不能在同一地址同时设置不同类型的硬件监视点；请先删除它，或只保留一个“访问时中断”。",
    "debug.dataBreakpointRemove": "无法删除之前的数据断点，仍保留其跟踪信息。GDB：{error}",
    "debug.dataBreakpointChanged": "GDB 已更改或禁用此数据断点，请在 VS Code 中刷新或重新启用。",
    "debug.dataBreakpointStopped": "数据断点：{name}",
    "debug.dataBreakpointValues": "原值：{old}；新值：{new}",
    "debug.dataBreakpointValue": "当前值：{value}"
});

module.exports = { en, zh };
