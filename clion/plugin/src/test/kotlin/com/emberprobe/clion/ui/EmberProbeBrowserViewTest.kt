package com.emberprobe.clion.ui

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class EmberProbeBrowserViewTest {

    @Test
    fun hidingOrDisposingOneSplitKeepsTheOtherVisible() {
        val panel = PanelVisibility()
        val first = Any()
        val second = Any()
        assertTrue(panel.update(first, true))
        assertTrue(panel.update(second, true))
        assertTrue(panel.update(first, false))
        assertTrue(panel.update(first, false))
        assertFalse(panel.update(second, false))
        assertTrue(panel.update(first, true))
    }

    @Test
    fun detectsExternalWebUrlsOnly() {
        assertTrue(EmberProbeBrowserView.isExternalWebUrl("https://github.com/example/repo"))
        assertTrue(EmberProbeBrowserView.isExternalWebUrl("http://example.com/docs"))
        assertFalse(EmberProbeBrowserView.isExternalWebUrl("http://127.0.0.1:42163/views/mcu-vscode.mainView?token=abc"))
        assertFalse(EmberProbeBrowserView.isExternalWebUrl("about:blank"))
        assertFalse(EmberProbeBrowserView.isExternalWebUrl("file:///jbcefbrowser/status.html"))
    }

    @Test
    fun formatsAndEscapesStatusHtml() {
        val html = EmberProbeBrowserView.formatStatusHtml("A < B & C > D")
        assertEquals(
            "<html><div style=\"padding:16px;text-align:center;\">A &lt; B &amp; C &gt; D</div></html>",
            html
        )
    }

    @Test
    fun reloadsInPlaceOnlyWhenBrowserIsAlreadyOnTargetUrl() {
        val target = "http://127.0.0.1:42163/views/mcu-vscode.mainView?token=abc"
        assertTrue(EmberProbeBrowserView.shouldReloadInPlace(target, target))
        assertFalse(EmberProbeBrowserView.shouldReloadInPlace(null, target))
        assertFalse(EmberProbeBrowserView.shouldReloadInPlace("", target))
        assertFalse(EmberProbeBrowserView.shouldReloadInPlace("about:blank", target))
        assertFalse(EmberProbeBrowserView.shouldReloadInPlace("file:///jbcefbrowser/123", target))
    }
}
