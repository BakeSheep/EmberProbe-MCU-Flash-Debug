package com.emberprobe.clion.debug

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class LineBreakpointsTest {
    @Test
    fun recognizesLocalFileUrlsAndPreservesSourceNames() {
        assertEquals("C:/src/a.c", localSourcePath("file:///C:/src/a.c"))
        assertEquals("C:/src/a.c", localSourcePath("file://C:/src/a.c"))
        assertEquals("/测试/a b.c", localSourcePath("file:///测试/a b.c"))
        assertEquals(null, localSourcePath("jar://test.jar!/a.c"))
    }

    @Test
    fun replacesBothFilesAndPreservesOtherBreakpointsOnMovesAndDeletion() {
        val sent = mutableListOf<Pair<String, List<LineBreakpoint>>>()
        val points = LineBreakpoints { file, list -> sent += file to list }
        val first = Any()
        val second = Any()
        val a = LineBreakpoint("a.c", 10, "counter > 0")
        val b = LineBreakpoint("b.c", 2)
        points.update(first, a)
        points.update(second, a)
        assertTrue(sent.isEmpty())
        points.initialize()
        assertEquals(listOf("a.c" to listOf(a)), sent)
        assertEquals(mapOf("line" to 10, "condition" to "counter > 0"), a.arguments())
        assertEquals(mapOf("line" to 2), b.arguments())
        points.update(first, b)
        assertEquals(listOf("a.c" to listOf(a), "b.c" to listOf(b)), sent.takeLast(2))
        points.update(second, null)
        assertEquals("a.c" to emptyList<LineBreakpoint>(), sent.last())
        val moved = b.copy(line = 4)
        points.update(first, moved)
        assertEquals("b.c" to listOf(moved), sent.last())
    }

    @Test
    fun muteClearsDeviceBreakpointsAndRestoresOnlyCurrentOnes() {
        val sent = mutableListOf<List<LineBreakpoint>>()
        val points = LineBreakpoints { _, list -> sent += list }
        val key = Any()
        val point = LineBreakpoint("main.c", 1)
        points.update(key, point)
        points.initialize()
        points.mute(true)
        points.update(key, point.copy(line = 3))
        assertEquals(listOf(listOf(point), emptyList()), sent)
        points.mute(false)
        assertEquals(listOf(point.copy(line = 3)), sent.last())
    }
}
