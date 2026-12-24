package com.emberprobe.clion.debug

import com.google.gson.Gson
import com.google.gson.JsonObject
import com.google.gson.reflect.TypeToken
import com.intellij.execution.ui.ConsoleViewContentType
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.diagnostic.Logger
import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.xdebugger.XDebugProcess
import com.intellij.xdebugger.XDebugSession
import com.intellij.xdebugger.XDebuggerUtil
import com.intellij.xdebugger.XSourcePosition
import com.intellij.xdebugger.breakpoints.XBreakpoint
import com.intellij.xdebugger.breakpoints.XBreakpointHandler
import com.intellij.xdebugger.breakpoints.XLineBreakpoint
import com.intellij.xdebugger.breakpoints.XLineBreakpointType
import com.intellij.xdebugger.evaluation.XDebuggerEditorsProvider
import com.intellij.xdebugger.evaluation.XDebuggerEvaluator
import com.intellij.xdebugger.frame.XCompositeNode
import com.intellij.xdebugger.frame.XExecutionStack
import com.intellij.xdebugger.frame.XNamedValue
import com.intellij.xdebugger.frame.XStackFrame
import com.intellij.xdebugger.frame.XSuspendContext
import com.intellij.xdebugger.frame.XValueChildrenList
import com.intellij.xdebugger.frame.XValueNode
import com.intellij.xdebugger.frame.XValuePlace
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class EmberProbeDebugProcess(
    session: XDebugSession,
    val dapClient: DapClient,
    private val configuration: JsonObject,
    private val onStopRequested: (String) -> Unit
) : XDebugProcess(session) {

    private val log = Logger.getInstance(EmberProbeDebugProcess::class.java)
    private val gson = Gson()
    private val lastThreadId = AtomicInteger(1)
    private val terminated = AtomicBoolean(false)
    private val breakpointsByFile = ConcurrentHashMap<String, MutableSet<Int>>()
    private val initialized = AtomicBoolean(false)
    private val connectionDisposable = com.intellij.openapi.util.Disposer.newDisposable("EmberProbeDebugProcess")

    private val editorsProvider = object : XDebuggerEditorsProvider() {
        override fun getFileType() = com.intellij.openapi.fileTypes.PlainTextFileType.INSTANCE
        override fun createDocument(
            project: com.intellij.openapi.project.Project,
            expression: com.intellij.xdebugger.XExpression,
            sourcePosition: XSourcePosition?,
            mode: com.intellij.xdebugger.evaluation.EvaluationMode
        ) = com.intellij.openapi.editor.EditorFactory.getInstance().createDocument(expression.expression)
    }

    init {
        session.setPauseActionSupported(true)
        dapClient.onEvent { event, body -> handleDapEvent(event, body) }
        installBreakpointSync()
        startHandshake()
    }

    private fun installBreakpointSync() {
        val project = session.project
        val connection = project.messageBus.connect(connectionDisposable)
        val breakpointManager = com.intellij.xdebugger.XDebuggerManager.getInstance(project).breakpointManager
        for (bp in breakpointManager.allBreakpoints) {
            if (bp is XLineBreakpoint<*>) {
                addTrackedBreakpoint(bp, syncNow = false)
            }
        }
        connection.subscribe(
            com.intellij.xdebugger.breakpoints.XBreakpointListener.TOPIC,
            object : com.intellij.xdebugger.breakpoints.XBreakpointListener<XBreakpoint<*>> {
                override fun breakpointAdded(breakpoint: XBreakpoint<*>) {
                    if (breakpoint is XLineBreakpoint<*>) addTrackedBreakpoint(breakpoint, syncNow = true)
                }

                override fun breakpointRemoved(breakpoint: XBreakpoint<*>) {
                    if (breakpoint is XLineBreakpoint<*>) {
                        val file = normalizeBreakpointFile(breakpoint.fileUrl)
                        val line = breakpoint.line + 1
                        breakpointsByFile[file]?.remove(line)
                        syncBreakpoints(file)
                    }
                }

                override fun breakpointChanged(breakpoint: XBreakpoint<*>) {
                    if (breakpoint is XLineBreakpoint<*>) {
                        val file = normalizeBreakpointFile(breakpoint.fileUrl)
                        val line = breakpoint.line + 1
                        val set = breakpointsByFile.computeIfAbsent(file) { ConcurrentHashMap.newKeySet() }
                        if (breakpoint.isEnabled) set.add(line) else set.remove(line)
                        syncBreakpoints(file)
                    }
                }
            }
        )
    }

    private fun addTrackedBreakpoint(breakpoint: XLineBreakpoint<*>, syncNow: Boolean) {
        if (!breakpoint.isEnabled) return
        val file = normalizeBreakpointFile(breakpoint.fileUrl)
        val line = breakpoint.line + 1
        breakpointsByFile.computeIfAbsent(file) { ConcurrentHashMap.newKeySet() }.add(line)
        if (syncNow) syncBreakpoints(file)
    }

    private fun normalizeBreakpointFile(fileUrl: String): String {
        val raw = fileUrl.removePrefix("file://")
        return if (raw.length >= 3 && raw[0] == '/' && raw[2] == ':') raw.substring(1) else raw
    }

    private fun startHandshake() {
        dapClient.initialize().whenComplete { _, err ->
            if (err != null) {
                log.warn("DAP initialize failed", err)
                session.reportError("EmberProbe DAP initialize failed: ${err.message}")
                return@whenComplete
            }
            val configMap = jsonToMap(configuration)
            val requestType = configuration.get("request")?.asString ?: "launch"
            val launchOrAttach = if (requestType == "attach") {
                dapClient.attach(configMap)
            } else {
                dapClient.launch(configMap)
            }
            launchOrAttach.whenComplete { _, launchErr ->
                if (launchErr != null) {
                    log.warn("DAP $requestType failed", launchErr)
                    session.reportError("EmberProbe $requestType failed: ${launchErr.message}")
                }
            }
        }
    }

    override fun getEditorsProvider(): XDebuggerEditorsProvider = editorsProvider

    override fun getBreakpointHandlers(): Array<XBreakpointHandler<*>> = emptyArray()

    private fun syncBreakpoints(file: String) {
        if (!initialized.get()) return
        val lines = breakpointsByFile[file]?.sorted() ?: emptyList()
        dapClient.setBreakpoints(file, lines)
    }

    override fun startStepOver(context: XSuspendContext?) {
        dapClient.next(currentThreadId(context))
    }

    override fun startStepInto(context: XSuspendContext?) {
        dapClient.stepIn(currentThreadId(context))
    }

    override fun startStepOut(context: XSuspendContext?) {
        dapClient.stepOut(currentThreadId(context))
    }

    override fun resume(context: XSuspendContext?) {
        dapClient.continueExec(currentThreadId(context))
    }

    override fun startPausing() {
        dapClient.pause(lastThreadId.get())
    }

    override fun stop() {
        if (!terminated.compareAndSet(false, true)) return
        com.intellij.openapi.util.Disposer.dispose(connectionDisposable)
        dapClient.disconnect(true).whenComplete { _, _ ->
            dapClient.close()
            onStopRequested(dapClient.sessionId)
        }
    }

    fun markTerminated() {
        if (!terminated.compareAndSet(false, true)) return
        com.intellij.openapi.util.Disposer.dispose(connectionDisposable)
        dapClient.close("Debug adapter exited")
        ApplicationManager.getApplication().invokeLater {
            session.stop()
        }
    }

    private fun currentThreadId(context: XSuspendContext?): Int {
        return (context as? EmberProbeSuspendContext)?.activeThreadId ?: lastThreadId.get()
    }

    private fun handleDapEvent(event: String, body: JsonObject?) {
        when (event) {
            "initialized" -> {
                initialized.set(true)
                for (file in breakpointsByFile.keys) {
                    syncBreakpoints(file)
                }
                dapClient.configurationDone()
            }
            "stopped" -> {
                val threadId = body?.get("threadId")?.asInt ?: lastThreadId.get()
                lastThreadId.set(threadId)
                dapClient.threads().whenComplete { threads, err ->
                    val resolvedThreads = if (err == null && threads.isNotEmpty()) {
                        threads
                    } else {
                        listOf(DapProtocol.ThreadInfo(threadId, "Thread #$threadId"))
                    }
                    ApplicationManager.getApplication().invokeLater {
                        session.positionReached(EmberProbeSuspendContext(dapClient, threadId, resolvedThreads))
                    }
                }
            }
            "continued" -> {
                ApplicationManager.getApplication().invokeLater {
                    session.sessionResumed()
                }
            }
            "output" -> {
                val text = body?.get("output")?.asString ?: return
                val category = body.get("category")?.asString ?: "console"
                val contentType = when (category) {
                    "stderr" -> ConsoleViewContentType.ERROR_OUTPUT
                    "stdout" -> ConsoleViewContentType.NORMAL_OUTPUT
                    else -> ConsoleViewContentType.SYSTEM_OUTPUT
                }
                ApplicationManager.getApplication().invokeLater {
                    session.consoleView.print(text, contentType)
                }
            }
            "terminated", "exited" -> {
                markTerminated()
            }
        }
    }

    private fun jsonToMap(obj: JsonObject): Map<String, Any?> {
        val type = object : TypeToken<Map<String, Any?>>() {}.type
        return gson.fromJson(obj, type) ?: emptyMap()
    }
}

private class EmberProbeSuspendContext(
    private val dapClient: DapClient,
    val activeThreadId: Int,
    threads: List<DapProtocol.ThreadInfo>
) : XSuspendContext() {

    private val stacks: Array<XExecutionStack> = threads.map { EmberProbeExecutionStack(dapClient, it) }.toTypedArray()
    private val active: XExecutionStack = stacks.firstOrNull { (it as EmberProbeExecutionStack).thread.id == activeThreadId }
        ?: stacks.firstOrNull()
        ?: EmberProbeExecutionStack(dapClient, DapProtocol.ThreadInfo(activeThreadId, "Thread #$activeThreadId"))

    override fun getActiveExecutionStack(): XExecutionStack = active
    override fun getExecutionStacks(): Array<XExecutionStack> = stacks
}

private class EmberProbeExecutionStack(
    private val dapClient: DapClient,
    val thread: DapProtocol.ThreadInfo
) : XExecutionStack(thread.name) {

    override fun getTopFrame(): XStackFrame? = null

    override fun computeStackFrames(firstFrameIndex: Int, container: XStackFrameContainer) {
        if (firstFrameIndex > 0) {
            container.addStackFrames(emptyList(), true)
            return
        }
        dapClient.stackTrace(thread.id).whenComplete { frames, err ->
            if (err != null) {
                container.errorOccurred(err.message ?: "Unable to read stack trace")
            } else {
                container.addStackFrames(frames.map { EmberProbeStackFrame(dapClient, it) }, true)
            }
        }
    }
}

private class EmberProbeStackFrame(
    private val dapClient: DapClient,
    private val frame: DapProtocol.StackFrameInfo
) : XStackFrame() {

    override fun getSourcePosition(): XSourcePosition? {
        val path = frame.source?.path ?: return null
        val vf = LocalFileSystem.getInstance().findFileByIoFile(File(path)) ?: return null
        return XDebuggerUtil.getInstance().createPosition(vf, (frame.line - 1).coerceAtLeast(0))
    }

    override fun getEvaluator(): XDebuggerEvaluator = object : XDebuggerEvaluator() {
        override fun evaluate(expression: String, callback: XEvaluationCallback, expressionPosition: XSourcePosition?) {
            dapClient.evaluate(expression, frame.id, "watch").whenComplete { res, err ->
                if (err != null || res == null) {
                    callback.errorOccurred(err?.message ?: "Evaluation failed")
                } else {
                    callback.evaluated(
                        EmberProbeValue(
                            dapClient,
                            DapProtocol.VariableInfo(expression, res.result, res.type, res.variablesReference)
                        )
                    )
                }
            }
        }
    }

    override fun computeChildren(node: XCompositeNode) {
        dapClient.scopes(frame.id).whenComplete { scopes, err ->
            if (err != null) {
                node.setErrorMessage(err.message ?: "Unable to load scopes")
                return@whenComplete
            }
            val list = XValueChildrenList()
            for (scope in scopes) {
                list.add(
                    scope.name,
                    EmberProbeValue(dapClient, DapProtocol.VariableInfo(scope.name, "", null, scope.variablesReference))
                )
            }
            node.addChildren(list, true)
        }
    }
}

private class EmberProbeValue(
    private val dapClient: DapClient,
    private val variable: DapProtocol.VariableInfo
) : XNamedValue(variable.name) {

    override fun computePresentation(node: XValueNode, place: XValuePlace) {
        node.setPresentation(null, variable.type, variable.value, variable.variablesReference > 0)
    }

    override fun computeChildren(node: XCompositeNode) {
        if (variable.variablesReference <= 0) {
            node.addChildren(XValueChildrenList.EMPTY, true)
            return
        }
        dapClient.variables(variable.variablesReference).whenComplete { vars, err ->
            if (err != null) {
                node.setErrorMessage(err.message ?: "Unable to load variables")
                return@whenComplete
            }
            val list = XValueChildrenList()
            for (child in vars) {
                list.add(child.name, EmberProbeValue(dapClient, child))
            }
            node.addChildren(list, true)
        }
    }
}
