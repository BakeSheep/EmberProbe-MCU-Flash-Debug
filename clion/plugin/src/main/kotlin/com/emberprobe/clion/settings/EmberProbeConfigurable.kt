package com.emberprobe.clion.settings

import com.intellij.openapi.options.Configurable
import com.intellij.ui.components.JBCheckBox
import com.intellij.ui.components.JBLabel
import com.intellij.ui.components.JBTextField
import com.intellij.util.ui.FormBuilder
import javax.swing.JComponent

class EmberProbeConfigurable : Configurable {

    private var nodePathField: JBTextField? = null
    private var runtimeDirField: JBTextField? = null
    private var preferCmakeCheckBox: JBCheckBox? = null

    override fun getDisplayName(): String = "EmberProbe"

    override fun createComponent(): JComponent {
        val settings = EmberProbeSettings.getInstance()
        nodePathField = JBTextField(settings.nodePath)
        runtimeDirField = JBTextField(settings.customRuntimeDir)
        preferCmakeCheckBox = JBCheckBox("Use CLion CMake build before flashing when available", settings.preferClionCmakeBuild)

        return FormBuilder.createFormBuilder()
            .addLabeledComponent(JBLabel("Node.js executable (optional, >= 18):"), nodePathField!!, 1, false)
            .addLabeledComponent(JBLabel("EmberProbe runtime directory (optional):"), runtimeDirField!!, 1, false)
            .addComponent(preferCmakeCheckBox!!, 1)
            .addComponentFillVertically(javax.swing.JPanel(), 0)
            .panel
    }

    override fun isModified(): Boolean {
        val settings = EmberProbeSettings.getInstance()
        return nodePathField?.text?.trim() != settings.nodePath ||
            runtimeDirField?.text?.trim() != settings.customRuntimeDir ||
            preferCmakeCheckBox?.isSelected != settings.preferClionCmakeBuild
    }

    override fun apply() {
        val settings = EmberProbeSettings.getInstance()
        settings.nodePath = nodePathField?.text.orEmpty()
        settings.customRuntimeDir = runtimeDirField?.text.orEmpty()
        settings.preferClionCmakeBuild = preferCmakeCheckBox?.isSelected ?: true
    }

    override fun reset() {
        val settings = EmberProbeSettings.getInstance()
        nodePathField?.text = settings.nodePath
        runtimeDirField?.text = settings.customRuntimeDir
        preferCmakeCheckBox?.isSelected = settings.preferClionCmakeBuild
    }

    override fun disposeUIResources() {
        nodePathField = null
        runtimeDirField = null
        preferCmakeCheckBox = null
    }
}
