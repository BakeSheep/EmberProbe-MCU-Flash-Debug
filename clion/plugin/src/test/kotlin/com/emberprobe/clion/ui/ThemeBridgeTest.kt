package com.emberprobe.clion.ui

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test
import java.awt.Color

class ThemeBridgeTest {

    @Test
    fun convertsColorsToHex() {
        assertEquals("#1e1f22", ThemeBridge.toHex(Color(0x1e, 0x1f, 0x22)))
        assertEquals("#ff000080", ThemeBridge.toHex(Color(255, 0, 0, 128)))
        assertEquals("", ThemeBridge.toHex(null))
    }

    @Test
    fun buildsExpectedCssTokenOverrides() {
        val overrides = ThemeBridge.buildOverrides(
            editorBg = Color(0x1f, 0x1f, 0x1f),
            editorFg = Color(0xcc, 0xcc, 0xcc),
            panelBg = Color(0x18, 0x18, 0x18),
            panelFg = Color(0xdd, 0xdd, 0xdd),
            borderColor = Color(0x2b, 0x2b, 0x2b),
            inputBg = Color(0x31, 0x31, 0x31),
            inputFg = Color(0xcc, 0xcc, 0xcc),
            buttonBg = Color(0x00, 0x78, 0xd4),
            buttonFg = Color.WHITE,
            selectionBg = null,
            selectionFg = null
        )
        assertEquals("#1f1f1f", overrides["editor.background"])
        assertEquals("#181818", overrides["sideBar.background"])
        assertEquals("#0078d4", overrides["button.background"])
        assertEquals("#181818", overrides["terminal.background"])
        assertNull(overrides["list.activeSelectionBackground"])
    }
}
