package com.emberprobe.clion.bridge

import com.google.gson.JsonObject

internal class QuickPickEntry(item: JsonObject) {
    val index = item.get("index").asInt
    var checked = item.get("picked")?.asBoolean == true
    val alwaysShow = item.get("alwaysShow")?.asBoolean == true
    val label = item.get("label")?.asString.orEmpty().lowercase()
    val display = listOf("label", "description", "detail")
        .map { item.get(it)?.asString.orEmpty() }
        .filter { it.isNotBlank() }
        .joinToString("  —  ")
        .replace("$(chevron-down)", "▾")
        .replace("$(chevron-right)", "▸")
        .replace("$(blank)", "    ")
    private val searchText = display.lowercase()

    fun matches(query: String): Boolean = alwaysShow || searchText.contains(query)
    override fun toString(): String = display
}

// Keep source order and checkbox state. A pinned "Browse…" entry should
// not steal Enter from an actual search result.
internal fun List<QuickPickEntry>.preferredRow(query: String, activeIndex: Int): Int {
    if (isEmpty()) return -1
    if (query.isBlank()) {
        val active = indexOfFirst { it.index == activeIndex }
        return if (active >= 0) active else indexOfFirst { it.checked }.coerceAtLeast(0)
    }
    val exact = indexOfFirst { it.label == query }
    if (exact >= 0) return exact
    return indexOfFirst { !it.alwaysShow }.coerceAtLeast(0)
}
