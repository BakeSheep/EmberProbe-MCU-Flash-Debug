package com.emberprobe.clion.actions

import com.emberprobe.clion.host.EmberProbeHostService
import com.intellij.openapi.actionSystem.ActionUpdateThread
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.project.DumbAware

abstract class EmberProbeCommandAction(private val commandId: String) : AnAction(), DumbAware {
    override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.BGT

    override fun update(e: AnActionEvent) {
        e.presentation.isEnabled = e.project != null
    }

    override fun actionPerformed(e: AnActionEvent) {
        val project = e.project ?: return
        val host = EmberProbeHostService.getInstance(project)
        host.ensureStarted()
        host.executeCommand(commandId)
    }
}

class DownloadFirmwareAction : EmberProbeCommandAction("mcu-vscode.folderDownload")
class StartDebugAction : EmberProbeCommandAction("mcu-vscode.folderDebug")
class AttachDebugAction : EmberProbeCommandAction("mcu-vscode.folderAttachDebug")
class OpenLiveWatchAction : EmberProbeCommandAction("mcu-vscode.openLiveWatch")
class StartRttAction : EmberProbeCommandAction("mcu-vscode.startRtt")
class StopRttAction : EmberProbeCommandAction("mcu-vscode.stopRtt")

class RestartSidecarAction : AnAction(), DumbAware {
    override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.BGT

    override fun actionPerformed(e: AnActionEvent) {
        val project = e.project ?: return
        EmberProbeHostService.getInstance(project).restart()
    }
}
