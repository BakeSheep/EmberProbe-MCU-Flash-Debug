package com.emberprobe.clion.ui

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

class OutputBacklogTest {
    @Test
    fun keepsBoundedTailAndDrainsOnce() {
        val buffer = OutputBacklog(5)
        buffer.append("123")
        buffer.append("456")
        assertEquals("23456", buffer.drain())
        assertEquals("", buffer.drain())
        buffer.append("a")
        buffer.append("abc🚀1234")
        assertEquals("1234", buffer.drain())
    }
}
