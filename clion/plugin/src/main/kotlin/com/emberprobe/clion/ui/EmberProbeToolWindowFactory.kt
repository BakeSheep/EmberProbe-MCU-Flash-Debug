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

class EmberProbeToolWindowFactory : ToolWindowFactory, DumbAware {

    override fun createToolWindowContent(project: Project, toolWindow: ToolWindow) {
        val host = EmberProbeHostService.getInstance(project)
        val browserView = EmberProbeBrowserView("Starting EmberProbe Sidecar...")

        val reload = host.onNotification("ui.reloadView") { params ->
            if (params?.get("viewId")?.asString == "mcu-vscode.mainView") browserView.reload()
        }
        val ready = host.onReady { info ->
            browserView.loadUrl(info.sidebarUrl)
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
                object : AnAction("Reload EmberProbe", "Reload the EmberProbe sidebar view", AllIcons.Actions.Refresh) {
                    override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.EDT
                    override fun actionPerformed(e: AnActionEvent) {
                        browserView.reload()
                    }
                },
                object : AnAction("Restart Sidecar", "Restart the EmberProbe Node.js Sidecar host", AllIcons.Actions.Restart) {
                    override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.EDT
                    override fun actionPerformed(e: AnActionEvent) {
                        host.restart()
                    }
                }
            )
        )

        host.ensureStarted()
        host.lastError?.let { browserView.showStatus(it) }
    }
}
