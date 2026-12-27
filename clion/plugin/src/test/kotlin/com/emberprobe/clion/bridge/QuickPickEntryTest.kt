package com.emberprobe.clion.bridge

import com.google.gson.JsonParser
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class QuickPickEntryTest {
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
