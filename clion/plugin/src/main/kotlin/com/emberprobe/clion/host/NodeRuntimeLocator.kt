package com.emberprobe.clion.host

import java.io.File
import java.util.concurrent.TimeUnit

object NodeRuntimeLocator {

    data class NodeInfo(val executable: String, val majorVersion: Int)

    private val VERSION_REGEX = Regex("""v?(\d+)\.\d+\.\d+""")

    fun parseMajorVersion(versionOutput: String): Int? {
        return VERSION_REGEX.find(versionOutput.trim())?.groupValues?.getOrNull(1)?.toIntOrNull()
    }

    fun findNodeExecutable(
        configuredPath: String = "",
        pathEnv: String? = System.getenv("PATH"),
        versionProbe: (String) -> String? = ::probeNodeVersion
    ): NodeInfo? {
        fun probe(candidate: String): NodeInfo? {
            val major = versionProbe(candidate)?.let(::parseMajorVersion) ?: return null
            return if (major >= 18) NodeInfo(candidate, major) else null
        }

        // A user override must never silently launch a different interpreter.
        if (configuredPath.isNotBlank()) return probe(configuredPath.trim())
        val candidates = linkedSetOf<String>()
        val exeNames = if (isWindows()) listOf("node.exe", "node") else listOf("node")
        if (!pathEnv.isNullOrBlank()) {
            for (dir in pathEnv.split(File.pathSeparator)) {
                if (!File(dir).isAbsolute) continue
                for (name in exeNames) {
                    val file = File(dir, name)
                    if (file.isFile) candidates.add(file.absolutePath)
                }
            }
        }
        for (defaultPath in defaultNodeLocations()) {
            if (File(defaultPath).isFile) candidates.add(defaultPath)
        }

        return candidates.firstNotNullOfOrNull(::probe)
    }

    fun findRuntimeRoot(
        configuredDir: String = "",
        pluginPath: File? = null
    ): File? {
        val root = when {
            configuredDir.isNotBlank() -> File(configuredDir.trim())
            pluginPath != null -> File(pluginPath, "emberprobe-runtime")
            else -> return null
        }
        return root.takeIf { it.isAbsolute && isValidRuntimeRoot(it) }
    }

    fun isValidRuntimeRoot(dir: File): Boolean = listOf(
        "package.json", "clion/host/entry.js", "dist/extension.js"
    ).all { File(dir, it).isFile }

    fun projectStorage(systemPath: File, workspace: File): File {
        val identity = workspace.canonicalPath.toByteArray(Charsets.UTF_8)
        val key = java.util.HexFormat.of().formatHex(java.security.MessageDigest.getInstance("SHA-256").digest(identity))
        return File(systemPath, "projects/$key")
    }

    private fun probeNodeVersion(executable: String): String? {
        return try {
            val proc = ProcessBuilder(executable, "-v")
                .redirectErrorStream(true)
                .start()
            val finished = proc.waitFor(5, TimeUnit.SECONDS)
            if (!finished) {
                proc.destroyForcibly()
                return null
            }
            if (proc.exitValue() != 0) return null
            proc.inputStream.bufferedReader().readText().trim()
        } catch (_: Exception) {
            null
        }
    }

    private fun defaultNodeLocations(): List<String> {
        return if (isWindows()) {
            listOf(
                """C:\Program Files\nodejs\node.exe""",
                """C:\Program Files (x86)\nodejs\node.exe"""
            )
        } else {
            listOf(
                "/usr/local/bin/node",
                "/opt/homebrew/bin/node",
                "/usr/bin/node"
            )
        }
    }

    private fun isWindows(): Boolean =
        System.getProperty("os.name").orEmpty().lowercase().contains("win")
}
