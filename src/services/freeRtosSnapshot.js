"use strict";

const { quote } = require("../debug/mi");
const { fileKey } = require("../debug/symbolDirectory");

const LIMITS = Object.freeze({ tasks: 256, nodes: 4096, bytes: 256 * 1024, stack: 64 * 1024, timeMs: 15000 });
const TCP_TIME_BUDGET_MS = 30000;
const snapshotTimeBudgetMs = (session) =>
    session?.config?.__emberprobeBackendKind === "tcp" ? TCP_TIME_BUDGET_MS : LIMITS.timeMs;
// The kernel list heads are .bss statics of tasks.c and normally adjacent, so nearby heads are read as one block.
const WINDOW = Object.freeze({ span: 4096, gap: 1024 });
// member names the TCB item each list links. Tasks unblocked while the scheduler is suspended are
// queued on xPendingReadyList by their event item; every other kernel list uses the state item.
const KERNEL_LISTS = Object.freeze([
    { name: "pxDelayedTaskList", state: "blocked", pointer: true, member: "xStateListItem", optional: false },
    { name: "pxOverflowDelayedTaskList", state: "blocked", pointer: true, member: "xStateListItem", optional: false },
    { name: "xSuspendedTaskList", state: "suspended", pointer: false, member: "xStateListItem", optional: false },
    { name: "xPendingReadyList", state: "pending-ready", pointer: false, member: "xEventListItem", optional: false },
    { name: "xTasksWaitingTermination", state: "deleted", pointer: false, member: "xStateListItem", optional: true }
]);
// The lists the delayed-list pointers alternate between; resolved only to widen the read window.
const DELAYED_LISTS = Object.freeze(["xDelayedTaskList1", "xDelayedTaskList2"]);
// Target metadata and typed layouts are stable within the session until symbols are reloaded. The directory
// returns the same entry array until then, so keying on that array drops the cache with every symbol change.
const kernelCache = new WeakMap();

function numeric(value) {
    const match = String(value).match(/^\s*(0x[\da-f]+|\d+)(?=\s|$)/i);
    if (!match || BigInt(match[1]) > 0xffffffffn) throw new Error("Invalid ARM32 RTOS value");
    return Number(BigInt(match[1]));
}
const addressText = (address) => `0x${address.toString(16)}`;

// Decode only through GDB's typed layout and bounded paused memory reads. Never call the inferior.
class FreeRtosSnapshot {
    constructor(session) {
        this.session = session;
    }
    async snapshot(options = {}) {
        const includeStackUsage = options.includeStackUsage === undefined ? true : options.includeStackUsage === true;
        const taskFilter =
            typeof options.task === "string" && options.task.trim() ? options.task.trim().toLowerCase() : "";
        this.session.paused();
        const generation = this.session.variableStore.snapshot();
        const result = { kernel: { name: "FreeRTOS", supported: false }, tasks: [], partial: false, diagnostics: [] };
        const context = {
            generation,
            bytes: 0,
            nodes: 0,
            deadline: Infinity,
            result,
            window: [],
            uncacheable: false
        };
        try {
            // Exclude cold local GDB symbol loading from the target-read time budget.
            const directory = await this.session.symbolDirectory.load();
            this.session.variableStore.check(generation);
            context.deadline = Date.now() + snapshotTimeBudgetMs(this.session);
            this.check(context);
            const multiImage = (this.session.config?.symbolFiles?.length || 0) > 1;
            const primary = this.session.config?.primarySymbolFile;
            if (multiImage && !primary) throw new Error("FreeRTOS requires a primary symbol image");
            const entries = multiImage ? directory.filter((entry) => entry.image === fileKey(primary)) : directory;
            const current = entries.filter((entry) => entry.name === "pxCurrentTCB");
            if (entries.some((entry) => entry.name === "pxCurrentTCBs"))
                throw new Error("FreeRTOS SMP snapshots are not supported");
            if (current.length !== 1 || !current[0].expression)
                throw new Error("FreeRTOS pxCurrentTCB is missing or ambiguous in the primary image");
            const symbol = (name) => {
                const matches = entries.filter(
                    (entry) => entry.name === name && (!entry.isStatic || entry.file === current[0].file)
                );
                if (matches.length !== 1 || !matches[0].expression)
                    throw new Error(`FreeRTOS ${name} is missing or ambiguous`);
                return matches[0].expression;
            };
            let kernel = kernelCache.get(directory);
            if (!kernel || kernel.primary !== primary) kernel = { primary, verified: false, statics: null };
            if (!kernel.verified) {
                if (multiImage) {
                    const expected = await this.evaluate(`(unsigned long)&(${current[0].expression})`, context);
                    const actual = await this.evaluate("(unsigned long)&(pxCurrentTCB)", context);
                    if (
                        !current[0].symbolAddress ||
                        expected !== Number(BigInt(current[0].symbolAddress)) ||
                        actual !== expected
                    )
                        throw new Error("GDB RTOS symbol lookup does not select the primary image");
                }
                const width = await this.evaluate("sizeof(void*)", context);
                const target = await this.session.captureConsole(async () => {
                    await this.session.mi.command('-interpreter-exec console "show architecture"');
                    await this.session.mi.command('-interpreter-exec console "show endian"');
                });
                this.check(context);
                const architecture = target.match(/\barm(?:v[\w.-]+)?\b/i)?.[0] || "";
                const arm32LittleEndian = width === 4 && /little endian/i.test(target);
                let cortexM = /^armv[678][\w.-]*m\b/i.test(architecture);
                if (arm32LittleEndian && !cortexM && architecture && !/-[ar]$/i.test(architecture)) {
                    // A name without an A/R profile does not identify the core: GDB reports "arm"/"armv7" for
                    // some Cortex-M images and its "armv3m" default for one without Tag_CPU_arch. The M-profile
                    // register description uses xpsr instead of cpsr; listing names reads metadata, not registers.
                    const registers = await this.session.mi.command("-data-list-register-names");
                    this.check(context);
                    const names = Array.isArray(registers["register-names"])
                        ? registers["register-names"]
                              .filter((name) => typeof name === "string")
                              .map((name) => name.toLowerCase())
                        : [];
                    cortexM = names.includes("xpsr") && !names.includes("cpsr");
                }
                if (!arm32LittleEndian || !cortexM)
                    throw new Error(
                        "FreeRTOS snapshots currently require a little-endian single-core Cortex-M ARM32 target. " +
                            `GDB: pointer size ${width} bytes; ${target.trim().replace(/\s+/g, " ").slice(0, 512)}`
                    );
                kernel.verified = true;
                kernelCache.set(directory, kernel);
            }
            if (multiImage) result.kernel.symbolImage = primary;
            const currentTcb = await this.evaluate(current[0].expression, context);
            const optionalSymbol = async (name) => {
                const matches = entries.filter(
                    (entry) => entry.name === name && (!entry.isStatic || entry.file === current[0].file)
                );
                if (matches.length !== 1 || !matches[0].expression) return undefined;
                try {
                    return await this.evaluate(matches[0].expression, context);
                } catch (error) {
                    this.check(context);
                    this.diagnostic(context, `${name}: ${error.message}`);
                    return undefined;
                }
            };
            const scheduler = await optionalSymbol("xSchedulerRunning");
            const taskCount = await optionalSymbol("uxCurrentNumberOfTasks");
            result.kernel.state = scheduler === 0 ? "not-started" : scheduler === 1 ? "running" : "unknown";
            // Before the scheduler starts FreeRTOS lists are zero-initialized, not
            // circular lists yet. xSchedulerRunning is the strongest signal here:
            // uxCurrentNumberOfTasks is frequently optimized out in a debug build,
            // so requiring that optional symbol made the first stop walk BSS zeros
            // and report fake list corruption. When the scheduler symbol is absent,
            // retain the stricter current-TCB/task-count corroboration.
            const preScheduler = currentTcb === 0 && (scheduler === 0 || (scheduler === undefined && taskCount === 0));
            if (preScheduler) {
                this.check(context);
                result.kernel.supported = true;
                result.kernel.state = scheduler === 0 ? "not-started" : "no-tasks";
                return result;
            }
            // A null pxCurrentTCB with neither kernel static available is undecidable. Walking the
            // zero-initialized lists would report them as corrupt, which is what the corroboration
            // above exists to prevent; say that the state cannot be determined instead.
            if (currentTcb === 0 && scheduler === undefined && taskCount === undefined) {
                this.check(context);
                result.kernel.supported = true;
                this.diagnostic(
                    context,
                    "pxCurrentTCB is null and neither xSchedulerRunning nor uxCurrentNumberOfTasks is available, so a pre-scheduler stop cannot be told apart from list corruption"
                );
                return result;
            }
            const statics =
                kernel.statics || (await this.statics(symbol, multiImage ? current[0].expression : null, context));
            // Keep only layouts whose failures, if any, came from the firmware configuration. A query
            // that failed for another reason, such as the transport, is retried on the next stop.
            if (!context.uncacheable) kernel.statics = statics;
            const { tcb, list, item } = statics;
            const running = scheduler === 0 ? 0 : currentTcb;
            result.kernel.supported = true;
            result.kernel.layout = "GDB typed Cortex-M ARM32";
            const tasks = new Map();
            // TCBs already fetched together with the list node embedded in them.
            const tcbs = new Map();
            const pendingStackScans = [];
            const readTask = async (address, state) => {
                if (tasks.has(address)) {
                    const task = tasks.get(address);
                    if (task.state !== "running" && state === "pending-ready") task.state = state;
                    return;
                }
                if (tasks.size >= LIMITS.tasks) throw new Error("FreeRTOS task budget exceeded");
                const bytes = tcbs.get(address) || (await this.read(address, tcb.size, context));
                const number = (field) => this.field(bytes, tcb, field);
                const name = tcb.fields.pcTaskName;
                const nameBytes = bytes.subarray(name.offset, name.offset + name.size);
                const terminator = nameBytes.indexOf(0);
                const task = {
                    taskKey: addressText(address),
                    tcbAddress: addressText(address),
                    name: nameBytes.subarray(0, terminator < 0 ? nameBytes.length : terminator).toString("utf8"),
                    state: address === running ? "running" : state,
                    priority: number("uxPriority"),
                    stack: {
                        savedPointer: addressText(number("pxTopOfStack")),
                        baseAddress: addressText(number("pxStack"))
                    }
                };
                if (tcb.fields.uxBasePriority) task.basePriority = number("uxBasePriority");
                if (tcb.fields.ulRunTimeCounter) task.runtime = { counter: number("ulRunTimeCounter") };
                if (
                    state === "suspended" &&
                    tcb.fields["xEventListItem.pvContainer"] &&
                    number("xEventListItem.pvContainer")
                )
                    task.state = address === running ? "running" : "blocked";
                tasks.set(address, task);
                result.tasks.push(task);
                if (tcb.fields.pxEndOfStack) {
                    const base = number("pxStack"),
                        end = number("pxEndOfStack");
                    if (base && end >= base && end % 4 === 0 && base % 4 === 0 && end - base < 16 * 1024 * 1024) {
                        const total = end - base + 4;
                        task.stack.totalBytes = total;
                        if (includeStackUsage) pendingStackScans.push({ task, base, total, hasTotal: true });
                    } else this.diagnostic(context, `Stack bounds are unavailable for ${task.name}`);
                } else if (includeStackUsage) {
                    const base = number("pxStack");
                    const top = number("pxTopOfStack");
                    if (base && top >= base && base % 4 === 0 && top - base < 16 * 1024 * 1024) {
                        pendingStackScans.push({ task, base, total: Math.max(4, top - base), hasTotal: false });
                    }
                }
            };
            const walk = async (address, state, member = "xStateListItem") => {
                const header = await this.read(address, list.size, context);
                const length = this.field(header, list, "uxNumberOfItems");
                if (length > LIMITS.nodes) throw new Error("Invalid FreeRTOS list length");
                const sentinel = address + list.fields.xListEnd.offset;
                let next = this.field(header, list, "xListEnd.pxNext");
                const seen = new Set();
                while (next !== sentinel) {
                    if (seen.has(next) || seen.size >= length) throw new Error("Corrupt FreeRTOS list cycle or length");
                    if (++context.nodes > LIMITS.nodes) throw new Error("FreeRTOS list node budget exceeded");
                    seen.add(next);
                    const node = await this.listNode(next, member, statics, tcbs, context);
                    await readTask(this.field(node, item, "pvOwner"), state);
                    next = this.field(node, item, "pxNext");
                }
                if (seen.size !== length) throw new Error("FreeRTOS list ended before its declared length");
            };
            const inspect = async ({ name, state, pointer, member, optional }) => {
                try {
                    const { address, error } = statics.lists[name];
                    if (error) {
                        if (optional && /is missing|no symbol|not found|unknown|undefined/i.test(error)) return;
                        throw new Error(error);
                    }
                    const head = pointer ? (await this.read(address, 4, context)).readUInt32LE(0) : address;
                    await walk(head, state, member);
                } catch (error) {
                    this.check(context);
                    this.diagnostic(context, `${name}: ${error.message}`);
                }
            };
            await this.prefetch(statics.window, context);
            try {
                const { base, count, error } = statics.ready;
                if (error) throw new Error(error);
                for (let priority = 0; priority < count; priority++) await walk(base + priority * list.size, "ready");
            } catch (error) {
                this.check(context);
                this.diagnostic(context, `pxReadyTasksLists: ${error.message}`);
            }
            for (const kernelList of KERNEL_LISTS) await inspect(kernelList);
            if (currentTcb && !tasks.has(currentTcb)) {
                try {
                    await readTask(currentTcb, scheduler === 0 ? "ready" : "running");
                } catch (error) {
                    this.check(context);
                    this.diagnostic(context, `Current task: ${error.message}`);
                }
            }
            if (includeStackUsage && !tcb.fields.pxEndOfStack && result.tasks.length) {
                result.kernel.stackBoundsAvailable = false;
            }
            // Phase 2: scan task stacks only after all tasks are enumerated so a slow or
            // timing-out stack scan degrades gracefully without hiding tasks.
            for (const { task, base, total, hasTotal } of pendingStackScans) {
                if (
                    taskFilter &&
                    !String(task.name || "")
                        .toLowerCase()
                        .includes(taskFilter)
                )
                    continue;
                try {
                    const scan = Math.min(total, LIMITS.stack);
                    // FreeRTOS Cortex-M stacks grow down; upstream's fill byte is 0xa5.
                    const fill = await this.read(base, scan, context);
                    let unused = 0;
                    while (unused < fill.length && fill[unused] === 0xa5) unused++;
                    task.stack.fillEstimate = {
                        unusedBytes: unused,
                        scannedBytes: scan,
                        complete: unused < scan || scan === total,
                        ...(hasTotal ? {} : { bounds: "pxTopOfStack" })
                    };
                    if (hasTotal && task.stack.fillEstimate.complete)
                        task.stack.fillEstimate.usedPercent = ((total - unused) * 100) / total;
                    else if (!task.stack.fillEstimate.complete)
                        this.diagnostic(context, `Stack fill scan truncated for ${task.name}`);
                } catch (error) {
                    this.session.variableStore.check(generation);
                    this.diagnostic(context, `Stack fill scan skipped for ${task.name}: ${error.message}`);
                    if (Date.now() > context.deadline) break;
                }
            }
        } catch (error) {
            // A resume or a new stop invalidates the whole response, not merely one task.
            this.session.variableStore.check(generation);
            this.diagnostic(context, error.message);
        }
        this.session.variableStore.check(generation);
        return result;
    }
    // Everything here comes from GDB's symbol and type information, never from target memory.
    async statics(symbol, instance, context) {
        // In multi-image sessions derive every layout from a primary-image variable. A global
        // typedef name can resolve to a different firmware's incompatible definition.
        const ready = instance ? symbol("pxReadyTasksLists") : null;
        const tcb = await this.layout(
            "TCB_t",
            ["pxTopOfStack", "uxPriority", "pxStack", "pcTaskName"],
            context,
            instance ? `*(${instance})` : null
        );
        for (const field of ["uxBasePriority", "pxEndOfStack", "ulRunTimeCounter", "xEventListItem.pvContainer"])
            await this.optionalField(tcb, field, context, field === "ulRunTimeCounter" ? [4, 8] : [4]);
        const list = await this.layout(
            "List_t",
            ["uxNumberOfItems", "xListEnd", "xListEnd.pxNext"],
            context,
            instance ? `(${ready})[0]` : null
        );
        const item = await this.layout(
            "ListItem_t",
            ["pxNext", "pvOwner"],
            context,
            instance ? `*((${ready})[0].xListEnd.pxNext)` : null
        );
        for (const { type, fields } of [
            { type: tcb, fields: ["pxTopOfStack", "uxPriority", "pxStack"] },
            { type: list, fields: ["uxNumberOfItems", "xListEnd.pxNext"] },
            { type: item, fields: ["pxNext", "pvOwner"] }
        ])
            for (const field of fields)
                if (type.fields[field].size !== 4) throw new Error(`Unsupported ${type.name}.${field} width`);
        if (tcb.fields.pcTaskName.size > 256) throw new Error("Unsupported FreeRTOS task name capacity");
        // Kernel lists link TCBs through these embedded items, so one read can fetch a node with its TCB.
        for (const field of ["xStateListItem", "xEventListItem"])
            await this.optionalField(tcb, field, context, [item.size]);
        const lists = {};
        for (const { name } of KERNEL_LISTS) lists[name] = await this.address(name, symbol, context);
        const window = [];
        for (const { name, pointer } of KERNEL_LISTS)
            if (lists[name].address) window.push([lists[name].address, pointer ? 4 : list.size]);
        for (const name of DELAYED_LISTS) {
            const { address } = await this.address(name, symbol, context, false);
            if (address) window.push([address, list.size]);
        }
        const statics = { tcb, list, item, ready: await this.readyLists(symbol, instance !== null, context), lists };
        if (statics.ready.base) window.push([statics.ready.base, statics.ready.count * list.size]);
        statics.window = window;
        return statics;
    }
    async readyLists(symbol, multiImage, context) {
        let ready;
        try {
            ready = symbol("pxReadyTasksLists");
        } catch (error) {
            return { error: error.message };
        }
        try {
            const count = await this.evaluate(
                `sizeof(${ready}) / sizeof(${multiImage ? `(${ready})[0]` : "List_t"})`,
                context
            );
            if (!count || count > 256) throw new Error("Unsupported FreeRTOS ready priority count");
            return { base: await this.evaluate(`(unsigned long)&(${ready})`, context), count };
        } catch (error) {
            this.check(context);
            context.uncacheable = true;
            return { error: error.message };
        }
    }
    // A required symbol's failure is reported each snapshot; an optional one only loses its window hint.
    async address(name, symbol, context, required = true) {
        let expression;
        try {
            expression = symbol(name);
        } catch (error) {
            return { error: error.message };
        }
        try {
            return { address: await this.evaluate(`(unsigned long)&(${expression})`, context) };
        } catch (error) {
            this.check(context);
            if (required) context.uncacheable = true;
            return { error: error.message };
        }
    }
    // Reads the kernel list heads in as few blocks as their placement allows. A block that cannot be
    // read is dropped, so its lists fall back to their own reads and report their own failures.
    async prefetch(ranges, context) {
        const blocks = [];
        for (const [address, length] of [...ranges].sort((left, right) => left[0] - right[0])) {
            const start = address - (address % 4),
                end = address + length;
            const block = blocks[blocks.length - 1];
            if (block && start - block.end <= WINDOW.gap && end - block.start <= WINDOW.span)
                block.end = Math.max(block.end, end);
            else blocks.push({ start, end });
        }
        for (const { start, end } of blocks) {
            try {
                const bytes = await this.read(start, Math.ceil((end - start) / 4) * 4, context);
                context.window.push({ address: start, bytes });
            } catch {
                this.check(context);
            }
        }
    }
    // The node is the same memory whether read alone or inside the TCB that holds it, so fetching
    // the presumed TCB never changes what is decoded; pvOwner only decides whether it is reused.
    async listNode(address, member, { tcb, item }, tcbs, context) {
        const field = tcb.fields[member];
        const owner = field ? address - field.offset : 0;
        if (owner > 0 && owner % 4 === 0) {
            let bytes = tcbs.get(owner);
            if (!bytes)
                try {
                    bytes = await this.read(owner, tcb.size, context);
                } catch {
                    this.check(context);
                }
            if (bytes) {
                const node = bytes.subarray(field.offset, field.offset + item.size);
                if (this.field(node, item, "pvOwner") === owner) tcbs.set(owner, bytes);
                return node;
            }
        }
        return this.read(address, item.size, context);
    }
    check(context) {
        this.session.variableStore.check(context.generation);
        if (Date.now() > context.deadline) throw new Error("FreeRTOS snapshot time budget exceeded");
    }
    diagnostic(context, message) {
        context.result.partial = true;
        if (context.result.diagnostics.length < 64) context.result.diagnostics.push(message);
    }
    async evaluate(expression, context) {
        this.check(context);
        const result = await this.session.mi.command(`-data-evaluate-expression ${quote(expression)}`);
        this.check(context);
        return numeric(result.value);
    }
    async layout(name, fields, context, instance = null) {
        const size = await this.evaluate(`sizeof(${instance ? `(${instance})` : name})`, context);
        if (!size || size > 4096) throw new Error(`Unsupported ${name} size`);
        const layout = { name, instance, size, fields: {} };
        for (const field of fields) await this.addField(layout, field, context);
        return layout;
    }
    async addField(layout, field, context) {
        const member = layout.instance ? `(${layout.instance}).${field}` : `((${layout.name}*)0)->${field}`;
        const offset = await this.evaluate(
            `(unsigned long)&(${member})${layout.instance ? ` - (unsigned long)&(${layout.instance})` : ""}`,
            context
        );
        const size = await this.evaluate(`sizeof(${member})`, context);
        if (!size || offset + size > layout.size) throw new Error(`Invalid ${layout.name}.${field} layout`);
        layout.fields[field] = { offset, size };
    }
    async optionalField(layout, field, context, sizes) {
        try {
            await this.addField(layout, field, context);
            const size = layout.fields[field].size;
            if (!sizes.includes(size)) throw new Error(`Unsupported optional field width: ${size}`);
        } catch (error) {
            delete layout.fields[field];
            this.check(context);
            // These members depend on FreeRTOSConfig.h. Absence is supported;
            // invalid sizes/layouts and transport errors still need diagnostics.
            if (
                !/\b(?:no (?:member|field)(?: or method)? named|has no (?:member|field) named)\b/i.test(error.message)
            ) {
                context.uncacheable = true;
                this.diagnostic(context, `${layout.name}.${field}: ${error.message}`);
            }
        }
    }
    field(bytes, layout, name) {
        const field = layout.fields[name];
        if (name === "ulRunTimeCounter" && field.size === 8) return bytes.readBigUInt64LE(field.offset).toString();
        if (![1, 2, 4].includes(field.size)) throw new Error(`Unsupported ${layout.name}.${name} width`);
        return bytes.readUIntLE(field.offset, field.size);
    }
    async read(address, length, context) {
        this.check(context);
        if (!Number.isSafeInteger(address) || address <= 0 || address % 4 || address + length > 0x100000000)
            throw new Error("Invalid FreeRTOS memory address");
        if (!Number.isSafeInteger(length) || length <= 0 || length > LIMITS.stack)
            throw new Error("FreeRTOS memory budget exceeded");
        // The window was read during this same stop, and the generation check above still binds it.
        const block = context.window?.find(
            (entry) => address >= entry.address && address + length <= entry.address + entry.bytes.length
        );
        if (block) return block.bytes.subarray(address - block.address, address - block.address + length);
        if (context.bytes + length > LIMITS.bytes) throw new Error("FreeRTOS memory budget exceeded");
        context.bytes += length;
        const result = await this.session.mi.command(`-data-read-memory-bytes ${addressText(address)} ${length}`);
        this.check(context);
        const blocks = result.memory;
        if (!Array.isArray(blocks) || !blocks.length) throw new Error("Incomplete FreeRTOS memory read");
        const out = Buffer.alloc(length);
        let cursor = address;
        for (const entry of blocks) {
            const begin = numeric(entry?.begin);
            const contents = String(entry?.contents || "");
            if (begin !== cursor || !contents.length || contents.length % 2 !== 0 || !/^[\da-f]+$/i.test(contents))
                throw new Error("Incomplete FreeRTOS memory read");
            const chunk = Buffer.from(contents, "hex");
            if (cursor - address + chunk.length > length) throw new Error("Incomplete FreeRTOS memory read");
            chunk.copy(out, cursor - address);
            cursor += chunk.length;
        }
        if (cursor !== address + length) throw new Error("Incomplete FreeRTOS memory read");
        return out;
    }
}

module.exports = { FreeRtosSnapshot, LIMITS, TCP_TIME_BUDGET_MS, snapshotTimeBudgetMs, numeric };
