package com.emberprobe.clion.bridge

import com.emberprobe.clion.host.EmberProbeHostService
import com.intellij.openapi.Disposable
import com.intellij.openapi.progress.ProgressIndicator
import com.intellij.openapi.progress.Task
import com.intellij.openapi.project.Project
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

internal class ProgressState {
    @Volatile var message = ""
        private set
    @Volatile var percent: Double? = null
        private set
    val finished = CountDownLatch(1)

    // Reports are serialized on the Sidecar reader. Keep the most recent message
    // and sum increments even when they arrive before CLion schedules the task.
    fun report(text: String?, increment: Double?) {
        if (text != null) message = text
        if (increment != null && increment.isFinite()) {
            percent = ((percent ?: 0.0) + increment).coerceIn(0.0, 100.0)
        }
    }
}

internal class ProgressBridge(private val project: Project, private val host: EmberProbeHostService) {
    private val tasks = ConcurrentHashMap<String, ProgressState>()

    fun install(): List<Disposable> = listOf(
        host.onNotification("ui.progressStart") { params ->
            val id = params?.get("id")?.asString ?: return@onNotification
            val title = params.get("title")?.asString.orEmpty().ifBlank { "EmberProbe" }
            val cancellable = params.get("cancellable")?.asBoolean == true
            val state = ProgressState()
            tasks.put(id, state)?.finished?.countDown()
            object : Task.Backgroundable(project, title, cancellable) {
                override fun run(indicator: ProgressIndicator) {
                    try {
                        while (!state.finished.await(100, TimeUnit.MILLISECONDS)) {
                            if (this@ProgressBridge.project.isDisposed) return
                            if (indicator.isCanceled) return
                            indicator.text = state.message
                            val percent = state.percent
                            indicator.isIndeterminate = percent == null
                            if (percent != null) indicator.fraction = percent / 100.0
                        }
                    } finally {
                        if (cancellable && indicator.isCanceled && tasks.remove(id, state)) {
                            host.sendNotification("ui.cancelProgress", mapOf("id" to id))
                        }
                    }
                }

                override fun onCancel() {
                    // CLion may cancel a queued task before run() starts.
                    if (cancellable && tasks.remove(id, state)) {
                        host.sendNotification("ui.cancelProgress", mapOf("id" to id))
                    }
                }
            }.queue()
        },
        host.onNotification("ui.progressReport") { params ->
            val id = params?.get("id")?.asString ?: return@onNotification
            tasks[id]?.report(
                params.get("message")?.takeIf { it.isJsonPrimitive }?.asString,
                params.get("increment")?.takeIf { it.isJsonPrimitive }?.asString?.toDoubleOrNull()
            )
        },
        host.onNotification("ui.progressEnd") { params ->
            val id = params?.get("id")?.asString ?: return@onNotification
            tasks.remove(id)?.finished?.countDown()
        },
        host.onStopped { finishAll() },
        Disposable { finishAll() }
    )

    private fun finishAll() {
        tasks.values.forEach { it.finished.countDown() }
        tasks.clear()
    }
}
