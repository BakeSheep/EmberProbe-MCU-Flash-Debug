package com.emberprobe.clion.bridge

import com.google.gson.JsonParser
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class QuickPickEntryTest {
    @Test
    fun searchHighlightsTheExactChipBeforeFallbacksAndRespectsExplicitSelection() {
        val items = listOf(
            """{"index":0,"label":"Browse…","alwaysShow":true}""",
            """{"index":1,"label":"STM32F103CB","picked":true}""",
            """{"index":2,"label":"STM32F103"}"""
        ).map { QuickPickEntry(JsonParser.parseString(it).asJsonObject) }
        assertEquals(1, items.preferredRow("", -1))
        assertEquals(2, items.preferredRow("", 2))
        assertEquals(1, items.preferredRow("stm32", -1))
        assertEquals(2, items.preferredRow("stm32f103", -1))
        assertEquals(0, items.take(1).preferredRow("other", -1))
        assertEquals(-1, emptyList<QuickPickEntry>().preferredRow("other", -1))
    }

    @Test
    fun searchKeepsCheckedChannelsAndOtherOption() {
        val items = listOf(
            """{"index":0,"label":"Channel 0","description":"UART","picked":true}""",
            """{"index":1,"label":"Channel 1","detail":"Data"}""",
            """{"index":2,"label":"Other","alwaysShow":true}"""
        ).map { QuickPickEntry(JsonParser.parseString(it).asJsonObject) }
        val filtered = items.filter { it.matches("data") }
        assertEquals(listOf(1, 2), filtered.map { it.index })
        filtered.first().checked = true
        assertTrue(items.first().matches("uart"))
        assertEquals(listOf(0, 1), items.filter { it.checked }.map { it.index })
    }
}
