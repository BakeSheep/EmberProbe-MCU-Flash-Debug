package com.emberprobe.clion.host

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.io.File
import java.nio.file.Path

class NodeRuntimeLocatorTest {

    @Test
    fun parsesMajorVersionsAndEnforcesMinimum18() {
        assertEquals(24, NodeRuntimeLocator.parseMajorVersion("v24.22.3"))
        assertEquals(18, NodeRuntimeLocator.parseMajorVersion("18.19.0"))
        assertNull(NodeRuntimeLocator.parseMajorVersion("invalid"))

        val found = NodeRuntimeLocator.findNodeExecutable(
            configuredPath = "custom-node",
            pathEnv = "",
            versionProbe = { path -> if (path == "custom-node") "v24.1.0" else null }
        )
        assertNotNull(found)
        assertEquals("custom-node", found?.executable)
        assertEquals(24, found?.majorVersion)

        val tooOld = NodeRuntimeLocator.findNodeExecutable(
            configuredPath = "old-node",
            pathEnv = "",
            versionProbe = { "v16.20.0" }
        )
        assertNull(tooOld)
    }

    @Test
    fun neverSubstitutesAnotherInterpreterForAnExplicitOverride(@TempDir dir: Path) {
        val node = dir.resolve("node").toFile().apply { createNewFile() }
        val attempts = mutableListOf<String>()
        val probe: (String) -> String? = { path ->
            attempts += path
            if (path == node.absolutePath) "v22.1.0" else null
        }
        assertNull(NodeRuntimeLocator.findNodeExecutable(" missing ", dir.toString(), probe))
        assertEquals(listOf("missing"), attempts)
        assertEquals(node.absolutePath, NodeRuntimeLocator.findNodeExecutable(" ", dir.toString(), probe)?.executable)
    }

    @Test
    fun findsRuntimeRootWithExpectedMarkers(@TempDir tempDir: Path) {
        val pluginDir = tempDir.resolve("plugin").toFile()
        val runtime = File(pluginDir, "emberprobe-runtime")
        File(runtime, "clion/host").mkdirs()
        File(runtime, "clion/host/entry.js").writeText("// entry")
        File(runtime, "package.json").writeText("{}")

        assertNull(NodeRuntimeLocator.findRuntimeRoot(pluginPath = pluginDir))
        File(runtime, "dist").mkdirs()
        File(runtime, "dist/extension.js").writeText("// bundle")
        assertNull(NodeRuntimeLocator.findRuntimeRoot())
        assertNull(NodeRuntimeLocator.findRuntimeRoot("missing", pluginDir))
        val resolved = NodeRuntimeLocator.findRuntimeRoot(pluginPath = pluginDir)
        assertNotNull(resolved)
        assertEquals(runtime.canonicalPath, resolved?.canonicalPath)
    }

    @Test
    fun separatesProjectStorage(@TempDir tempDir: Path) {
        val system = tempDir.resolve("system").toFile()
        val first = tempDir.resolve("project").toFile()
        val storage = NodeRuntimeLocator.projectStorage(system, first)
        assertEquals(storage, NodeRuntimeLocator.projectStorage(system, File(first, ".")))
        assertTrue(storage.toPath().startsWith(system.toPath()))
        assertTrue(storage != NodeRuntimeLocator.projectStorage(system, tempDir.resolve("other").toFile()))
    }
}
