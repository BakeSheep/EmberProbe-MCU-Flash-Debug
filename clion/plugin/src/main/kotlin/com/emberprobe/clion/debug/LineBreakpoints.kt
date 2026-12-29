package com.emberprobe.clion.debug

import java.util.IdentityHashMap

// CLion VFS URLs may use either file://C:/... or file:///C:/... on Windows.
internal fun localSourcePath(url: String): String? {
    if (!url.startsWith("file://")) return null
    val path = url.removePrefix("file://")
    return when {
        path.isBlank() -> null
        path.length >= 4 && path[0] == '/' && path[1].isLetter() && path[2] == ':' && path[3] == '/' -> path.drop(1)
        else -> path
    }
}

internal data class LineBreakpoint(val path: String, val line: Int, val condition: String? = null) {
    fun arguments(): Map<String, Any> = buildMap {
        put("line", line)
        if (!condition.isNullOrBlank()) put("condition", condition)
    }
}

// CLion reports edits on the same breakpoint object, including moves to another file.
// DAP replaces the whole list for a source. Always clear the previous location first.
internal class LineBreakpoints(private val send: (String, List<LineBreakpoint>) -> Unit) {
    private val locations = IdentityHashMap<Any, LineBreakpoint>()
    private var initialized = false
    private var muted = false

    @Synchronized
    fun update(key: Any, next: LineBreakpoint?) {
        val previous = if (next == null) locations.remove(key) else locations.put(key, next)
        if (!initialized || muted || previous == next) return
        if (previous != null && previous.path != next?.path) sync(previous.path)
        if (next != null) sync(next.path)
    }

    @Synchronized
    fun initialize() {
        initialized = true
        if (!muted) syncAll()
    }

    @Synchronized
    fun mute(value: Boolean) {
        if (muted == value) return
        muted = value
        if (initialized) syncAll()
    }

    private fun syncAll() = locations.values.map { it.path }.distinct().forEach(::sync)

    private fun sync(path: String) {
        val points = if (muted) emptyList() else locations.values
            .filter { it.path == path }.distinct().sortedWith(compareBy({ it.line }, { it.condition }))
        send(path, points)
    }
}
