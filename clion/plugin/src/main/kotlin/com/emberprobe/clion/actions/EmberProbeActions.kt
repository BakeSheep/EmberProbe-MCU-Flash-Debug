package com.emberprobe.clion.actions

import com.emberprobe.clion.host.EmberProbeHostService
import com.emberprobe.clion.settings.EmberProbeConfigurable
import com.intellij.openapi.actionSystem.ActionUpdateThread
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.options.ShowSettingsUtil
import com.intellij.openapi.project.DumbAware

abstract class EmberProbeCommandAction(private val commandId: String) : AnAction(), DumbAware {
    override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.BGT

    override fun update(e: AnActionEvent) {
        e.presentation.isEnabled = e.project != null
    }

    override fun actionPerformed(e: AnActionEvent) {
        val project = e.project ?: return
        val host = EmberProbeHostService.getInstance(project)
        host.executeCommand(commandId)
    }
}

class DownloadFirmwareAction : EmberProbeCommandAction("mcu-vscode.folderDownload")
class StartDebugAction : EmberProbeCommandAction("mcu-vscode.folderDebug")
class AttachDebugAction : EmberProbeCommandAction("mcu-vscode.folderAttachDebug")
class OpenLiveWatchAction : EmberProbeCommandAction("mcu-vscode.openLiveWatch")
class StartRttAction : EmberProbeCommandAction("mcu-vscode.startRtt")
class StopRttAction : EmberProbeCommandAction("mcu-vscode.stopRtt")

class RttChannelsAction : EmberProbeCommandAction("mcu-vscode.rttSelectChannels")
class RttTimestampsAction : EmberProbeCommandAction("mcu-vscode.rttToggleTimestamps")
class RttRecordAction : EmberProbeCommandAction("mcu-vscode.rttSaveLog")
class RttFindAction : EmberProbeCommandAction("mcu-vscode.rttFind")
class RttClearAction : EmberProbeCommandAction("mcu-vscode.rttClearTerminal")

class OpenSettingsAction : AnAction(), DumbAware {
    override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.BGT

    override fun actionPerformed(e: AnActionEvent) {
        ShowSettingsUtil.getInstance().showSettingsDialog(e.project, EmberProbeConfigurable::class.java)
    }
}

class RestartSidecarAction : AnAction(), DumbAware {
    override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.BGT

    override fun actionPerformed(e: AnActionEvent) {
        val project = e.project ?: return
        EmberProbeHostService.getInstance(project).restart()
    }
}
