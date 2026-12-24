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

class EmberProbeRttToolWindowFactory : ToolWindowFactory, DumbAware {

    override fun createToolWindowContent(project: Project, toolWindow: ToolWindow) {
        val host = EmberProbeHostService.getInstance(project)
        val browserView = EmberProbeBrowserView("Waiting for EmberProbe Sidecar...")

        val ready = host.onReady { info ->
            browserView.loadUrl(info.rttUrl)
        }
        val reload = host.onNotification("ui.reloadView") { params ->
            if (params?.get("viewId")?.asString == "emberprobe.rttTerminal") {
                browserView.reload()
            }
        }

        val content = ContentFactory.getInstance().createContent(browserView.component, "", false)
        content.setDisposer {
            ready.dispose()
            reload.dispose()
            browserView.dispose()
        }
        toolWindow.contentManager.addContent(content)
        toolWindow.setTitleActions(
            listOf(
                object : AnAction("Find in RTT", "Search RTT terminal output", AllIcons.Actions.Find) {
                    override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.EDT
                    override fun actionPerformed(e: AnActionEvent) {
                        host.executeCommand("mcu-vscode.rttFind")
                    }
                },
                object : AnAction("Clear RTT", "Clear RTT terminal output", AllIcons.Actions.GC) {
                    override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.EDT
                    override fun actionPerformed(e: AnActionEvent) {
                        host.executeCommand("mcu-vscode.rttClearTerminal")
                    }
                }
            )
        )

        host.ensureStarted()
        host.lastError?.let { browserView.showStatus(it) }
    }
}
