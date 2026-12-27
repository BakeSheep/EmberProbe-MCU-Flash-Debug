package com.emberprobe.clion.ui

import com.emberprobe.clion.host.EmberProbeHostService
import com.intellij.icons.AllIcons
import com.intellij.openapi.actionSystem.ActionUpdateThread
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.project.DumbAware
import com.intellij.openapi.project.Project
import com.intellij.openapi.wm.ToolWindow
import com.intellij.openapi.wm.ToolWindowFactory
import com.intellij.ui.content.ContentFactory
import javax.swing.Icon

class EmberProbeRttToolWindowFactory : ToolWindowFactory, DumbAware {

    override fun createToolWindowContent(project: Project, toolWindow: ToolWindow) {
        val host = EmberProbeHostService.getInstance(project)
        val browserView = EmberProbeBrowserView("Waiting for EmberProbe Sidecar...")
        val content = ContentFactory.getInstance().createContent(browserView.component, "", false)
        content.setDisposer(browserView.connect(host, "emberprobe.rttTerminal"))
        toolWindow.contentManager.addContent(content)
        fun command(text: String, icon: Icon, id: String) = object : AnAction(text, text, icon), DumbAware {
            override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.BGT
            override fun actionPerformed(e: AnActionEvent) {
                host.executeCommand("mcu-vscode.$id")
            }
        }
        toolWindow.setTitleActions(
            listOf(
                command("Select RTT Channels", AllIcons.Actions.ListFiles, "rttSelectChannels"),
                command("Toggle RTT Timestamps", AllIcons.Actions.StopWatch, "rttToggleTimestamps"),
                command("Toggle RTT Log Recording", AllIcons.Actions.MenuSaveall, "rttSaveLog"),
                command("Find in RTT", AllIcons.Actions.Find, "rttFind"),
                command("Clear RTT", AllIcons.Actions.GC, "rttClearTerminal")
            )
        )
    }
}
