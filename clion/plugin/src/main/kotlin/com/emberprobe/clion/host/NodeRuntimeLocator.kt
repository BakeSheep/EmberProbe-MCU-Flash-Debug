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
        val candidates = linkedSetOf<String>()
        if (configuredPath.isNotBlank()) {
            candidates.add(configuredPath.trim())
        }
        val exeNames = if (isWindows()) listOf("node.exe", "node") else listOf("node")
        if (!pathEnv.isNullOrBlank()) {
            for (dir in pathEnv.split(File.pathSeparator)) {
                if (dir.isBlank()) continue
                for (name in exeNames) {
                    val file = File(dir, name)
                    if (file.isFile) candidates.add(file.absolutePath)
                }
            }
        }
        for (defaultPath in defaultNodeLocations()) {
            if (File(defaultPath).isFile) candidates.add(defaultPath)
        }

        for (candidate in candidates) {
            val out = versionProbe(candidate) ?: continue
            val major = parseMajorVersion(out) ?: continue
            if (major >= 18) return NodeInfo(candidate, major)
        }
        return null
    }

    fun findRuntimeRoot(
        configuredDir: String = "",
        pluginPath: File? = null,
        workspaceDir: File? = null
    ): File? {
        val candidates = buildList {
            if (configuredDir.isNotBlank()) add(File(configuredDir.trim()))
            if (pluginPath != null) add(File(pluginPath, "emberprobe-runtime"))
            if (workspaceDir != null) {
                add(workspaceDir)
                add(File(workspaceDir, "emberprobe-runtime"))
            }
        }
        return candidates.firstOrNull { isValidRuntimeRoot(it) }
    }

    fun isValidRuntimeRoot(dir: File): Boolean {
        if (!dir.isDirectory) return false
        val hostEntry = File(dir, "clion/host/entry.js")
        val pkgJson = File(dir, "package.json")
        return hostEntry.isFile && pkgJson.isFile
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
