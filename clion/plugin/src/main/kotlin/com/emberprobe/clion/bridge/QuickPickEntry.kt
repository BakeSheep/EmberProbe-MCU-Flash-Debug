package com.emberprobe.clion.bridge

import com.google.gson.JsonObject

internal class QuickPickEntry(item: JsonObject) {
    val index = item.get("index").asInt
    var checked = item.get("picked")?.asBoolean == true
    private val alwaysShow = item.get("alwaysShow")?.asBoolean == true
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
