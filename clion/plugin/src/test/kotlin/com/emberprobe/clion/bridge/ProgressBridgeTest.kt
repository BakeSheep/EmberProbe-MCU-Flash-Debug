package com.emberprobe.clion.bridge

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test

class ProgressBridgeTest {
    @Test
    fun accumulatesEarlyIncrementsAndBoundsPercent() {
        val state = ProgressState()
        state.report("Discovering", null)
        assertNull(state.percent)
        state.report(null, 7.5)
        state.report(null, 22.5)
        assertEquals("Discovering", state.message)
        assertEquals(30.0, state.percent)
        state.report("Downloading", Double.NaN)
        assertEquals(30.0, state.percent)
        state.report(null, 95.0)
        assertEquals(100.0, state.percent)
        state.report(null, -150.0)
        assertEquals(0.0, state.percent)
    }
}
