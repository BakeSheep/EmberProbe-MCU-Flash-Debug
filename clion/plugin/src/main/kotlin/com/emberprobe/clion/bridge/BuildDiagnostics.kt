package com.emberprobe.clion.bridge

import com.intellij.execution.executors.DefaultRunExecutor
import com.intellij.execution.filters.TextConsoleBuilderFactory
import com.intellij.execution.ui.ConsoleViewContentType
import com.intellij.execution.ui.RunContentDescriptor
import com.intellij.execution.ui.RunContentManager
import com.intellij.openapi.fileEditor.OpenFileDescriptor
import com.intellij.openapi.project.Project
import com.intellij.openapi.vfs.LocalFileSystem
import java.io.File

internal data class BuildLocation(val file: File, val line: Int, val column: Int)

private val diagnostic = Regex("""^(.+?):([1-9]\d*)(?::([1-9]\d*))?:\s""")
private val ansi = Regex("""\x1B\[[0-9;]*[mK]""")

internal fun buildLocation(text: String, dir: File, root: File): BuildLocation? {
    val match = diagnostic.find(text) ?: return null
    val line = match.groupValues[2].toIntOrNull() ?: return null
    val column = (match.groups[3]?.value ?: "1").toIntOrNull() ?: return null
    val file = runCatching { dir.resolve(match.groupValues[1]).canonicalFile }.getOrNull() ?: return null
    if (!file.toPath().startsWith(root.toPath()) || !file.isFile) return null
    return BuildLocation(file, line - 1, column - 1)
}

internal class BuildDiagnostics(output: String, dir: File, root: File) {
    // Resolve paths on the build worker before handing the result to the EDT.
    private val lines = ansi.replace(output, "").lines().takeLast(500).map {
        it to buildLocation(it, dir, root)
    }

    fun show(project: Project, target: String, status: String) {
        val console = TextConsoleBuilderFactory.getInstance().createBuilder(project).console
        console.print("$target — $status\n", ConsoleViewContentType.ERROR_OUTPUT)
        for ((text, location) in lines) {
            if (location == null) {
                console.print("$text\n", ConsoleViewContentType.NORMAL_OUTPUT)
            } else {
                console.printHyperlink(text) {
                    val file = LocalFileSystem.getInstance().findFileByIoFile(location.file)
                    if (file != null) OpenFileDescriptor(project, file, location.line, location.column).navigate(true)
                }
                console.print("\n", ConsoleViewContentType.NORMAL_OUTPUT)
            }
        }
        val tab = RunContentDescriptor(console, null, console.component, "EmberProbe Build")
        RunContentManager.getInstance(project).showRunContent(DefaultRunExecutor.getRunExecutorInstance(), tab)
    }
}
