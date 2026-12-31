package com.emberprobe.clion.ui

import com.emberprobe.clion.host.EmberProbeHostService
import com.emberprobe.clion.host.SidecarProtocol
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.components.Service
import com.intellij.openapi.fileEditor.FileEditor
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.fileEditor.FileEditorManagerListener
import com.intellij.openapi.fileEditor.FileEditorPolicy
import com.intellij.openapi.fileEditor.FileEditorProvider
import com.intellij.openapi.fileEditor.FileEditorState
import com.intellij.openapi.fileEditor.impl.EditorTabTitleProvider
import com.intellij.openapi.fileTypes.FileType
import com.intellij.openapi.project.DumbAware
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.UserDataHolderBase
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.testFramework.LightVirtualFile
import java.beans.PropertyChangeListener
import javax.swing.Icon
import javax.swing.JComponent

object LiveWatchFileType : FileType {
    override fun getName(): String = "EmberProbe Live Watch"
    override fun getDescription(): String = "EmberProbe live variable waveform panel"
    override fun getDefaultExtension(): String = "epwatch"
    override fun getIcon(): Icon? = null
    override fun isBinary(): Boolean = true
    override fun isReadOnly(): Boolean = true
}

// Each file owns the visibility of all its splits. All calls run on the EDT.
internal class PanelVisibility {
    private val visible = mutableSetOf<Any>()

    fun update(editor: Any, showing: Boolean): Boolean {
        if (showing) visible.add(editor) else visible.remove(editor)
        return visible.isNotEmpty()
    }
}

class LiveWatchVirtualFile(
    val viewId: String,
    initialTitle: String,
    val panelUrl: String,
    internal val session: SidecarProtocol.ReadyInfo?
) : LightVirtualFile(initialTitle, LiveWatchFileType, "") {
    init {
        isWritable = false
    }

    internal val visibility = PanelVisibility()
    @Volatile var panelTitle: String = initialTitle
}

// CLion reads tab labels independently of FileEditor.getName().
class LiveWatchTabTitleProvider : EditorTabTitleProvider {
    override fun getEditorTabTitle(project: Project, file: VirtualFile): String? =
        (file as? LiveWatchVirtualFile)?.panelTitle
}

class LiveWatchFileEditor(
    project: Project,
    private val virtualFile: LiveWatchVirtualFile
) : UserDataHolderBase(), FileEditor {

    private val browserView = EmberProbeBrowserView(
        initialMessage = "Loading Live Watch...",
        windowlessFrameRate = EmberProbeBrowserView.LIVE_WATCH_OSR_FPS,
        initialUrl = virtualFile.panelUrl
    )
    private val host = EmberProbeHostService.getInstance(project)
    private val visibilityBinding = browserView.trackVisibility { showing ->
        val visible = virtualFile.visibility.update(this, showing)
        if (virtualFile.session === host.readyInfo && host.isRunning()) {
            host.sendNotification("host.viewVisibility", mapOf("viewId" to virtualFile.viewId, "visible" to visible))
        }
    }

    override fun getComponent(): JComponent = browserView.component
    override fun getPreferredFocusedComponent(): JComponent = browserView.component
    override fun getName(): String = virtualFile.panelTitle
    override fun getFile(): VirtualFile = virtualFile
    override fun setState(state: FileEditorState) {}
    override fun isModified(): Boolean = false
    override fun isValid(): Boolean = true
    override fun addPropertyChangeListener(listener: PropertyChangeListener) {}
    override fun removePropertyChangeListener(listener: PropertyChangeListener) {}

    fun reload() {
        browserView.reload()
    }

    override fun dispose() {
        visibilityBinding.dispose()
        browserView.dispose()
    }
}

class LiveWatchFileEditorProvider : FileEditorProvider, DumbAware {
    override fun accept(project: Project, file: VirtualFile): Boolean = file is LiveWatchVirtualFile
    override fun createEditor(project: Project, file: VirtualFile): FileEditor =
        LiveWatchFileEditor(project, file as LiveWatchVirtualFile)
    override fun getEditorTypeId(): String = "emberprobe-live-watch"
    override fun getPolicy(): FileEditorPolicy = FileEditorPolicy.HIDE_DEFAULT_EDITOR
}

@Service(Service.Level.PROJECT)
class LiveWatchEditorManager(private val project: Project) : Disposable {

    // Serialize all panel events on the EDT. The Sidecar can send title, close
    // and reveal immediately after open, before CLion has created the editor.
    private val files = mutableMapOf<String, LiveWatchVirtualFile>()

    private fun onEdt(action: (FileEditorManager) -> Unit) {
        ApplicationManager.getApplication().invokeLater {
            if (!project.isDisposed) action(FileEditorManager.getInstance(project))
        }
    }

    init {
        project.messageBus.connect(this).subscribe(
            FileEditorManagerListener.FILE_EDITOR_MANAGER,
            object : FileEditorManagerListener {
                override fun fileClosed(source: FileEditorManager, file: VirtualFile) {
                    if (file !is LiveWatchVirtualFile || project.isDisposed) return
                    // A split editor or an IDE-initiated close must not tear down a replacement panel.
                    if (!source.isFileOpen(file)) release(file)
                }
            }
        )
    }

    private fun release(file: LiveWatchVirtualFile) {
        if (!files.remove(file.viewId, file)) return
        val host = EmberProbeHostService.getInstance(project)
        if (file.session === host.readyInfo) host.closePanel(file.viewId)
    }

    private fun open(manager: FileEditorManager, file: LiveWatchVirtualFile) {
        // The focused requestOpenFile overload starts in 263. Both callers already run on the EDT.
        try {
            manager.openFile(file, true)
        } finally {
            // Opening can dispatch nested events, including a close or a Sidecar restart.
            if (!project.isDisposed) {
                if (files[file.viewId] !== file) manager.closeFile(file)
                else if (!manager.isFileOpen(file)) release(file)
            }
        }
    }

    fun openPanel(viewId: String, title: String, url: String) {
        val host = EmberProbeHostService.getInstance(project)
        val session = host.readyInfo
        onEdt { manager ->
            if (session !== host.readyInfo) return@onEdt
            val file = files.getOrPut(viewId) { LiveWatchVirtualFile(viewId, title, url, session) }
            file.panelTitle = title
            open(manager, file)
        }
    }

    fun updateTitle(viewId: String, title: String) = onEdt { manager ->
        val file = files[viewId] ?: return@onEdt
        file.panelTitle = title
        manager.updateFilePresentation(file)
    }

    fun closePanel(viewId: String) = onEdt { manager ->
        files.remove(viewId)?.let { manager.closeFile(it) }
    }

    fun closeAll() = onEdt { manager ->
        val closing = files.values.toList()
        files.clear()
        for (file in closing) manager.closeFile(file)
    }

    fun revealPanel(viewId: String) = onEdt { manager ->
        files[viewId]?.let { open(manager, it) }
    }

    fun reloadPanel(viewId: String) = onEdt { manager ->
        val file = files[viewId] ?: return@onEdt
        for (editor in manager.getEditors(file)) (editor as? LiveWatchFileEditor)?.reload()
    }

    override fun dispose() {
        files.clear()
    }

    companion object {
        fun getInstance(project: Project): LiveWatchEditorManager =
            project.getService(LiveWatchEditorManager::class.java)
    }
}
