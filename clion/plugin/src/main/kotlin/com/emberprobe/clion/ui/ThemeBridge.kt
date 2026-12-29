package com.emberprobe.clion.ui

import com.emberprobe.clion.host.EmberProbeHostService
import com.intellij.ide.ui.LafManager
import com.intellij.ide.ui.LafManagerListener
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.editor.colors.EditorColorsListener
import com.intellij.openapi.editor.colors.EditorColorsManager
import com.intellij.openapi.project.Project
import com.intellij.ui.JBColor
import com.intellij.util.ui.UIUtil
import java.awt.Color
import javax.swing.UIManager

object ThemeBridge {

    fun toHex(color: Color?): String {
        if (color == null) return ""
        return if (color.alpha < 255) {
            String.format("#%02x%02x%02x%02x", color.red, color.green, color.blue, color.alpha)
        } else {
            String.format("#%02x%02x%02x", color.red, color.green, color.blue)
        }
    }

    fun isDarkTheme(): Boolean = !JBColor.isBright()

    fun buildOverrides(
        editorBg: Color?,
        editorFg: Color?,
        panelBg: Color?,
        panelFg: Color?,
        borderColor: Color?,
        inputBg: Color?,
        inputFg: Color?,
        buttonBg: Color?,
        buttonFg: Color?,
        selectionBg: Color?,
        selectionFg: Color?
    ): Map<String, String> {
        val map = linkedMapOf<String, String>()
        fun put(key: String, color: Color?) {
            val hex = toHex(color)
            if (hex.isNotEmpty()) map[key] = hex
        }
        put("editor.background", editorBg)
        put("editor.foreground", editorFg)
        put("sideBar.background", panelBg)
        put("sideBar.foreground", panelFg)
        put("foreground", panelFg)
        put("panel.background", panelBg)
        put("panel.border", borderColor)
        put("sideBar.border", borderColor)
        put("widget.border", borderColor)
        put("input.background", inputBg)
        put("input.foreground", inputFg)
        put("input.border", borderColor)
        put("dropdown.background", inputBg)
        put("dropdown.foreground", inputFg)
        put("dropdown.border", borderColor)
        put("button.background", buttonBg)
        put("button.foreground", buttonFg)
        put("focusBorder", buttonBg)
        put("list.activeSelectionBackground", selectionBg)
        put("list.activeSelectionForeground", selectionFg)
        put("terminal.background", panelBg)
        put("terminal.foreground", panelFg)
        return map
    }

    fun currentKindAndOverrides(): Pair<String, Map<String, String>> {
        val scheme = EditorColorsManager.getInstance().globalScheme
        val kind = if (isDarkTheme()) "dark" else "light"
        val overrides = buildOverrides(
            editorBg = scheme.defaultBackground,
            editorFg = scheme.defaultForeground,
            panelBg = UIUtil.getPanelBackground(),
            panelFg = UIUtil.getLabelForeground(),
            borderColor = JBColor.border(),
            inputBg = UIUtil.getTextFieldBackground(),
            inputFg = UIUtil.getTextFieldForeground(),
            buttonBg = UIManager.getColor("Button.default.startBackground") ?: JBColor.namedColor("Button.default.startBackground", JBColor.BLUE),
            buttonFg = UIManager.getColor("Button.default.foreground") ?: Color.WHITE,
            selectionBg = UIUtil.getListSelectionBackground(true),
            selectionFg = UIUtil.getListSelectionForeground(true)
        )
        return kind to overrides
    }

    fun install(project: Project, host: EmberProbeHostService, disposable: Disposable) {
        fun pushTheme() {
            val session = host.readyInfo ?: return
            ApplicationManager.getApplication().invokeLater {
                if (project.isDisposed || session !== host.readyInfo) return@invokeLater
                val (kind, overrides) = currentKindAndOverrides()
                host.updateTheme(kind, overrides)
            }
        }

        host.onReady { pushTheme() }
        val connection = project.messageBus.connect(disposable)
        connection.subscribe(LafManagerListener.TOPIC, LafManagerListener { _: LafManager -> pushTheme() })
        connection.subscribe(EditorColorsManager.TOPIC, EditorColorsListener { pushTheme() })
    }
}
