package com.emberprobe.clion.bridge

import com.emberprobe.clion.host.EmberProbeHostService
import com.intellij.ide.trustedProjects.TrustedProjects
import com.intellij.openapi.progress.ProgressIndicator
import com.intellij.openapi.progress.Task
import com.intellij.openapi.project.Project
import java.io.File
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit

class CmakeBuildBridge(private val owner: Project, private val host: EmberProbeHostService) {
    fun install() {
        host.registerRequestHandler("cmake.build") { params ->
            val dir = File(requireNotNull(params?.get("buildDir")?.asString)).canonicalFile
            val target = requireNotNull(params.get("target")?.asString)
            val root = File(requireNotNull(owner.basePath)).canonicalFile
            require(dir.toPath().startsWith(root.toPath()) && File(dir, "CMakeCache.txt").isFile)
            require(target.isNotBlank() && !target.startsWith("-") && !File(target).isAbsolute)
            val elf = File(dir, target).canonicalFile
            require(elf.toPath().startsWith(dir.toPath()) && elf.isFile)
            val session = host.readyInfo ?: error("Sidecar is not ready")
            val future = CompletableFuture<Any?>()
            object : Task.Backgroundable(owner, "Build $target before flashing", true) {
                private var exitCode: Int? = null

                override fun run(indicator: ProgressIndicator) {
                    try {
                        check(TrustedProjects.isProjectTrusted(owner) && !owner.isDisposed)
                        exitCode = runBuild(dir, target) {
                            indicator.isCanceled || owner.isDisposed || !TrustedProjects.isProjectTrusted(owner) ||
                                host.readyInfo !== session || !host.isRunning()
                        }
                    } catch (ex: Exception) {
                        future.completeExceptionally(ex)
                    }
                }

                override fun onSuccess() {
                    val active = !owner.isDisposed && TrustedProjects.isProjectTrusted(owner) && host.readyInfo === session
                    future.complete(mapOf("exitCode" to if (active) exitCode else null))
                }

                override fun onCancel() {
                    future.complete(mapOf("exitCode" to null))
                }
            }.queue()
            future
        }
    }
}

internal fun runBuild(
    dir: File,
    target: String,
    nanoTime: () -> Long = System::nanoTime,
    cancelled: () -> Boolean
): Int? {
    if (cancelled()) return null
    val started = nanoTime()
    val proc = ProcessBuilder("cmake", "--build", dir.absolutePath, "--target", target)
        .directory(dir)
        .redirectErrorStream(true)
        .redirectOutput(ProcessBuilder.Redirect.DISCARD)
        .start()
    try {
        while (true) {
            val finished = proc.waitFor(100, TimeUnit.MILLISECONDS)
            if (cancelled()) return null
            check(nanoTime() - started < TimeUnit.MINUTES.toNanos(10)) { "CMake build timed out" }
            if (finished) return proc.exitValue()
        }
    } finally {
        if (proc.isAlive) {
            proc.descendants().forEach { it.destroyForcibly() }
            proc.destroyForcibly()
        }
    }
}
