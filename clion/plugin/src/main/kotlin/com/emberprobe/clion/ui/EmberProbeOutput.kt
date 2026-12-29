package com.emberprobe.clion.ui

import com.intellij.execution.filters.TextConsoleBuilderFactory
import com.intellij.execution.process.AnsiEscapeDecoder
import com.intellij.execution.process.ProcessOutputTypes
import com.intellij.execution.ui.ConsoleView
import com.intellij.execution.ui.ConsoleViewContentType
import com.intellij.openapi.components.Service
import com.intellij.openapi.project.DumbAware
import com.intellij.openapi.project.Project
import com.intellij.openapi.wm.ToolWindow
import com.intellij.openapi.wm.ToolWindowFactory
import com.intellij.openapi.wm.ToolWindowManager
import com.intellij.ui.content.Content
import com.intellij.ui.content.ContentFactory

// Background diagnostics must not open a tool window or allocate an editor.
internal class OutputBacklog(private val limit: Int = 256 * 1024) {
    private val buffer = StringBuilder()

    fun append(text: String) {
        if (text.length >= limit) buffer.clear()
        buffer.append(text.takeLast(limit))
        if (buffer.length > limit) buffer.delete(0, buffer.length - limit)
        if (buffer.firstOrNull()?.isLowSurrogate() == true) buffer.deleteCharAt(0)
    }

    fun drain(): String = buffer.toString().also { buffer.clear() }
}

// Only accessed on the EDT. Hiding the console must never close the download PTY.
@Service(Service.Level.PROJECT)
class EmberProbeOutput(private val project: Project) {
    private val backlog = linkedMapOf<String, OutputBacklog>()
    private val tabs = mutableMapOf<String, Tab>()
    private var window: ToolWindow? = null
    private var selected = "EmberProbe"

    private class Tab(val content: Content, val console: ConsoleView) {
        private var decoder = AnsiEscapeDecoder()

        fun print(text: String) {
            decoder.escapeText(text.replace("\r\n", "\n"), ProcessOutputTypes.STDOUT) { value, key ->
                console.print(value, ConsoleViewContentType.getConsoleViewType(key))
            }
        }

        fun clear() {
            decoder = AnsiEscapeDecoder()
            console.clear()
        }
    }

    fun attach(toolWindow: ToolWindow) {
        window = toolWindow
        val manager = toolWindow.contentManager
        if (backlog.isEmpty()) tab(selected)
        for ((name, pending) in backlog) tab(name).print(pending.drain())
        backlog.clear()
        tabs[selected]?.let { manager.setSelectedContent(it.content) }
    }

    private fun tab(name: String): Tab = tabs.getOrPut(name) {
        val console = TextConsoleBuilderFactory.getInstance().createBuilder(project).console
        val content = ContentFactory.getInstance().createContent(console.component, name, false)
        content.isCloseable = false
        content.setDisposer(console)
        checkNotNull(window).contentManager.addContent(content)
        Tab(content, console)
    }

    fun append(name: String, text: String) {
        if (window == null) backlog.getOrPut(name) { OutputBacklog() }.append(text)
        else tab(name).print(text)
    }

    fun clear(name: String) {
        backlog.remove(name)
        tabs[name]?.clear()
    }

    fun reset() {
        backlog.clear()
        tabs.values.forEach { it.clear() }
    }

    fun show(name: String, preserveFocus: Boolean) {
        val target = ToolWindowManager.getInstance(project).getToolWindow("EmberProbe Output") ?: return
        selected = name
        if (window == null) backlog.getOrPut(name) { OutputBacklog() }
        else target.contentManager.setSelectedContent(tab(name).content)
        if (preserveFocus) target.show() else target.activate(null)
    }
}

class EmberProbeOutputFactory : ToolWindowFactory, DumbAware {
    override fun createToolWindowContent(project: Project, toolWindow: ToolWindow) {
        project.getService(EmberProbeOutput::class.java).attach(toolWindow)
    }
}
