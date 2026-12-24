package com.emberprobe.clion.bridge

import com.emberprobe.clion.host.EmberProbeHostService
import com.emberprobe.clion.ui.LiveWatchEditorManager
import com.google.gson.JsonObject
import com.intellij.ide.BrowserUtil
import com.intellij.notification.NotificationGroupManager
import com.intellij.notification.NotificationType
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.diagnostic.Logger
import com.intellij.openapi.fileChooser.FileChooser
import com.intellij.openapi.fileChooser.FileChooserDescriptor
import com.intellij.openapi.fileChooser.FileChooserFactory
import com.intellij.openapi.fileChooser.FileSaverDescriptor
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.OpenFileDescriptor
import com.intellij.openapi.ide.CopyPasteManager
import com.intellij.openapi.project.Project
import com.intellij.openapi.ui.DialogWrapper
import com.intellij.openapi.ui.Messages
import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.openapi.wm.ToolWindowManager
import com.intellij.ui.components.JBList
import com.intellij.ui.components.JBScrollPane
import java.awt.Dimension
import java.awt.datatransfer.DataFlavor
import java.awt.datatransfer.StringSelection
import java.io.File
import java.util.concurrent.CompletableFuture
import javax.swing.JComponent
import javax.swing.ListSelectionModel

class IdeUiBridge(
    private val project: Project,
    private val host: EmberProbeHostService,
    private val onReloadView: (String) -> Unit
) {

    private val log = Logger.getInstance(IdeUiBridge::class.java)
    private val disposables = mutableListOf<Disposable>()

    fun install() {
        host.registerRequestHandler("ui.showMessage") { params -> handleShowMessage(params) }
        host.registerRequestHandler("ui.showInputBox") { params -> handleShowInputBox(params) }
        host.registerRequestHandler("ui.showQuickPick") { params -> handleShowQuickPick(params) }
        host.registerRequestHandler("ui.showOpenDialog") { params -> handleShowOpenDialog(params) }
        host.registerRequestHandler("ui.showSaveDialog") { params -> handleShowSaveDialog(params) }
        host.registerRequestHandler("ui.openTextDocument") { params -> handleOpenTextDocument(params) }
        host.registerRequestHandler("ui.openExternal") { params -> handleOpenExternal(params) }
        host.registerRequestHandler("ui.clipboardRead") { handleClipboardRead() }
        host.registerRequestHandler("ui.clipboardWrite") { params -> handleClipboardWrite(params) }
        host.registerRequestHandler("ui.saveAll") { handleSaveAll() }

        disposables += host.onNotification("ui.openPanel") { params ->
            val viewId = params?.get("viewId")?.asString ?: return@onNotification
            val title = params.get("title")?.asString ?: "Live Watch"
            val url = params.get("url")?.asString ?: return@onNotification
            LiveWatchEditorManager.getInstance(project).openPanel(viewId, title, url)
        }
        disposables += host.onNotification("ui.updatePanelTitle") { params ->
            val viewId = params?.get("viewId")?.asString ?: return@onNotification
            val title = params.get("title")?.asString ?: return@onNotification
            LiveWatchEditorManager.getInstance(project).updateTitle(viewId, title)
        }
        disposables += host.onNotification("ui.closePanel") { params ->
            val viewId = params?.get("viewId")?.asString ?: return@onNotification
            LiveWatchEditorManager.getInstance(project).closePanel(viewId)
        }
        disposables += host.onNotification("ui.revealView") { params ->
            val viewId = params?.get("viewId")?.asString ?: return@onNotification
            ApplicationManager.getApplication().invokeLater {
                when (viewId) {
                    "mcu-vscode-container", "mcu-vscode.mainView" ->
                        ToolWindowManager.getInstance(project).getToolWindow("EmberProbe")?.show()
                    "emberprobe-rtt", "emberprobe.rttTerminal" ->
                        ToolWindowManager.getInstance(project).getToolWindow("EmberProbe RTT")?.show()
                    else -> LiveWatchEditorManager.getInstance(project).revealPanel(viewId)
                }
            }
        }
        disposables += host.onNotification("ui.reloadView") { params ->
            val viewId = params?.get("viewId")?.asString ?: return@onNotification
            onReloadView(viewId)
            LiveWatchEditorManager.getInstance(project).reloadPanel(viewId)
        }
        disposables += host.onNotification("ui.outputAppend") { params ->
            val channel = params?.get("channel")?.asString ?: "EmberProbe"
            val text = params?.get("text")?.asString ?: return@onNotification
            if (text.isNotBlank()) log.info("[$channel] ${text.trimEnd()}")
        }
    }

    fun dispose() {
        for (d in disposables) d.dispose()
        disposables.clear()
    }

    private fun handleShowMessage(params: JsonObject?): CompletableFuture<Any?> {
        val future = CompletableFuture<Any?>()
        val level = params?.get("level")?.asString ?: "info"
        val message = params?.get("message")?.asString.orEmpty()
        val detail = params?.get("detail")?.asString.orEmpty()
        val fullText = if (detail.isNotBlank()) "$message\n\n$detail" else message
        val modal = params?.get("modal")?.asBoolean ?: false
        val items = params?.getAsJsonArray("items")?.map { it.asString } ?: emptyList()

        ApplicationManager.getApplication().invokeLater {
            try {
                if (items.isNotEmpty() || modal) {
                    val options = if (items.isNotEmpty()) (items + "Cancel").toTypedArray() else arrayOf("OK")
                    val icon = when (level) {
                        "error" -> Messages.getErrorIcon()
                        "warning" -> Messages.getWarningIcon()
                        else -> Messages.getInformationIcon()
                    }
                    val picked = Messages.showDialog(project, fullText, "EmberProbe", options, 0, icon)
                    if (picked in items.indices) future.complete(items[picked])
                    else future.complete(null)
                } else {
                    val type = when (level) {
                        "error" -> NotificationType.ERROR
                        "warning" -> NotificationType.WARNING
                        else -> NotificationType.INFORMATION
                    }
                    NotificationGroupManager.getInstance()
                        .getNotificationGroup("EmberProbe")
                        .createNotification("EmberProbe", fullText, type)
                        .notify(project)
                    future.complete(null)
                }
            } catch (ex: Exception) {
                future.completeExceptionally(ex)
            }
        }
        return future
    }

    private fun handleShowInputBox(params: JsonObject?): CompletableFuture<Any?> {
        val future = CompletableFuture<Any?>()
        val title = params?.get("title")?.asString?.ifBlank { "EmberProbe" } ?: "EmberProbe"
        val prompt = params?.get("prompt")?.asString?.ifBlank { params.get("placeHolder")?.asString } ?: ""
        val initial = params?.get("value")?.asString.orEmpty()
        val password = params?.get("password")?.asBoolean ?: false

        ApplicationManager.getApplication().invokeLater {
            val result = if (password) {
                Messages.showPasswordDialog(project, prompt, title, Messages.getQuestionIcon())
            } else {
                Messages.showInputDialog(project, prompt, title, Messages.getQuestionIcon(), initial, null)
            }
            future.complete(result)
        }
        return future
    }

    private fun handleShowQuickPick(params: JsonObject?): CompletableFuture<Any?> {
        val future = CompletableFuture<Any?>()
        val title = params?.get("title")?.asString?.ifBlank { "EmberProbe" } ?: "EmberProbe"
        val canPickMany = params?.get("canPickMany")?.asBoolean ?: false
        val items = params?.getAsJsonArray("items")?.map { el ->
            val obj = el.asJsonObject
            val index = obj.get("index").asInt
            val label = obj.get("label")?.asString.orEmpty()
            val desc = obj.get("description")?.asString.orEmpty()
            val display = if (desc.isNotBlank()) "$label  —  $desc" else label
            index to display
        } ?: emptyList()

        ApplicationManager.getApplication().invokeLater {
            if (items.isEmpty()) {
                future.complete(null)
                return@invokeLater
            }
            val list = JBList(items.map { it.second })
            list.selectionMode = if (canPickMany) {
                ListSelectionModel.MULTIPLE_INTERVAL_SELECTION
            } else {
                ListSelectionModel.SINGLE_SELECTION
            }
            list.selectedIndex = 0
            val dialog = object : DialogWrapper(project, true) {
                init {
                    this.title = title
                    init()
                }
                override fun createCenterPanel(): JComponent {
                    return JBScrollPane(list).apply { preferredSize = Dimension(520, 320) }
                }
            }
            if (!dialog.showAndGet()) {
                future.complete(null)
                return@invokeLater
            }
            if (canPickMany) {
                future.complete(list.selectedIndices.map { items[it].first })
            } else {
                val idx = list.selectedIndex
                future.complete(if (idx in items.indices) items[idx].first else null)
            }
        }
        return future
    }

    private fun handleShowOpenDialog(params: JsonObject?): CompletableFuture<Any?> {
        val future = CompletableFuture<Any?>()
        val canSelectFiles = params?.get("canSelectFiles")?.asBoolean ?: true
        val canSelectFolders = params?.get("canSelectFolders")?.asBoolean ?: false
        val canSelectMany = params?.get("canSelectMany")?.asBoolean ?: false
        val title = params?.get("title")?.asString?.ifBlank { "EmberProbe" } ?: "EmberProbe"
        val defaultPath = params?.get("defaultUri")?.asString.orEmpty()

        ApplicationManager.getApplication().invokeLater {
            val descriptor = FileChooserDescriptor(canSelectFiles, canSelectFolders, false, false, false, canSelectMany)
            descriptor.title = title
            val initial = if (defaultPath.isNotBlank()) {
                LocalFileSystem.getInstance().findFileByIoFile(File(defaultPath))
            } else {
                project.basePath?.let { LocalFileSystem.getInstance().findFileByIoFile(File(it)) }
            }
            val chosen = FileChooser.chooseFiles(descriptor, project, initial)
            future.complete(if (chosen.isEmpty()) null else chosen.map { it.path })
        }
        return future
    }

    private fun handleShowSaveDialog(params: JsonObject?): CompletableFuture<Any?> {
        val future = CompletableFuture<Any?>()
        val title = params?.get("title")?.asString?.ifBlank { "Save" } ?: "Save"
        val defaultPath = params?.get("defaultUri")?.asString.orEmpty()

        ApplicationManager.getApplication().invokeLater {
            val descriptor = FileSaverDescriptor(title, "Choose destination file")
            val wrapper = FileChooserFactory.getInstance().createSaveFileDialog(descriptor, project)
            val baseFile = if (defaultPath.isNotBlank()) File(defaultPath) else null
            val baseDir = baseFile?.parentFile?.let { LocalFileSystem.getInstance().findFileByIoFile(it) }
            val result = wrapper.save(baseDir, baseFile?.name ?: "export.csv")
            future.complete(result?.file?.absolutePath)
        }
        return future
    }

    private fun handleOpenTextDocument(params: JsonObject?): CompletableFuture<Any?> {
        val path = params?.get("path")?.asString ?: return CompletableFuture.completedFuture(null)
        val line = params.get("line")?.asInt ?: 0
        val col = params.get("character")?.asInt ?: 0
        val future = CompletableFuture<Any?>()
        ApplicationManager.getApplication().invokeLater {
            val vf = LocalFileSystem.getInstance().findFileByIoFile(File(path))
            if (vf != null) {
                OpenFileDescriptor(project, vf, line.coerceAtLeast(0), col.coerceAtLeast(0)).navigate(true)
            }
            future.complete(null)
        }
        return future
    }

    private fun handleOpenExternal(params: JsonObject?): CompletableFuture<Any?> {
        val url = params?.get("url")?.asString
        if (!url.isNullOrBlank()) BrowserUtil.browse(url)
        return CompletableFuture.completedFuture(true)
    }

    private fun handleClipboardRead(): CompletableFuture<Any?> {
        val text = try {
            CopyPasteManager.getInstance().getContents<String>(DataFlavor.stringFlavor).orEmpty()
        } catch (_: Exception) {
            ""
        }
        return CompletableFuture.completedFuture(text)
    }

    private fun handleClipboardWrite(params: JsonObject?): CompletableFuture<Any?> {
        val text = params?.get("text")?.asString.orEmpty()
        CopyPasteManager.getInstance().setContents(StringSelection(text))
        return CompletableFuture.completedFuture(true)
    }

    private fun handleSaveAll(): CompletableFuture<Any?> {
        val future = CompletableFuture<Any?>()
        ApplicationManager.getApplication().invokeLater {
            FileDocumentManager.getInstance().saveAllDocuments()
            future.complete(true)
        }
        return future
    }
}
