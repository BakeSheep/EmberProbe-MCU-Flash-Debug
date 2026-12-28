package com.emberprobe.clion.settings

import com.intellij.openapi.fileChooser.FileChooserDescriptorFactory
import com.intellij.openapi.options.Configurable
import com.intellij.openapi.ui.ComboBox
import com.intellij.openapi.ui.TextFieldWithBrowseButton
import com.intellij.ui.components.JBLabel
import com.intellij.ui.components.JBTextField
import com.intellij.util.ui.FormBuilder
import javax.swing.JComponent
import javax.swing.JPanel

class EmberProbeConfigurable : Configurable {
    private val languages = listOf("auto", "zh", "en")
    private var nodePathField: TextFieldWithBrowseButton? = null
    private var runtimeDirField: TextFieldWithBrowseButton? = null
    private var languageField: ComboBox<String>? = null

    override fun getDisplayName(): String = "EmberProbe"

    override fun createComponent(): JComponent {
        nodePathField = TextFieldWithBrowseButton(JBTextField().apply { emptyText.text = "Auto-detect" }).apply {
            addBrowseFolderListener(null, FileChooserDescriptorFactory.singleFile())
        }
        runtimeDirField = TextFieldWithBrowseButton(JBTextField().apply { emptyText.text = "Bundled runtime" }).apply {
            addBrowseFolderListener(null, FileChooserDescriptorFactory.singleDir())
        }
        languageField = ComboBox(arrayOf("System default", "简体中文", "English"))
        reset()
        return FormBuilder.createFormBuilder()
            .addLabeledComponent(JBLabel("Node.js executable (18+):"), nodePathField!!, 1, false)
            .addLabeledComponent(JBLabel("Runtime directory:"), runtimeDirField!!, 1, false)
            .addLabeledComponent(JBLabel("Default language:"), languageField!!, 1, false)
            .addComponent(JBLabel("The sidebar language overrides this default."))
            .addComponent(JBLabel("Restart the Sidecar to apply changes."))
            .addComponentFillVertically(JPanel(), 0)
            .panel
    }

    private fun language() = languages.getOrNull(languageField?.selectedIndex ?: 0) ?: "auto"

    override fun isModified(): Boolean {
        val settings = EmberProbeSettings.getInstance()
        return nodePathField?.text?.trim() != settings.nodePath ||
            runtimeDirField?.text?.trim() != settings.customRuntimeDir || language() != settings.language
    }

    override fun apply() {
        val settings = EmberProbeSettings.getInstance()
        settings.nodePath = nodePathField?.text.orEmpty()
        settings.customRuntimeDir = runtimeDirField?.text.orEmpty()
        settings.language = language()
    }

    override fun reset() {
        val settings = EmberProbeSettings.getInstance()
        nodePathField?.text = settings.nodePath
        runtimeDirField?.text = settings.customRuntimeDir
        languageField?.selectedIndex = languages.indexOf(settings.language).coerceAtLeast(0)
    }

    override fun disposeUIResources() {
        nodePathField?.dispose()
        runtimeDirField?.dispose()
        nodePathField = null
        runtimeDirField = null
        languageField = null
    }
}
