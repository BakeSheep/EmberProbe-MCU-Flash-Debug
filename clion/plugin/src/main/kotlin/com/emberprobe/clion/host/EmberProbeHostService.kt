package com.emberprobe.clion.host

import com.emberprobe.clion.settings.EmberProbeSettings
import com.google.gson.JsonElement
import com.google.gson.JsonObject
import com.intellij.ide.plugins.PluginManagerCore
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.PathManager
import com.intellij.openapi.components.Service
import com.intellij.openapi.diagnostic.Logger
import com.intellij.openapi.extensions.PluginId
import com.intellij.openapi.project.Project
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

    fun onReady(listener: (SidecarProtocol.ReadyInfo) -> Unit): Disposable {
        readyListeners.add(listener)
        val current = readyInfo
        if (current != null) listener(current)
        return Disposable { readyListeners.remove(listener) }
    }

    fun registerRequestHandler(method: String, handler: RpcRequestHandler) {
        requestHandlers[method] = handler
    }

    fun onNotification(method: String, handler: RpcNotificationHandler): Disposable {
        val list = notificationHandlers.computeIfAbsent(method) { CopyOnWriteArrayList() }
        list.add(handler)
        return Disposable { list.remove(handler) }
    }

    fun ensureStarted(): SidecarProtocol.ReadyInfo? {
        synchronized(lifecycleLock) {
            if (disposed.get()) return null
            val existing = process
            if (existing != null && existing.isAlive) {
                return readyInfo
            }
            startInternal()
            return readyInfo
        }
    }

    fun restart() {
        synchronized(lifecycleLock) {
            stopInternal()
            if (!disposed.get()) startInternal()
        }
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
        return sendRequest("host.executeCommand", mapOf("command" to command, "args" to args))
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
            lastError = "Node.js >= 18 not found. Configure the path in Settings | Tools | EmberProbe."
            log.warn(lastError)
            return
        }

        val pluginPath = PluginManagerCore.getPlugin(PluginId.getId("com.emberprobe.clion"))?.pluginPath?.toFile()
        val workspaceDir = project.basePath?.let { File(it) }
        val runtimeRoot = NodeRuntimeLocator.findRuntimeRoot(settings.customRuntimeDir, pluginPath, workspaceDir)
        if (runtimeRoot == null) {
            lastError = "EmberProbe runtime not found (expected clion/host/entry.js and package.json)."
            log.warn(lastError)
            return
        }

        val entry = File(runtimeRoot, "clion/host/entry.js")
        val storageDir = File(workspaceDir ?: runtimeRoot, ".emberprobe-clion")
        val globalStorageDir = File(PathManager.getSystemPath(), "emberprobe")
        val lang = resolveLanguage(settings.language)
        val cmd = listOf(
            node.executable,
            entry.absolutePath,
            "--workspace", (workspaceDir ?: runtimeRoot).absolutePath,
            "--storage", storageDir.absolutePath,
            "--global-storage", globalStorageDir.absolutePath,
            "--extension-root", runtimeRoot.absolutePath,
            "--lang", lang,
            "--prefer-clion-cmake", settings.preferClionCmakeBuild.toString()
        )

        try {
            val proc = ProcessBuilder(cmd)
                .directory(workspaceDir ?: runtimeRoot)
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
        }
    }

    private fun readStdoutLoop(proc: Process) {
        try {
            proc.inputStream.bufferedReader(StandardCharsets.UTF_8).useLines { lines ->
                for (line in lines) {
                    handleIncoming(line)
                }
            }
        } catch (ex: Exception) {
            if (!disposed.get()) log.debug("Sidecar stdout closed", ex)
        } finally {
            if (process === proc) {
                readyInfo = null
                failAllPending("EmberProbe Sidecar exited")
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

    private fun handleIncoming(line: String) {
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
                        readyInfo = info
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
