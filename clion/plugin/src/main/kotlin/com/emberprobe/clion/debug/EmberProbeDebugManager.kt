package com.emberprobe.clion.debug

import com.emberprobe.clion.host.EmberProbeHostService
import com.google.gson.JsonObject
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.components.Service
import com.intellij.openapi.diagnostic.Logger
import com.intellij.openapi.project.Project
import com.intellij.xdebugger.XDebugProcess
import com.intellij.xdebugger.XDebugProcessStarter
import com.intellij.xdebugger.XDebugSession
import com.intellij.xdebugger.XDebuggerManager
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean

@Service(Service.Level.PROJECT)
class EmberProbeDebugManager(private val project: Project) : Disposable {

    private val log = Logger.getInstance(EmberProbeDebugManager::class.java)
    private val installed = AtomicBoolean(false)
    private val disposables = mutableListOf<Disposable>()
    private val processes = ConcurrentHashMap<String, EmberProbeDebugProcess>()

    fun install() {
        if (!installed.compareAndSet(false, true)) return
        val host = EmberProbeHostService.getInstance(project)

        disposables += host.onNotification("debug.sessionStarted") { params ->
            val sessionId = params?.get("sessionId")?.asString ?: return@onNotification
            val name = params.get("name")?.asString ?: "EmberProbe"
            val config = params.get("configuration")?.takeIf { it.isJsonObject }?.asJsonObject ?: JsonObject()
            startXDebuggerSession(host, sessionId, name, config)
        }
        disposables += host.onNotification("debug.dapMessage") { params ->
            val sessionId = params?.get("sessionId")?.asString ?: return@onNotification
            val message = params.get("message")?.takeIf { it.isJsonObject }?.asJsonObject ?: return@onNotification
            processes[sessionId]?.dapClient?.handleIncoming(message)
        }
        disposables += host.onNotification("debug.sessionTerminated") { params ->
            val sessionId = params?.get("sessionId")?.asString ?: return@onNotification
            val proc = processes.remove(sessionId) ?: return@onNotification
            proc.markTerminated()
        }
    }

    private fun startXDebuggerSession(
        host: EmberProbeHostService,
        sessionId: String,
        name: String,
        config: JsonObject
    ) {
        val dapClient = DapClient(
            sessionId = sessionId,
            sendToAdapter = { id, message ->
                host.sendRequest("debug.sendDap", mapOf("sessionId" to id, "message" to message))
            }
        )
        ApplicationManager.getApplication().invokeLater {
            try {
                XDebuggerManager.getInstance(project).startSessionAndShowTab(
                    name,
                    null,
                    object : XDebugProcessStarter() {
                        override fun start(session: XDebugSession): XDebugProcess {
                            val process = EmberProbeDebugProcess(session, dapClient, config) { stoppedId ->
                                processes.remove(stoppedId)
                                host.sendRequest("debug.stopSession", mapOf("sessionId" to stoppedId))
                            }
                            processes[sessionId] = process
                            return process
                        }
                    }
                )
            } catch (ex: Exception) {
                log.warn("Failed to start XDebugger session for $sessionId", ex)
                dapClient.close("Failed to open XDebugger session")
            }
        }
    }

    override fun dispose() {
        for (d in disposables) d.dispose()
        disposables.clear()
        for (proc in processes.values) proc.markTerminated()
        processes.clear()
    }

    companion object {
        fun getInstance(project: Project): EmberProbeDebugManager =
            project.getService(EmberProbeDebugManager::class.java)
    }
}
