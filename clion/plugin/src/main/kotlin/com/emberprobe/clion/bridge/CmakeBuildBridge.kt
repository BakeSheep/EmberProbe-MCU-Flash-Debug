package com.emberprobe.clion.bridge

import com.emberprobe.clion.host.EmberProbeHostService
import com.google.gson.JsonObject
import com.intellij.openapi.actionSystem.ActionManager
import com.intellij.openapi.actionSystem.ActionPlaces
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.actionSystem.DataContext
import com.intellij.openapi.actionSystem.CommonDataKeys
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.diagnostic.Logger
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.project.Project
import java.io.File
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit

class CmakeBuildBridge(
    private val project: Project,
    private val host: EmberProbeHostService
) {

    private val log = Logger.getInstance(CmakeBuildBridge::class.java)

    fun install() {
        host.registerRequestHandler("cmake.build") { params -> handleBuild(params) }
    }

    private fun handleBuild(params: JsonObject?): CompletableFuture<Any?> {
        val future = CompletableFuture<Any?>()
        val workspaceRoot = project.basePath
            ?: params?.getAsJsonArray("workspaceFolders")?.firstOrNull()?.asString

        ApplicationManager.getApplication().invokeLater {
            FileDocumentManager.getInstance().saveAllDocuments()
            val action = ActionManager.getInstance().getAction("CMake.Build")
                ?: ActionManager.getInstance().getAction("CompileDirty")
            if (action != null && workspaceRoot != null && isClionCmakeAvailable(workspaceRoot)) {
                try {
                    val dataContext = DataContext { dataId ->
                        if (CommonDataKeys.PROJECT.`is`(dataId)) project else null
                    }
                    val event = AnActionEvent.createEvent(action, dataContext, null, ActionPlaces.UNKNOWN, com.intellij.openapi.actionSystem.ActionUiKind.NONE, null)
                    action.actionPerformed(event)
                    future.complete(mapOf("exitCode" to 0, "tool" to "clion-cmake-action"))
                    return@invokeLater
                } catch (ex: Exception) {
                    log.warn("CLion CMake action invocation failed, falling back to cmake --build", ex)
                }
            }

            ApplicationManager.getApplication().executeOnPooledThread {
                val code = runCmakeCliFallback(workspaceRoot)
                future.complete(mapOf("exitCode" to code, "tool" to "cmake-cli"))
            }
        }
        return future
    }

    private fun isClionCmakeAvailable(workspaceRoot: String): Boolean {
        val cacheDirs = listOf("cmake-build-debug", "cmake-build-release", "build", "build/Debug", "build/Release")
        return cacheDirs.any { File(workspaceRoot, "$it/CMakeCache.txt").isFile }
    }

    private fun runCmakeCliFallback(workspaceRoot: String?): Int {
        if (workspaceRoot.isNullOrBlank()) return 1
        val candidates = listOf("cmake-build-debug", "build/Debug", "build", "cmake-build-release", "build/Release")
        val buildDir = candidates.map { File(workspaceRoot, it) }.firstOrNull { File(it, "CMakeCache.txt").isFile }
            ?: return 1
        return try {
            val proc = ProcessBuilder("cmake", "--build", buildDir.absolutePath)
                .directory(buildDir)
                .redirectErrorStream(true)
                .start()
            val output = proc.inputStream.bufferedReader().readText()
            if (!proc.waitFor(10, TimeUnit.MINUTES)) {
                proc.destroyForcibly()
                return 1
            }
            if (output.isNotBlank()) log.info("[CMake] $output")
            proc.exitValue()
        } catch (ex: Exception) {
            log.warn("cmake --build fallback failed", ex)
            1
        }
    }
}
