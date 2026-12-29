package com.emberprobe.clion.bridge

import com.emberprobe.clion.host.EmberProbeHostService
import com.intellij.ide.trustedProjects.TrustedProjects
import com.intellij.openapi.progress.ProgressIndicator
import com.intellij.openapi.progress.Task
import com.intellij.openapi.project.Project
import java.io.File
import java.io.IOException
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
                private var diagnostics: BuildDiagnostics? = null
                private var status = ""

                override fun run(indicator: ProgressIndicator) {
                    try {
                        check(TrustedProjects.isProjectTrusted(owner) && !owner.isDisposed)
                        exitCode = runBuild(dir, target, onFailure = { output ->
                            diagnostics = BuildDiagnostics(output, dir, root)
                        }) {
                            indicator.isCanceled || owner.isDisposed || !TrustedProjects.isProjectTrusted(owner) ||
                                host.readyInfo !== session || !host.isRunning()
                        }
                    } catch (ex: Exception) {
                        status = ex.message ?: "CMake build failed"
                        diagnostics = BuildDiagnostics("", dir, root)
                        future.completeExceptionally(ex)
                    }
                }

                override fun onSuccess() {
                    val active = !owner.isDisposed && TrustedProjects.isProjectTrusted(owner) && host.readyInfo === session
                    future.complete(mapOf("exitCode" to if (active) exitCode else null))
                    if (active) diagnostics?.show(owner, target, status.ifBlank { "CMake exited with code $exitCode" })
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
    onFailure: (String) -> Unit = {},
    cancelled: () -> Boolean
): Int? {
    if (cancelled()) return null
    val started = nanoTime()
    val proc = ProcessBuilder("cmake", "--build", dir.absolutePath, "--target", target)
        .directory(dir)
        .redirectErrorStream(true)
        .start()
    // Drain both streams while polling for cancellation. Bound even a single huge line.
    val tail = StringBuffer()
    val reader = Thread.ofVirtual().name("EmberProbe CMake output").start {
        try {
            proc.inputStream.bufferedReader().use { input ->
                val chunk = CharArray(4096)
                while (true) {
                    val count = input.read(chunk)
                    if (count < 0) break
                    tail.append(chunk, 0, count)
                    if (tail.length > 65536) tail.delete(0, tail.length - 65536)
                }
            }
        } catch (_: IOException) {
            // Terminating the process can close the pipe.
        }
    }
    try {
        while (true) {
            val finished = proc.waitFor(100, TimeUnit.MILLISECONDS)
            if (cancelled()) return null
            check(nanoTime() - started < TimeUnit.MINUTES.toNanos(10)) { "CMake build timed out" }
            if (finished) {
                val code = proc.exitValue()
                if (code != 0) {
                    reader.join(1000)
                    if (cancelled()) return null
                    onFailure(tail.toString())
                }
                return code
            }
        }
    } finally {
        if (proc.isAlive) {
            proc.descendants().forEach { it.destroyForcibly() }
            proc.destroyForcibly()
        }
    }
}
