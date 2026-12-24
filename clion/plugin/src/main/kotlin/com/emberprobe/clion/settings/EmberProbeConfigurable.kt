package com.emberprobe.clion.settings

import com.intellij.openapi.options.Configurable
import com.intellij.ui.components.JBLabel
import com.intellij.ui.components.JBTextField
import com.intellij.util.ui.FormBuilder
import javax.swing.JComponent

class EmberProbeConfigurable : Configurable {

    private var nodePathField: JBTextField? = null
    private var runtimeDirField: JBTextField? = null

    override fun getDisplayName(): String = "EmberProbe"

    override fun createComponent(): JComponent {
        val settings = EmberProbeSettings.getInstance()
        nodePathField = JBTextField(settings.nodePath)
        runtimeDirField = JBTextField(settings.customRuntimeDir)

        return FormBuilder.createFormBuilder()
            .addLabeledComponent(JBLabel("Node.js executable (optional, >= 18):"), nodePathField!!, 1, false)
            .addLabeledComponent(JBLabel("EmberProbe runtime directory (optional):"), runtimeDirField!!, 1, false)
            .addComponentFillVertically(javax.swing.JPanel(), 0)
            .panel
    }

    override fun isModified(): Boolean {
        val settings = EmberProbeSettings.getInstance()
        return nodePathField?.text?.trim() != settings.nodePath ||
            runtimeDirField?.text?.trim() != settings.customRuntimeDir
    }

    override fun apply() {
        val settings = EmberProbeSettings.getInstance()
        settings.nodePath = nodePathField?.text.orEmpty()
        settings.customRuntimeDir = runtimeDirField?.text.orEmpty()
    }

    override fun reset() {
        val settings = EmberProbeSettings.getInstance()
        nodePathField?.text = settings.nodePath
        runtimeDirField?.text = settings.customRuntimeDir
    }

    override fun disposeUIResources() {
        nodePathField = null
        runtimeDirField = null
    }
}
