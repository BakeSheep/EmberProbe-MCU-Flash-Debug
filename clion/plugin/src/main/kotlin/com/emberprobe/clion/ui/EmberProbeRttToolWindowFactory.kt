package com.emberprobe.clion.ui

import com.emberprobe.clion.host.EmberProbeHostService
import com.intellij.openapi.actionSystem.ActionManager
import com.intellij.openapi.project.DumbAware
import com.intellij.openapi.project.Project
import com.intellij.openapi.wm.ToolWindow
import com.intellij.openapi.wm.ToolWindowFactory
import com.intellij.ui.content.ContentFactory

class EmberProbeRttToolWindowFactory : ToolWindowFactory, DumbAware {

    override fun createToolWindowContent(project: Project, toolWindow: ToolWindow) {
        val host = EmberProbeHostService.getInstance(project)
        val browserView = EmberProbeBrowserView("Waiting for EmberProbe Sidecar...")
        val content = ContentFactory.getInstance().createContent(browserView.component, "", false)
        content.setDisposer(browserView.connect(host, "emberprobe.rttTerminal"))
        toolWindow.contentManager.addContent(content)
        val actions = ActionManager.getInstance()
        val tools = listOf("RttChannels", "RttTimestamps", "RttRecord", "RttFind", "RttClear")
        toolWindow.setTitleActions(tools.map { actions.getAction("EmberProbe.$it") })
    }
}
