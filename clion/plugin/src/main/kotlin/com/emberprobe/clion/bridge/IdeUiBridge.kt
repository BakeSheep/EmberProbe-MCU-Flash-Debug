package com.emberprobe.clion.bridge

import com.emberprobe.clion.host.EmberProbeHostService
import com.emberprobe.clion.ui.EmberProbeOutput
import com.emberprobe.clion.ui.LiveWatchEditorManager
import com.google.gson.JsonObject
import com.intellij.ide.BrowserUtil
import com.intellij.ide.actions.RevealFileAction
import com.intellij.notification.NotificationGroupManager
import com.intellij.notification.NotificationType
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.fileChooser.FileChooser
import com.intellij.openapi.fileChooser.FileChooserDescriptor
import com.intellij.openapi.fileChooser.FileChooserFactory
import com.intellij.openapi.fileChooser.FileSaverDescriptor
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.OpenFileDescriptor
import com.intellij.openapi.ide.CopyPasteManager
import com.intellij.openapi.options.ShowSettingsUtil
import com.intellij.openapi.project.Project
import com.intellij.openapi.ui.DialogWrapper
import com.intellij.openapi.ui.Messages
import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.openapi.wm.ToolWindowManager
import com.intellij.ui.DocumentAdapter
import com.intellij.ui.SearchTextField
import com.intellij.ui.components.JBCheckBox
import com.intellij.ui.components.JBList
import com.intellij.ui.components.JBScrollPane
import java.awt.BorderLayout
import java.awt.Dimension
import java.awt.datatransfer.DataFlavor
import java.awt.datatransfer.StringSelection
import java.awt.event.KeyAdapter
import java.awt.event.KeyEvent
import java.awt.event.MouseAdapter
import java.awt.event.MouseEvent
import java.io.File
import java.util.concurrent.CompletableFuture
import javax.swing.DefaultListModel
import javax.swing.JComponent
import javax.swing.JPanel
import javax.swing.ListSelectionModel
import javax.swing.event.DocumentEvent

class IdeUiBridge(
    private val project: Project,
    private val host: EmberProbeHostService
) {

    private val disposables = mutableListOf<Disposable>()
    @Volatile private var session = Any()

    fun install() {
        disposables += ProgressBridge(project, host).install()
        host.registerRequestHandler("ui.showMessage") { params -> handleShowMessage(params) }
        host.registerRequestHandler("ui.showInputBox") { params -> handleShowInputBox(params) }
        host.registerRequestHandler("ui.showQuickPick") { params -> handleShowQuickPick(params) }
        host.registerRequestHandler("ui.showOpenDialog") { params -> handleShowOpenDialog(params) }
        host.registerRequestHandler("ui.showSaveDialog") { params -> handleShowSaveDialog(params) }
        host.registerRequestHandler("ui.openTextDocument") { params -> handleOpenTextDocument(params) }
        host.registerRequestHandler("ui.openExternal") { params -> handleOpenExternal(params) }
        host.registerRequestHandler("ui.clipboardRead") { handleClipboardRead() }
        host.registerRequestHandler("ui.clipboardWrite") { params -> handleClipboardWrite(params) }
        host.registerRequestHandler("ui.saveWorkspaceDocuments") { params -> handleSaveWorkspaceDocuments(params) }
        host.registerRequestHandler("ui.saveAll") { handleSaveAll() }
        host.registerRequestHandler("ui.executeCommand") { params -> handleExecuteCommand(params) }

        fun output(action: EmberProbeOutput.() -> Unit) {
            ApplicationManager.getApplication().invokeLater {
                if (!project.isDisposed) project.getService(EmberProbeOutput::class.java).action()
            }
        }
        disposables += host.onStopped {
            session = Any()
            output { reset() }
            if (!project.isDisposed) project.getServiceIfCreated(LiveWatchEditorManager::class.java)?.closeAll()
        }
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
            LiveWatchEditorManager.getInstance(project).reloadPanel(viewId)
        }
        disposables += host.onNotification("ui.outputAppend") { params ->
            val channel = params?.get("channel")?.asString ?: "EmberProbe"
            val text = params?.get("text")?.asString ?: return@onNotification
            output { append(channel, text) }
        }
        disposables += host.onNotification("ui.outputClear") { params ->
            val channel = params?.get("channel")?.asString ?: return@onNotification
            output { clear(channel) }
        }
        disposables += host.onNotification("ui.outputShow") { params ->
            val channel = params?.get("channel")?.asString ?: return@onNotification
            val preserveFocus = params.get("preserveFocus")?.asBoolean == true
            output { show(channel, preserveFocus) }
        }
    }

    fun dispose() {
        session = Any()
        for (d in disposables) d.dispose()
        disposables.clear()
    }

    // A modal dialog can delay EDT work until after the originating Sidecar exited.
    private fun invokeLater(future: CompletableFuture<Any?>, action: () -> Unit) {
        val origin = session
        ApplicationManager.getApplication().invokeLater {
            if (project.isDisposed || origin !== session) future.complete(null)
            else action()
        }
    }

    private fun handleShowMessage(params: JsonObject?): CompletableFuture<Any?> {
        val future = CompletableFuture<Any?>()
        val level = params?.get("level")?.asString ?: "info"
        val message = params?.get("message")?.asString.orEmpty()
        val detail = params?.get("detail")?.asString.orEmpty()
        val fullText = if (detail.isNotBlank() && detail != message) "$message\n\n$detail" else message
        val modal = params?.get("modal")?.asBoolean ?: false
        val items = params?.getAsJsonArray("items")?.map { it.asString } ?: emptyList()

        invokeLater(future) {
            try {
                if (items.isNotEmpty() || modal) {
                    val options = if (items.isNotEmpty()) (items + "Cancel").toTypedArray() else arrayOf("OK")
                    val icon = when (level) {
                        "error" -> Messages.getErrorIcon()
                        "warning" -> Messages.getWarningIcon()
                        else -> Messages.getInformationIcon()
                    }
                    // Enter must not implicitly authorize a modal write or driver change.
                    val defaultIndex = if (modal && items.isNotEmpty()) options.lastIndex else 0
                    val picked = Messages.showDialog(project, fullText, "EmberProbe", options, defaultIndex, icon)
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
        val prompt = listOf(
            params?.get("validation")?.asString.orEmpty(),
            params?.get("prompt")?.asString.orEmpty().ifBlank { params?.get("placeHolder")?.asString.orEmpty() }
        ).filter { it.isNotBlank() }.distinct().joinToString("\n\n")
        val initial = params?.get("value")?.asString.orEmpty()
        val password = params?.get("password")?.asBoolean ?: false

        invokeLater(future) {
            try {
                val result = if (password) {
                    Messages.showPasswordDialog(project, prompt, title, Messages.getQuestionIcon())
                } else {
                    Messages.showInputDialog(project, prompt, title, Messages.getQuestionIcon(), initial, null)
                }
                future.complete(result)
            } catch (ex: Exception) {
                future.completeExceptionally(ex)
            }
        }
        return future
    }

    private fun handleShowQuickPick(params: JsonObject?): CompletableFuture<Any?> {
        val future = CompletableFuture<Any?>()
        val title = params?.get("title")?.asString?.ifBlank { "EmberProbe" } ?: "EmberProbe"
        val placeHolder = params?.get("placeHolder")?.asString.orEmpty()
        val canPickMany = params?.get("canPickMany")?.asBoolean ?: false
        val items = params?.getAsJsonArray("items")?.map { QuickPickEntry(it.asJsonObject) }.orEmpty()
        val activeIndex = params?.get("activeIndex")?.asInt ?: -1

        invokeLater(future) {
            try {
                if (items.isEmpty()) {
                    future.complete(null)
                    return@invokeLater
                }
                val listModel = DefaultListModel<QuickPickEntry>()
                val list = JBList(listModel)
                list.selectionMode = ListSelectionModel.SINGLE_SELECTION
                fun toggleSelection() {
                    val item = list.selectedValue ?: return
                    item.checked = !item.checked
                    list.repaint()
                }
                if (canPickMany) {
                    val checkbox = JBCheckBox().apply { isOpaque = true }
                    list.setCellRenderer { source, item, _, selected, _ ->
                        checkbox.apply {
                            text = item.display
                            isSelected = item.checked
                            background = if (selected) source.selectionBackground else source.background
                            foreground = if (selected) source.selectionForeground else source.foreground
                        }
                    }
                    list.addKeyListener(object : KeyAdapter() {
                        override fun keyPressed(e: KeyEvent) {
                            if (e.keyCode == KeyEvent.VK_SPACE) {
                                toggleSelection()
                                e.consume()
                            }
                        }
                    })
                }

                val searchField = SearchTextField(false)
                if (placeHolder.isNotBlank()) {
                    searchField.textEditor.emptyText.text = placeHolder
                }

                fun applyFilter() {
                    val query = searchField.text.trim().lowercase()
                    listModel.clear()
                    val filtered = items.filter { it.matches(query) }
                    listModel.addAll(filtered)
                    if (!listModel.isEmpty) {
                        list.selectedIndex = filtered.preferredRow(query, activeIndex)
                        list.ensureIndexIsVisible(list.selectedIndex)
                    }
                }

                applyFilter()
                searchField.addDocumentListener(object : DocumentAdapter() {
                    override fun textChanged(e: DocumentEvent) {
                        applyFilter()
                    }
                })

                searchField.textEditor.addKeyListener(object : KeyAdapter() {
                    override fun keyPressed(e: KeyEvent) {
                        val size = listModel.size
                        if (size == 0) return
                        val page = (list.lastVisibleIndex - list.firstVisibleIndex).coerceAtLeast(1)
                        val step = when (e.keyCode) {
                            KeyEvent.VK_DOWN -> 1
                            KeyEvent.VK_UP -> -1
                            KeyEvent.VK_PAGE_DOWN -> page
                            KeyEvent.VK_PAGE_UP -> -page
                            else -> return
                        }
                        list.selectedIndex = (list.selectedIndex + step).coerceIn(0, size - 1)
                        list.ensureIndexIsVisible(list.selectedIndex)
                        e.consume()
                    }
                })

                val dialog = object : DialogWrapper(project, true) {
                    init {
                        this.title = title
                        list.addMouseListener(object : MouseAdapter() {
                            override fun mouseClicked(e: MouseEvent) {
                                val row = list.locationToIndex(e.point)
                                if (row < 0 || !list.getCellBounds(row, row).contains(e.point) ||
                                    e.button != MouseEvent.BUTTON1) return
                                if (canPickMany && e.clickCount == 1) toggleSelection()
                                if (!canPickMany && e.clickCount == 2) doOKAction()
                            }
                        })
                        init()
                        if (!canPickMany) list.addListSelectionListener { isOKActionEnabled = !list.isSelectionEmpty }
                    }

                    override fun getPreferredFocusedComponent(): JComponent = searchField.textEditor

                    override fun createCenterPanel(): JComponent {
                        val panel = JPanel(BorderLayout(0, 6))
                        panel.add(searchField, BorderLayout.NORTH)
                        panel.add(JBScrollPane(list).apply { preferredSize = Dimension(560, 340) }, BorderLayout.CENTER)
                        return panel
                    }
                }
                if (!dialog.showAndGet()) {
                    future.complete(null)
                    return@invokeLater
                }
                if (canPickMany) {
                    val selectedIndices = items.filter { it.checked }.map { it.index }
                    future.complete(selectedIndices)
                } else {
                    future.complete(list.selectedValue?.index)
                }
            } catch (ex: Exception) {
                future.completeExceptionally(ex)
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
        val filtersObj = if (params?.has("filters") == true && params.get("filters").isJsonObject) {
            params.getAsJsonObject("filters")
        } else {
            null
        }

        invokeLater(future) {
            try {
                var descriptor = FileChooserDescriptor(canSelectFiles, canSelectFolders, false, false, false, canSelectMany)
                descriptor.title = title
                if (canSelectFiles && !canSelectFolders && filtersObj != null) {
                    val allowedExts = mutableSetOf<String>()
                    var hasWildcard = false
                    for ((_, value) in filtersObj.entrySet()) {
                        if (!value.isJsonArray) continue
                        for (extEl in value.asJsonArray) {
                            val ext = extEl.asString.trim().lowercase().removePrefix("*.")
                            if (ext == "*" || ext.isEmpty()) {
                                hasWildcard = true
                            } else {
                                allowedExts.add(ext.removePrefix("."))
                            }
                        }
                    }
                    if (!hasWildcard && allowedExts.isNotEmpty()) {
                        descriptor = descriptor.withFileFilter { file ->
                            file.isDirectory || allowedExts.contains(file.extension?.lowercase())
                        }
                    }
                }
                val initial = if (defaultPath.isNotBlank()) {
                    LocalFileSystem.getInstance().findFileByIoFile(File(defaultPath))
                } else {
                    project.basePath?.let { LocalFileSystem.getInstance().findFileByIoFile(File(it)) }
                }
                val chosen = FileChooser.chooseFiles(descriptor, project, initial)
                future.complete(if (chosen.isEmpty()) null else chosen.map { it.path })
            } catch (ex: Exception) {
                future.completeExceptionally(ex)
            }
        }
        return future
    }

    private fun handleShowSaveDialog(params: JsonObject?): CompletableFuture<Any?> {
        val future = CompletableFuture<Any?>()
        val title = params?.get("title")?.asString?.ifBlank { "Save" } ?: "Save"
        val defaultPath = params?.get("defaultUri")?.asString.orEmpty()

        invokeLater(future) {
            try {
                val extensions = params?.getAsJsonObject("filters")?.entrySet().orEmpty()
                    .flatMap { it.value.asJsonArray.map { ext -> ext.asString.removePrefix("*.") } }
                    .filter { it.matches(Regex("[a-zA-Z0-9]+")) }.distinct()
                val descriptor = FileSaverDescriptor(title, "")
                if (extensions.isNotEmpty()) descriptor.withExtensionFilter(title, *extensions.toTypedArray())
                val wrapper = FileChooserFactory.getInstance().createSaveFileDialog(descriptor, project)
                val baseFile = if (defaultPath.isNotBlank()) File(defaultPath) else null
                val baseDir = baseFile?.parentFile?.let { LocalFileSystem.getInstance().findFileByIoFile(it) }
                val result = wrapper.save(baseDir, baseFile?.name ?: "export." + (extensions.firstOrNull() ?: "csv"))
                future.complete(result?.file?.absolutePath)
            } catch (ex: Exception) {
                future.completeExceptionally(ex)
            }
        }
        return future
    }

    private fun handleOpenTextDocument(params: JsonObject?): CompletableFuture<Any?> {
        val path = params?.get("path")?.asString ?: return CompletableFuture.completedFuture(null)
        val line = params.get("line")?.asInt ?: 0
        val col = params.get("character")?.asInt ?: 0
        val future = CompletableFuture<Any?>()
        invokeLater(future) {
            try {
                val vf = LocalFileSystem.getInstance().findFileByIoFile(File(path))
                if (vf != null) {
                    OpenFileDescriptor(project, vf, line.coerceAtLeast(0), col.coerceAtLeast(0)).navigate(true)
                }
                future.complete(null)
            } catch (ex: Exception) {
                future.completeExceptionally(ex)
            }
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

    private fun handleSaveWorkspaceDocuments(params: JsonObject?): CompletableFuture<Any?> {
        val future = CompletableFuture<Any?>()
        invokeLater(future) {
            try {
                val requested = params?.get("root")?.asString.orEmpty()
                val root = project.basePath?.let { File(it).toPath().toRealPath() }
                if (root == null || requested.isBlank() || File(requested).toPath().toRealPath() != root) {
                    future.complete(false)
                    return@invokeLater
                }
                val manager = FileDocumentManager.getInstance()
                val skipUntitled = params?.get("skipUntitled")?.asBoolean == true
                var skippedUntitled = 0
                val documents = manager.unsavedDocuments.filter { document ->
                    val file = manager.getFile(document)
                    if (file == null) {
                        if (!skipUntitled) error("Save untitled documents before building")
                        skippedUntitled++
                        return@filter false
                    }
                    file.isInLocalFileSystem && file.toNioPath().toRealPath().startsWith(root)
                }
                documents.forEach { manager.saveDocument(it) }
                if (documents.any { manager.isDocumentUnsaved(it) }) {
                    future.complete(false)
                } else {
                    future.complete(mapOf("savedDocuments" to documents.size, "skippedUntitled" to skippedUntitled))
                }
            } catch (ex: Exception) {
                future.completeExceptionally(ex)
            }
        }
        return future
    }

    private fun handleSaveAll(): CompletableFuture<Any?> {
        val future = CompletableFuture<Any?>()
        invokeLater(future) {
            try {
                val manager = FileDocumentManager.getInstance()
                manager.saveAllDocuments()
                future.complete(manager.unsavedDocuments.isEmpty())
            } catch (ex: Exception) {
                future.completeExceptionally(ex)
            }
        }
        return future
    }

    private fun handleExecuteCommand(params: JsonObject?): CompletableFuture<Any?> {
        val future = CompletableFuture<Any?>()
        val command = params?.get("command")?.asString.orEmpty()
        val args = if (params?.has("args") == true && params.get("args").isJsonArray) {
            params.getAsJsonArray("args")
        } else {
            null
        }
        invokeLater(future) {
            try {
                when (command) {
                    "workbench.action.openSettings" -> {
                        ShowSettingsUtil.getInstance().showSettingsDialog(project, "EmberProbe")
                        future.complete(true)
                    }
                    "revealFileInOS" -> {
                        val firstArg = args?.firstOrNull()
                        val targetPath = when {
                            firstArg == null || firstArg.isJsonNull -> null
                            firstArg.isJsonPrimitive && firstArg.asJsonPrimitive.isString -> firstArg.asString
                            firstArg.isJsonObject -> {
                                val obj = firstArg.asJsonObject
                                obj.get("fsPath")?.takeIf { !it.isJsonNull }?.asString
                                    ?: obj.get("path")?.takeIf { !it.isJsonNull }?.asString
                            }
                            else -> null
                        }
                        if (!targetPath.isNullOrBlank()) {
                            RevealFileAction.openFile(File(targetPath))
                            future.complete(true)
                        } else {
                            future.complete(null)
                        }
                    }
                    else -> future.complete(null)
                }
            } catch (ex: Exception) {
                future.completeExceptionally(ex)
            }
        }
        return future
    }
}
