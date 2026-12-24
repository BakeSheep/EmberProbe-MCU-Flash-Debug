package com.emberprobe.clion.debug

import com.google.gson.JsonElement
import com.google.gson.JsonObject
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

typealias DapTransportSender = (sessionId: String, message: Map<String, Any?>) -> Unit
typealias DapEventListener = (event: String, body: JsonObject?) -> Unit

class DapClient(
    val sessionId: String,
    private val sendToAdapter: DapTransportSender,
    private val defaultTimeoutSeconds: Long = 30
) {
    private val nextSeq = AtomicInteger(1)
    private val pending = ConcurrentHashMap<Int, CompletableFuture<JsonElement?>>()
    private val listeners = CopyOnWriteArrayList<DapEventListener>()

    fun onEvent(listener: DapEventListener): () -> Unit {
        listeners.add(listener)
        return { listeners.remove(listener) }
    }

    fun handleIncoming(message: JsonObject) {
        val type = message.get("type")?.asString ?: return
        when (type) {
            "response" -> {
                val requestSeq = message.get("request_seq")?.asInt ?: return
                val future = pending.remove(requestSeq) ?: return
                val success = message.get("success")?.asBoolean ?: false
                if (success) {
                    future.complete(message.get("body"))
                } else {
                    val errorText = message.get("message")?.asString ?: "DAP request failed"
                    future.completeExceptionally(RuntimeException(errorText))
                }
            }
            "event" -> {
                val event = message.get("event")?.asString ?: return
                val body = message.get("body")?.takeIf { it.isJsonObject }?.asJsonObject
                for (listener in listeners) {
                    listener(event, body)
                }
            }
        }
    }

    fun request(command: String, arguments: Map<String, Any?>? = null): CompletableFuture<JsonElement?> {
        val seq = nextSeq.getAndIncrement()
        val future = CompletableFuture<JsonElement?>()
        pending[seq] = future
        val payload = linkedMapOf<String, Any?>(
            "seq" to seq,
            "type" to "request",
            "command" to command
        )
        if (arguments != null) payload["arguments"] = arguments
        try {
            sendToAdapter(sessionId, payload)
        } catch (ex: Exception) {
            pending.remove(seq)
            future.completeExceptionally(ex)
            return future
        }
        return future.orTimeout(defaultTimeoutSeconds, TimeUnit.SECONDS).whenComplete { _, err ->
            if (err != null) pending.remove(seq)
        }
    }

    fun initialize(): CompletableFuture<JsonElement?> = request(
        "initialize",
        mapOf(
            "clientID" to "emberprobe-clion",
            "clientName" to "EmberProbe CLion",
            "adapterID" to "emberprobe",
            "linesStartAt1" to true,
            "columnsStartAt1" to true,
            "pathFormat" to "path",
            "supportsVariableType" to true
        )
    )

    fun launch(configuration: Map<String, Any?>): CompletableFuture<JsonElement?> = request("launch", configuration)

    fun attach(configuration: Map<String, Any?>): CompletableFuture<JsonElement?> = request("attach", configuration)

    fun configurationDone(): CompletableFuture<JsonElement?> = request("configurationDone")

    fun setBreakpoints(path: String, lines: List<Int>): CompletableFuture<JsonElement?> = request(
        "setBreakpoints",
        mapOf(
            "source" to mapOf("path" to path),
            "breakpoints" to lines.map { mapOf("line" to it) }
        )
    )

    fun threads(): CompletableFuture<List<DapProtocol.ThreadInfo>> =
        request("threads").thenApply { DapProtocol.parseThreads(it) }

    fun stackTrace(threadId: Int, levels: Int = 50): CompletableFuture<List<DapProtocol.StackFrameInfo>> =
        request("stackTrace", mapOf("threadId" to threadId, "startFrame" to 0, "levels" to levels))
            .thenApply { DapProtocol.parseStackFrames(it) }

    fun scopes(frameId: Int): CompletableFuture<List<DapProtocol.ScopeInfo>> =
        request("scopes", mapOf("frameId" to frameId)).thenApply { DapProtocol.parseScopes(it) }

    fun variables(variablesReference: Int): CompletableFuture<List<DapProtocol.VariableInfo>> =
        request("variables", mapOf("variablesReference" to variablesReference))
            .thenApply { DapProtocol.parseVariables(it) }

    fun evaluate(expression: String, frameId: Int?, context: String = "watch"): CompletableFuture<DapProtocol.EvaluateResult?> {
        val args = linkedMapOf<String, Any?>("expression" to expression, "context" to context)
        if (frameId != null) args["frameId"] = frameId
        return request("evaluate", args).thenApply { DapProtocol.parseEvaluate(it) }
    }

    fun continueExec(threadId: Int): CompletableFuture<JsonElement?> =
        request("continue", mapOf("threadId" to threadId))

    fun pause(threadId: Int): CompletableFuture<JsonElement?> =
        request("pause", mapOf("threadId" to threadId))

    fun next(threadId: Int): CompletableFuture<JsonElement?> =
        request("next", mapOf("threadId" to threadId))

    fun stepIn(threadId: Int): CompletableFuture<JsonElement?> =
        request("stepIn", mapOf("threadId" to threadId))

    fun stepOut(threadId: Int): CompletableFuture<JsonElement?> =
        request("stepOut", mapOf("threadId" to threadId))

    fun disconnect(terminateDebuggee: Boolean = true): CompletableFuture<JsonElement?> =
        request("disconnect", mapOf("terminateDebuggee" to terminateDebuggee))

    fun close(reason: String = "Debug session ended") {
        val ex = IllegalStateException(reason)
        val keys = pending.keys.toList()
        for (key in keys) {
            pending.remove(key)?.completeExceptionally(ex)
        }
        listeners.clear()
    }
}
