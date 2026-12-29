package com.emberprobe.clion.bridge

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.io.File

class BuildDiagnosticsTest {
    @Test
    fun resolvesOnlyProjectDiagnostics(@TempDir dir: File) {
        val root = dir.resolve("my project").canonicalFile.apply { mkdir() }
        val build = root.resolve("cmake-build-debug").apply { mkdir() }
        val file = root.resolve("main board.c").apply { writeText("") }
        dir.resolve("outside.cpp").writeText("")
        assertEquals(BuildLocation(file, 41, 2), buildLocation("../main board.c:42:3: error", build, root))
        assertEquals(BuildLocation(file, 4, 0), buildLocation("$file:5: warning", build, root))
        assertNull(buildLocation("../../outside.cpp:2: error", build, root))
        assertNull(buildLocation("missing.cpp:2: error", build, root))
        assertNull(buildLocation("$file:999999999999999: error", build, root))
        assertNull(buildLocation("$file:2:0: invalid", build, root))
    }
}
