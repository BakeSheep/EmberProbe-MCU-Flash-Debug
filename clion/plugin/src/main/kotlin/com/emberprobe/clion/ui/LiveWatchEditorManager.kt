package com.emberprobe.clion.ui

import com.emberprobe.clion.host.EmberProbeHostService
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.components.Service
import com.intellij.openapi.fileEditor.FileEditor
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.fileEditor.FileEditorManagerListener
import com.intellij.openapi.fileEditor.FileEditorPolicy
import com.intellij.openapi.fileEditor.FileEditorProvider
import com.intellij.openapi.fileEditor.FileEditorState
import com.intellij.openapi.fileTypes.FileType
import com.intellij.openapi.project.DumbAware
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.Key
import com.intellij.openapi.util.UserDataHolderBase
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.testFramework.LightVirtualFile
import java.beans.PropertyChangeListener
import java.util.concurrent.ConcurrentHashMap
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

class LiveWatchVirtualFile(
    val viewId: String,
    initialTitle: String,
    val panelUrl: String
) : LightVirtualFile(initialTitle, LiveWatchFileType, "") {
    init {
        isWritable = false
    }

    var panelTitle: String = initialTitle
}

class LiveWatchFileEditor(
    private val project: Project,
    private val virtualFile: LiveWatchVirtualFile
) : UserDataHolderBase(), FileEditor {

    private val browserView = EmberProbeBrowserView("Loading Live Watch...")

    init {
        browserView.loadUrl(virtualFile.panelUrl)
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
        browserView.dispose()
        LiveWatchEditorManager.getInstance(project).onEditorDisposed(virtualFile.viewId)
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

    private val files = ConcurrentHashMap<String, LiveWatchVirtualFile>()

    init {
        project.messageBus.connect(this).subscribe(
            FileEditorManagerListener.FILE_EDITOR_MANAGER,
            object : FileEditorManagerListener {
                override fun fileClosed(source: FileEditorManager, file: VirtualFile) {
                    if (file is LiveWatchVirtualFile) {
                        files.remove(file.viewId)
                        EmberProbeHostService.getInstance(project).closePanel(file.viewId)
                    }
                }
            }
        )
    }

    fun openPanel(viewId: String, title: String, url: String) {
        ApplicationManager.getApplication().invokeLater {
            val file = files.computeIfAbsent(viewId) { LiveWatchVirtualFile(viewId, title, url) }
            file.panelTitle = title
            FileEditorManager.getInstance(project).openFile(file, true)
        }
    }

    fun updateTitle(viewId: String, title: String) {
        val file = files[viewId] ?: return
        file.panelTitle = title
        ApplicationManager.getApplication().invokeLater {
            val mgr = FileEditorManager.getInstance(project)
            mgr.updateFilePresentation(file)
        }
    }

    fun closePanel(viewId: String) {
        val file = files.remove(viewId) ?: return
        ApplicationManager.getApplication().invokeLater {
            FileEditorManager.getInstance(project).closeFile(file)
        }
    }

    fun revealPanel(viewId: String) {
        val file = files[viewId] ?: return
        ApplicationManager.getApplication().invokeLater {
            FileEditorManager.getInstance(project).openFile(file, true)
        }
    }

    fun reloadPanel(viewId: String) {
        val file = files[viewId] ?: return
        ApplicationManager.getApplication().invokeLater {
            val editors = FileEditorManager.getInstance(project).getEditors(file)
            for (editor in editors) {
                (editor as? LiveWatchFileEditor)?.reload()
            }
        }
    }

    internal fun onEditorDisposed(viewId: String) {
        files.remove(viewId)
    }

    override fun dispose() {
        files.clear()
    }

    companion object {
        val PANEL_KEY: Key<String> = Key.create("emberprobe.liveWatch.panelId")
        fun getInstance(project: Project): LiveWatchEditorManager =
            project.getService(LiveWatchEditorManager::class.java)
    }
}
