package com.emberprobe.clion.debug

import com.google.gson.Gson
import com.google.gson.JsonElement
import com.google.gson.JsonObject
import com.google.gson.reflect.TypeToken
import com.intellij.execution.ui.ConsoleViewContentType
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.ui.ColoredTextContainer
import com.intellij.ui.SimpleTextAttributes
import com.intellij.xdebugger.XDebugProcess
import com.intellij.xdebugger.XDebugSession
import com.intellij.xdebugger.XDebugSessionListener
import com.intellij.xdebugger.XDebuggerUtil
import com.intellij.xdebugger.XSourcePosition
import com.intellij.xdebugger.breakpoints.SuspendPolicy
import com.intellij.xdebugger.breakpoints.XBreakpoint
import com.intellij.xdebugger.breakpoints.XBreakpointHandler
import com.intellij.xdebugger.breakpoints.XLineBreakpoint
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
import java.util.concurrent.CompletableFuture
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class EmberProbeDebugProcess(
    session: XDebugSession,
    val dapClient: DapClient,
    private val configuration: JsonObject,
    private val onStopRequested: (String) -> Unit
) : XDebugProcess(session) {

    private val gson = Gson()
    private val lastThreadId = AtomicInteger(1)
    private val terminated = AtomicBoolean(false)
    private val breakpoints = LineBreakpoints { path, points ->
        dapClient.setBreakpoints(path, points).whenComplete { result, error ->
            val rejected = result?.takeIf { it.isJsonObject }?.asJsonObject?.getAsJsonArray("breakpoints")
                ?.firstOrNull { it.asJsonObject.get("verified")?.asBoolean == false }?.asJsonObject
            if (error != null || rejected != null) {
                val detail = error?.message ?: rejected?.get("message")?.asString ?: "Breakpoint not verified"
                ApplicationManager.getApplication().invokeLater {
                    if (!terminated.get()) session.reportError("${File(path).name} — $detail")
                }
            }
        }
    }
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

    override fun sessionInitialized() {
        if (terminated.get()) return
        session.setPauseActionSupported(true)
        dapClient.onEvent { event, body -> handleDapEvent(event, body) }
        installBreakpointSync()
        startHandshake()
    }

    private fun installBreakpointSync() {
        val project = session.project
        val connection = project.messageBus.connect(connectionDisposable)
        val manager = com.intellij.xdebugger.XDebuggerManager.getInstance(project).breakpointManager
        breakpoints.mute(session.areBreakpointsMuted())
        session.addSessionListener(object : XDebugSessionListener {
            override fun breakpointsMuted(muted: Boolean) = breakpoints.mute(muted)
        }, connectionDisposable)
        for (bp in manager.allBreakpoints) updateBreakpoint(bp)
        connection.subscribe(
            com.intellij.xdebugger.breakpoints.XBreakpointListener.TOPIC,
            object : com.intellij.xdebugger.breakpoints.XBreakpointListener<XBreakpoint<*>> {
                override fun breakpointAdded(breakpoint: XBreakpoint<*>) = updateBreakpoint(breakpoint)
                override fun breakpointChanged(breakpoint: XBreakpoint<*>) = updateBreakpoint(breakpoint)
                override fun breakpointRemoved(breakpoint: XBreakpoint<*>) = breakpoints.update(breakpoint, null)
            }
        )
    }

    private fun updateBreakpoint(bp: XBreakpoint<*>) {
        if (bp !is XLineBreakpoint<*>) return
        // The adapter has no logpoint support. Never turn a non-suspending point into a halt.
        val path = localSourcePath(bp.fileUrl)
        val point = if (path != null && bp.isEnabled && bp.suspendPolicy != SuspendPolicy.NONE && bp.line >= 0) {
            LineBreakpoint(path, bp.line + 1, bp.conditionExpression?.expression)
        } else null
        breakpoints.update(bp, point)
    }

    private fun startHandshake() {
        val request = configuration.get("request")?.asString ?: "launch"
        val startup = dapClient.initialize().thenCompose {
            val args = jsonToMap(configuration)
            if (request == "attach") dapClient.attach(args) else dapClient.launch(args)
        }
        observe(request, startup, fatal = true)
    }

    private fun observe(command: String, result: CompletableFuture<*>, fatal: Boolean = false) {
        result.whenComplete { _, failure ->
            if (failure == null || terminated.get()) return@whenComplete
            val detail = failure.cause?.message ?: failure.message ?: "No response from the debugger"
            ApplicationManager.getApplication().invokeLater {
                if (!session.project.isDisposed) {
                    session.reportError("EmberProbe $command failed: $detail")
                    if (fatal && !terminated.get()) session.stop()
                }
            }
        }
    }

    override fun getEditorsProvider(): XDebuggerEditorsProvider = editorsProvider

    override fun getBreakpointHandlers(): Array<XBreakpointHandler<*>> = emptyArray()

    private fun control(name: String, context: XSuspendContext?, send: (Int) -> CompletableFuture<JsonElement?>) {
        val stop = context as? EmberProbeSuspendContext ?: return
        observe(name, dapClient.control(stop.snapshot, { send(stop.activeThreadId) }) { snapshot ->
            showStop(stop.activeThreadId, snapshot)
        })
    }

    override fun startStepOver(context: XSuspendContext?) = control("step over", context, dapClient::next)
    override fun startStepInto(context: XSuspendContext?) = control("step into", context, dapClient::stepIn)
    override fun startStepOut(context: XSuspendContext?) = control("step out", context, dapClient::stepOut)
    override fun resume(context: XSuspendContext?) = control("resume", context, dapClient::continueExec)

    override fun startPausing() {
        observe("pause", dapClient.pause(lastThreadId.get()))
    }

    override fun stop() {
        if (!terminated.compareAndSet(false, true)) return
        com.intellij.openapi.util.Disposer.dispose(connectionDisposable)
        // debug.stopSession already sends disconnect and owns the process timeout.
        dapClient.close()
        onStopRequested(dapClient.sessionId)
    }

    fun markTerminated() {
        if (!terminated.compareAndSet(false, true)) return
        com.intellij.openapi.util.Disposer.dispose(connectionDisposable)
        dapClient.close("Debug adapter exited")
        ApplicationManager.getApplication().invokeLater {
            session.stop()
        }
    }

    private fun showStop(threadId: Int, snapshot: Int) {
        if (terminated.get() || !dapClient.isCurrent(snapshot)) return
        dapClient.threads().whenComplete { threads, err ->
            val resolvedThreads = if (err == null && threads.isNotEmpty()) {
                threads
            } else {
                listOf(DapProtocol.ThreadInfo(threadId, "Thread #$threadId"))
            }
            ApplicationManager.getApplication().invokeLater {
                if (!terminated.get() && dapClient.isCurrent(snapshot)) {
                    session.positionReached(EmberProbeSuspendContext(dapClient, threadId, resolvedThreads, snapshot))
                }
            }
        }
    }

    private fun handleDapEvent(event: String, body: JsonObject?) {
        when (event) {
            "initialized" -> {
                breakpoints.initialize()
                observe("configuration", dapClient.configurationDone(), fatal = true)
            }
            "stopped" -> {
                val threadId = body?.get("threadId")?.asInt ?: lastThreadId.get()
                lastThreadId.set(threadId)
                showStop(threadId, dapClient.snapshot())
            }
            "continued" -> {
                ApplicationManager.getApplication().invokeLater {
                    if (!terminated.get()) session.sessionResumed()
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
    threads: List<DapProtocol.ThreadInfo>,
    val snapshot: Int
) : XSuspendContext() {

    private val stacks: Array<XExecutionStack> = threads.map { EmberProbeExecutionStack(dapClient, it, snapshot) }.toTypedArray()
    private val active: XExecutionStack = stacks.firstOrNull { (it as EmberProbeExecutionStack).thread.id == activeThreadId }
        ?: stacks.firstOrNull()
        ?: EmberProbeExecutionStack(dapClient, DapProtocol.ThreadInfo(activeThreadId, "Thread #$activeThreadId"), snapshot)

    override fun getActiveExecutionStack(): XExecutionStack = active
    override fun getExecutionStacks(): Array<XExecutionStack> = stacks
}

private class EmberProbeExecutionStack(
    private val dapClient: DapClient,
    val thread: DapProtocol.ThreadInfo,
    private val snapshot: Int
) : XExecutionStack(thread.name) {

    override fun getTopFrame(): XStackFrame? = null

    override fun computeStackFrames(firstFrameIndex: Int, container: XStackFrameContainer) {
        if (container.isObsolete || !dapClient.isCurrent(snapshot)) return
        // Read in bounded chunks so stepping away stops traversal of a deep stack.
        val levels = minOf(50, 1000 - firstFrameIndex)
        if (levels <= 0) {
            container.addStackFrames(emptyList(), true)
            return
        }
        dapClient.stackTrace(thread.id, firstFrameIndex, levels).whenComplete { frames, err ->
            if (container.isObsolete || !dapClient.isCurrent(snapshot)) return@whenComplete
            if (err != null) {
                container.errorOccurred(err.message ?: "Unable to read stack trace")
            } else {
                val next = firstFrameIndex + frames.size
                val last = frames.size < levels || next >= 1000
                container.addStackFrames(frames.map { EmberProbeStackFrame(dapClient, it, snapshot) }, last)
                if (!last) computeStackFrames(next, container)
            }
        }
    }
}

private class EmberProbeStackFrame(
    private val dapClient: DapClient,
    private val frame: DapProtocol.StackFrameInfo,
    private val snapshot: Int
) : XStackFrame() {

    override fun customizePresentation(component: ColoredTextContainer) {
        component.append(frame.name, SimpleTextAttributes.REGULAR_ATTRIBUTES)
        val source = frame.source?.name ?: return
        val line = if (frame.line > 0) ":${frame.line}" else ""
        component.append("  $source$line", SimpleTextAttributes.GRAYED_ATTRIBUTES)
    }

    override fun getSourcePosition(): XSourcePosition? {
        val path = frame.source?.path ?: return null
        val vf = LocalFileSystem.getInstance().findFileByIoFile(File(path)) ?: return null
        return XDebuggerUtil.getInstance().createPosition(vf, (frame.line - 1).coerceAtLeast(0))
    }

    override fun getEvaluator(): XDebuggerEvaluator = object : XDebuggerEvaluator() {
        override fun evaluate(expression: String, callback: XEvaluationCallback, expressionPosition: XSourcePosition?) {
            if (!dapClient.isCurrent(snapshot)) return callback.errorOccurred("Frame is no longer active")
            dapClient.evaluate(expression, frame.id, "watch").whenComplete { res, err ->
                if (!dapClient.isCurrent(snapshot)) return@whenComplete
                if (err != null || res == null) {
                    callback.errorOccurred(err?.message ?: "Evaluation failed")
                } else {
                    callback.evaluated(
                        EmberProbeValue(
                            dapClient,
                            DapProtocol.VariableInfo(expression, res.result, res.type, res.variablesReference), snapshot
                        )
                    )
                }
            }
        }
    }

    override fun computeChildren(node: XCompositeNode) {
        if (node.isObsolete || !dapClient.isCurrent(snapshot)) return
        dapClient.scopes(frame.id).whenComplete { scopes, err ->
            if (node.isObsolete || !dapClient.isCurrent(snapshot)) return@whenComplete
            if (err != null) {
                node.setErrorMessage(err.message ?: "Unable to load scopes")
                return@whenComplete
            }
            val list = XValueChildrenList()
            for (scope in scopes) {
                list.add(
                    scope.name,
                    EmberProbeValue(dapClient, DapProtocol.VariableInfo(scope.name, "", null, scope.variablesReference), snapshot)
                )
            }
            node.addChildren(list, true)
        }
    }
}

private class EmberProbeValue(
    private val dapClient: DapClient,
    private val variable: DapProtocol.VariableInfo,
    private val snapshot: Int
) : XNamedValue(variable.name) {

    override fun computePresentation(node: XValueNode, place: XValuePlace) {
        node.setPresentation(null, variable.type, variable.value, variable.variablesReference > 0)
    }

    override fun computeChildren(node: XCompositeNode) {
        if (node.isObsolete || !dapClient.isCurrent(snapshot)) return
        if (variable.variablesReference <= 0) {
            node.addChildren(XValueChildrenList.EMPTY, true)
            return
        }
        dapClient.variables(variable.variablesReference).whenComplete { vars, err ->
            if (node.isObsolete || !dapClient.isCurrent(snapshot)) return@whenComplete
            if (err != null) {
                node.setErrorMessage(err.message ?: "Unable to load variables")
                return@whenComplete
            }
            val list = XValueChildrenList()
            for (child in vars) {
                list.add(child.name, EmberProbeValue(dapClient, child, snapshot))
            }
            node.addChildren(list, true)
        }
    }
}
