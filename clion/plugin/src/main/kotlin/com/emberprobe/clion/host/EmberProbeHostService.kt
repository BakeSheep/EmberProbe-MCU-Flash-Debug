package com.emberprobe.clion.host

import com.emberprobe.clion.settings.EmberProbeSettings
import com.emberprobe.clion.bridge.IdeUiBridge
import com.emberprobe.clion.bridge.CmakeBuildBridge
import com.emberprobe.clion.debug.EmberProbeDebugManager
import com.emberprobe.clion.ui.ThemeBridge
import com.intellij.ide.trustedProjects.TrustedProjects
import com.intellij.ide.trustedProjects.TrustedProjectsListener
import com.intellij.openapi.application.ApplicationManager
import com.intellij.notification.NotificationGroupManager
import com.intellij.notification.NotificationType
import com.google.gson.JsonElement
import com.google.gson.JsonObject
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.PathManager
import com.intellij.openapi.components.Service
import com.intellij.openapi.diagnostic.Logger
import com.intellij.openapi.project.Project
import com.intellij.util.concurrency.AppExecutorUtil
import java.io.BufferedWriter
import java.io.File
import java.io.OutputStreamWriter
import java.nio.charset.StandardCharsets
import java.util.Locale
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

typealias RpcRequestHandler = (JsonObject?) -> CompletableFuture<Any?>
typealias RpcNotificationHandler = (JsonObject?) -> Unit

@Service(Service.Level.PROJECT)
class EmberProbeHostService(private val project: Project) : Disposable {

    private val log = Logger.getInstance(EmberProbeHostService::class.java)
    private val nextRequestId = AtomicLong(1)
    private val pending = ConcurrentHashMap<Long, CompletableFuture<JsonElement?>>()
    private val requestHandlers = ConcurrentHashMap<String, RpcRequestHandler>()
    private val notificationHandlers = ConcurrentHashMap<String, CopyOnWriteArrayList<RpcNotificationHandler>>()
    private val readyListeners = CopyOnWriteArrayList<(SidecarProtocol.ReadyInfo) -> Unit>()
    private val stoppedListeners = CopyOnWriteArrayList<() -> Unit>()
    private val lifecycleExecutor = AppExecutorUtil.createBoundedApplicationPoolExecutor("EmberProbe startup", 1)
    private val uiBridge = IdeUiBridge(project, this)
    private var installed = false
    @Volatile private var startup = CompletableFuture<SidecarProtocol.ReadyInfo>()
    private val lifecycleLock = Any()
    private val writeLock = Any()
    private val disposed = AtomicBoolean(false)

    @Volatile
    private var process: Process? = null

    @Volatile
    private var writer: BufferedWriter? = null

    @Volatile
    var readyInfo: SidecarProtocol.ReadyInfo? = null
        private set

    @Volatile
    var lastError: String? = null
        private set

    init {
        ApplicationManager.getApplication().messageBus.connect(this).subscribe(
            TrustedProjectsListener.TOPIC,
            object : TrustedProjectsListener {
                override fun onProjectUntrusted(project: Project) {
                    if (project !== this@EmberProbeHostService.project) return
                    synchronized(lifecycleLock) {
                        lastError = "Project trust was revoked. EmberProbe has stopped."
                        stopInternal()
                    }
                }
            }
        )
    }

    fun onReady(listener: (SidecarProtocol.ReadyInfo) -> Unit): Disposable {
        readyListeners.add(listener)
        val current = readyInfo
        if (current != null) listener(current)
        return Disposable { readyListeners.remove(listener) }
    }

    fun onStopped(listener: () -> Unit): Disposable {
        stoppedListeners.add(listener)
        return Disposable { stoppedListeners.remove(listener) }
    }

    private fun notifyStopped() {
        for (listener in stoppedListeners) {
            try {
                listener()
            } catch (ex: Exception) {
                log.warn("Stop listener failed", ex)
            }
        }
    }

    fun registerRequestHandler(method: String, handler: RpcRequestHandler) {
        requestHandlers[method] = handler
    }

    fun onNotification(method: String, handler: RpcNotificationHandler): Disposable {
        val list = notificationHandlers.computeIfAbsent(method) { CopyOnWriteArrayList() }
        list.add(handler)
        return Disposable { list.remove(handler) }
    }

    fun isRunning(): Boolean = !disposed.get() && process?.isAlive == true && readyInfo != null

    // Node version checks, process launch and shutdown can all block. Serialize them
    // off the EDT, including commands issued while a restart is being scheduled.
    fun ensureStarted(restart: Boolean = false): CompletableFuture<SidecarProtocol.ReadyInfo> {
        return CompletableFuture.supplyAsync({
            synchronized(lifecycleLock) {
                check(!disposed.get() && !project.isDisposed) { "Project closed" }
                if (restart) {
                    lastError = null
                    stopInternal()
                }
                if (!TrustedProjects.isProjectTrusted(project) || project.basePath == null) {
                    stopInternal()
                    error("Trust this project in CLion, then restart EmberProbe.")
                }
                if (!installed) {
                    uiBridge.install()
                    CmakeBuildBridge(project, this).install()
                    EmberProbeDebugManager.getInstance(project).install()
                    ThemeBridge.install(project, this, this)
                    installed = true
                }
                if (process?.isAlive != true || (startup.isDone && readyInfo == null)) {
                    if (process != null) stopInternal()
                    startup = CompletableFuture()
                    startInternal()
                    lastError?.let { startup.completeExceptionally(IllegalStateException(it)) }
                }
                startup.copy().orTimeout(30, TimeUnit.SECONDS)
            }
        }, lifecycleExecutor).thenCompose { it }
    }

    fun restart() {
        ensureStarted(restart = true).whenComplete { _, failure ->
            if (failure != null && !project.isDisposed && !disposed.get() && readyInfo == null) {
                lastError = failure.cause?.message ?: failure.message ?: "Failed to restart EmberProbe"
                notifyStopped()
                notifyFailure(failure)
            }
        }
    }

    private fun notifyFailure(failure: Throwable) {
        if (project.isDisposed) return
        NotificationGroupManager.getInstance().getNotificationGroup("EmberProbe")
            .createNotification("EmberProbe", failure.cause?.message ?: failure.message ?: "Command failed", NotificationType.ERROR)
            .notify(project)
    }

    fun sendRequest(method: String, params: Any? = null, timeoutSeconds: Long = 30): CompletableFuture<JsonElement?> {
        val id = nextRequestId.getAndIncrement()
        val future = CompletableFuture<JsonElement?>()
        pending[id] = future
        val line = SidecarProtocol.encodeRequest(id, method, params)
        if (!writeLine(line)) {
            pending.remove(id)
            future.completeExceptionally(IllegalStateException("EmberProbe Sidecar is not running"))
            return future
        }
        return future.orTimeout(timeoutSeconds, TimeUnit.SECONDS).whenComplete { _, err ->
            if (err != null) pending.remove(id)
        }
    }

    fun sendNotification(method: String, params: Any? = null): Boolean {
        return writeLine(SidecarProtocol.encodeNotification(method, params))
    }

    fun executeCommand(command: String, args: List<Any?> = emptyList()): CompletableFuture<JsonElement?> {
        return ensureStarted().thenComposeAsync { info ->
            synchronized(lifecycleLock) {
                check(info === readyInfo && isRunning() && TrustedProjects.isProjectTrusted(project)) { "Sidecar session changed" }
                sendRequest("host.executeCommand", mapOf("command" to command, "args" to args), 900)
            }
        }.whenComplete { _, failure ->
            if (failure != null) notifyFailure(failure)
        }
    }

    fun updateTheme(kind: String, overrides: Map<String, String>) {
        sendRequest("host.updateTheme", mapOf("kind" to kind, "overrides" to overrides))
    }

    fun closePanel(viewId: String) {
        sendRequest("host.closePanel", mapOf("viewId" to viewId))
    }

    override fun dispose() {
        if (!disposed.compareAndSet(false, true)) return
        synchronized(lifecycleLock) {
            stopInternal()
        }
        lifecycleExecutor.shutdown()
        uiBridge.dispose()
        stoppedListeners.clear()
        readyListeners.clear()
        requestHandlers.clear()
        notificationHandlers.clear()
    }

    private fun startInternal() {
        lastError = null
        readyInfo = null

        val settings = EmberProbeSettings.getInstance()
        val node = NodeRuntimeLocator.findNodeExecutable(settings.nodePath)
        if (node == null) {
            lastError = if (settings.nodePath.isBlank()) {
                "Node.js 18+ not found. Set the path in Settings | Tools | EmberProbe."
            } else {
                "Select Node.js 18+ or clear the path in Settings | Tools | EmberProbe."
            }
            log.warn(lastError)
            return
        }

        // The installed plugin contains lib/<plugin>.jar and emberprobe-runtime side by side.
        val pluginPath = PathManager.getJarForClass(EmberProbeHostService::class.java)
            ?.parent?.takeIf { it.fileName.toString() == "lib" }?.parent?.toFile()
        val workspaceDir = File(requireNotNull(project.basePath))
        val runtimeRoot = NodeRuntimeLocator.findRuntimeRoot(settings.customRuntimeDir, pluginPath)
        if (runtimeRoot == null) {
            lastError = "EmberProbe runtime incomplete. Check the host, package.json and dist/extension.js."
            log.warn(lastError)
            return
        }

        val entry = File(runtimeRoot, "clion/host/entry.js")
        val globalStorageDir = File(PathManager.getSystemPath(), "emberprobe")
        val storageDir = NodeRuntimeLocator.projectStorage(globalStorageDir, workspaceDir)
        val lang = resolveLanguage(settings.language)
        val theme = if (ThemeBridge.isDarkTheme()) "dark" else "light"
        val cmd = listOf(
            node.executable,
            entry.absolutePath,
            "--workspace", workspaceDir.absolutePath,
            "--storage", storageDir.absolutePath,
            "--global-storage", globalStorageDir.absolutePath,
            "--extension-root", runtimeRoot.absolutePath,
            "--lang", lang,
            "--theme", theme,
            "--trusted", "true"
        )

        try {
            check(TrustedProjects.isProjectTrusted(project) && !project.isDisposed) { "Project is no longer trusted" }
            val proc = ProcessBuilder(cmd)
                .directory(workspaceDir)
                .start()
            process = proc
            writer = BufferedWriter(OutputStreamWriter(proc.outputStream, StandardCharsets.UTF_8))

            Thread({ readStdoutLoop(proc) }, "EmberProbe-Sidecar-Stdout").apply {
                isDaemon = true
                start()
            }
            Thread({ readStderrLoop(proc) }, "EmberProbe-Sidecar-Stderr").apply {
                isDaemon = true
                start()
            }
        } catch (ex: Exception) {
            lastError = "Failed to start EmberProbe Sidecar: ${ex.message}"
            log.warn(lastError, ex)
        }
    }

    private fun stopInternal() {
        startup.completeExceptionally(IllegalStateException("Sidecar stopped"))
        val proc = process ?: return
        try {
            if (proc.isAlive) {
                writeLine(SidecarProtocol.encodeRequest(nextRequestId.getAndIncrement(), "host.shutdown"))
                if (!proc.waitFor(3, TimeUnit.SECONDS)) {
                    proc.descendants().forEach { it.destroyForcibly() }
                    proc.destroyForcibly()
                }
            }
        } catch (ex: Exception) {
            log.debug("Error stopping Sidecar", ex)
        } finally {
            try {
                writer?.close()
            } catch (_: Exception) {
            }
            writer = null
            process = null
            readyInfo = null
            failAllPending("EmberProbe Sidecar stopped")
            notifyStopped()
        }
    }

    private fun readStdoutLoop(proc: Process) {
        try {
            proc.inputStream.bufferedReader(StandardCharsets.UTF_8).useLines { lines ->
                for (line in lines) {
                    if (process === proc) handleIncoming(line, proc)
                }
            }
        } catch (ex: Exception) {
            if (!disposed.get()) log.debug("Sidecar stdout closed", ex)
        } finally {
            synchronized(lifecycleLock) {
                if (process === proc) {
                    readyInfo = null
                    lastError = "EmberProbe stopped unexpectedly. Restart the Sidecar."
                    startup.completeExceptionally(IllegalStateException(lastError))
                    failAllPending("EmberProbe Sidecar exited")
                    notifyStopped()
                }
            }
        }
    }

    private fun readStderrLoop(proc: Process) {
        try {
            proc.errorStream.bufferedReader(StandardCharsets.UTF_8).useLines { lines ->
                for (line in lines) {
                    log.info("[Sidecar] $line")
                }
            }
        } catch (_: Exception) {
        }
    }

    private fun handleIncoming(line: String, proc: Process) {
        when (val msg = SidecarProtocol.parseLine(line)) {
            is SidecarProtocol.IncomingMessage.Response -> {
                val future = pending.remove(msg.id) ?: return
                if (msg.error != null) {
                    future.completeExceptionally(RuntimeException("${msg.error.message} (${msg.error.code})"))
                } else {
                    future.complete(msg.result)
                }
            }
            is SidecarProtocol.IncomingMessage.Notification -> {
                if (msg.method == "host.ready") {
                    val info = SidecarProtocol.parseReadyInfo(msg.params)
                    if (info != null) {
                        synchronized(lifecycleLock) {
                            if (process !== proc || disposed.get()) return
                            readyInfo = info
                            startup.complete(info)
                        }
                        for (listener in readyListeners) {
                            try {
                                listener(info)
                            } catch (ex: Exception) {
                                log.warn("Ready listener failed", ex)
                            }
                        }
                    }
                }
                val handlers = notificationHandlers[msg.method] ?: return
                for (handler in handlers) {
                    try {
                        handler(msg.params)
                    } catch (ex: Exception) {
                        log.warn("Notification handler failed for ${msg.method}", ex)
                    }
                }
            }
            is SidecarProtocol.IncomingMessage.Request -> {
                val handler = requestHandlers[msg.method]
                if (handler == null) {
                    writeLine(SidecarProtocol.encodeError(msg.id, -32601, "Method not found: ${msg.method}"))
                    return
                }
                try {
                    handler(msg.params).whenComplete { result, error ->
                        if (process !== proc) return@whenComplete
                        if (error != null) {
                            val cause = error.cause ?: error
                            writeLine(SidecarProtocol.encodeError(msg.id, -32000, cause.message ?: "Handler error"))
                        } else {
                            writeLine(SidecarProtocol.encodeResponse(msg.id, result))
                        }
                    }
                } catch (ex: Exception) {
                    writeLine(SidecarProtocol.encodeError(msg.id, -32000, ex.message ?: "Handler error"))
                }
            }
            null -> {}
        }
    }

    private fun writeLine(line: String): Boolean {
        val currentWriter = writer ?: return false
        synchronized(writeLock) {
            return try {
                currentWriter.write(line)
                currentWriter.write("\n")
                currentWriter.flush()
                true
            } catch (ex: Exception) {
                log.debug("Failed to write to Sidecar stdin", ex)
                false
            }
        }
    }

    private fun failAllPending(reason: String) {
        val ex = IllegalStateException(reason)
        val keys = pending.keys.toList()
        for (key in keys) {
            pending.remove(key)?.completeExceptionally(ex)
        }
    }

    private fun resolveLanguage(configured: String): String {
        if (configured == "zh" || configured == "en") return configured
        return if (Locale.getDefault().language.lowercase().startsWith("zh")) "zh" else "en"
    }

    companion object {
        fun getInstance(project: Project): EmberProbeHostService =
            project.getService(EmberProbeHostService::class.java)
    }
}
