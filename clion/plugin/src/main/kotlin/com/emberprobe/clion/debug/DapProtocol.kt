package com.emberprobe.clion.debug

import com.google.gson.JsonElement
import com.google.gson.JsonObject

object DapProtocol {

    data class ThreadInfo(val id: Int, val name: String)

    data class SourceInfo(val name: String?, val path: String?)

    data class StackFrameInfo(
        val id: Int,
        val name: String,
        val source: SourceInfo?,
        val line: Int,
        val column: Int
    )

    data class ScopeInfo(
        val name: String,
        val variablesReference: Int,
        val expensive: Boolean = false
    )

    data class VariableInfo(
        val name: String,
        val value: String,
        val type: String?,
        val variablesReference: Int
    )

    data class EvaluateResult(
        val result: String,
        val type: String?,
        val variablesReference: Int
    )

    fun parseThreads(body: JsonElement?): List<ThreadInfo> {
        val arr = body?.asJsonObject?.getAsJsonArray("threads") ?: return emptyList()
        return arr.mapNotNull { el ->
            val obj = el.asJsonObject
            val id = obj.get("id")?.asInt ?: return@mapNotNull null
            val name = obj.get("name")?.asString ?: "Thread #$id"
            ThreadInfo(id, name)
        }
    }

    fun parseStackFrames(body: JsonElement?): List<StackFrameInfo> {
        val arr = body?.asJsonObject?.getAsJsonArray("stackFrames") ?: return emptyList()
        return arr.mapNotNull { el ->
            val obj = el.asJsonObject
            val id = obj.get("id")?.asInt ?: return@mapNotNull null
            val name = obj.get("name")?.asString ?: "<frame>"
            val sourceObj = obj.get("source")?.takeIf { it.isJsonObject }?.asJsonObject
            val source = sourceObj?.let {
                SourceInfo(it.get("name")?.asString, it.get("path")?.asString)
            }
            StackFrameInfo(
                id = id,
                name = name,
                source = source,
                line = obj.get("line")?.asInt ?: 0,
                column = obj.get("column")?.asInt ?: 0
            )
        }
    }

    fun parseScopes(body: JsonElement?): List<ScopeInfo> {
        val arr = body?.asJsonObject?.getAsJsonArray("scopes") ?: return emptyList()
        return arr.mapNotNull { el ->
            val obj = el.asJsonObject
            val name = obj.get("name")?.asString ?: return@mapNotNull null
            val ref = obj.get("variablesReference")?.asInt ?: 0
            val expensive = obj.get("expensive")?.asBoolean ?: false
            ScopeInfo(name, ref, expensive)
        }
    }

    fun parseVariables(body: JsonElement?): List<VariableInfo> {
        val arr = body?.asJsonObject?.getAsJsonArray("variables") ?: return emptyList()
        return arr.mapNotNull { el ->
            val obj = el.asJsonObject
            val name = obj.get("name")?.asString ?: return@mapNotNull null
            val value = obj.get("value")?.asString.orEmpty()
            val type = obj.get("type")?.asString
            val ref = obj.get("variablesReference")?.asInt ?: 0
            VariableInfo(name, value, type, ref)
        }
    }

    fun parseEvaluate(body: JsonElement?): EvaluateResult? {
        val obj: JsonObject = body?.takeIf { it.isJsonObject }?.asJsonObject ?: return null
        val result = obj.get("result")?.asString.orEmpty()
        val type = obj.get("type")?.asString
        val ref = obj.get("variablesReference")?.asInt ?: 0
        return EvaluateResult(result, type, ref)
    }
}
