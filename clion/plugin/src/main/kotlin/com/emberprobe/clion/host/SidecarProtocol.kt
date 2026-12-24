package com.emberprobe.clion.host

import com.google.gson.GsonBuilder
import com.google.gson.JsonElement
import com.google.gson.JsonObject
import com.google.gson.JsonParser

object SidecarProtocol {

    private val gson = GsonBuilder().serializeNulls().create()

    sealed class IncomingMessage {
        data class Response(
            val id: Long,
            val result: JsonElement?,
            val error: RpcError?
        ) : IncomingMessage()

        data class Request(
            val id: JsonElement,
            val method: String,
            val params: JsonObject?
        ) : IncomingMessage()

        data class Notification(
            val method: String,
            val params: JsonObject?
        ) : IncomingMessage()
    }

    data class RpcError(
        val code: Int,
        val message: String,
        val data: JsonElement? = null
    )

    data class ReadyInfo(
        val port: Int,
        val token: String,
        val origin: String,
        val sidebarUrl: String,
        val rttUrl: String,
        val version: String
    )

    fun encodeRequest(id: Long, method: String, params: Any? = null): String {
        val obj = JsonObject()
        obj.addProperty("jsonrpc", "2.0")
        obj.addProperty("id", id)
        obj.addProperty("method", method)
        if (params != null) obj.add("params", gson.toJsonTree(params))
        return gson.toJson(obj)
    }

    fun encodeNotification(method: String, params: Any? = null): String {
        val obj = JsonObject()
        obj.addProperty("jsonrpc", "2.0")
        obj.addProperty("method", method)
        if (params != null) obj.add("params", gson.toJsonTree(params))
        return gson.toJson(obj)
    }

    fun encodeResponse(id: JsonElement, result: Any?): String {
        val obj = JsonObject()
        obj.addProperty("jsonrpc", "2.0")
        obj.add("id", id)
        obj.add("result", if (result == null) com.google.gson.JsonNull.INSTANCE else gson.toJsonTree(result))
        return gson.toJson(obj)
    }

    fun encodeError(id: JsonElement, code: Int, message: String): String {
        val err = JsonObject()
        err.addProperty("code", code)
        err.addProperty("message", message)
        val obj = JsonObject()
        obj.addProperty("jsonrpc", "2.0")
        obj.add("id", id)
        obj.add("error", err)
        return gson.toJson(obj)
    }

    fun parseLine(line: String): IncomingMessage? {
        val trimmed = line.trim()
        if (trimmed.isEmpty()) return null
        val root = try {
            JsonParser.parseString(trimmed).asJsonObject
        } catch (_: Exception) {
            return null
        }

        val hasId = root.has("id") && !root.get("id").isJsonNull
        val method = if (root.has("method") && root.get("method").isJsonPrimitive) {
            root.get("method").asString
        } else {
            null
        }

        if (method == null && hasId) {
            val id = root.get("id").asLong
            val error = if (root.has("error") && root.get("error").isJsonObject) {
                val errObj = root.getAsJsonObject("error")
                RpcError(
                    code = errObj.get("code")?.asInt ?: -32000,
                    message = errObj.get("message")?.asString ?: "RPC error",
                    data = errObj.get("data")
                )
            } else {
                null
            }
            return IncomingMessage.Response(id, root.get("result"), error)
        }

        if (method != null) {
            val params = if (root.has("params") && root.get("params").isJsonObject) {
                root.getAsJsonObject("params")
            } else {
                null
            }
            return if (hasId) {
                IncomingMessage.Request(root.get("id"), method, params)
            } else {
                IncomingMessage.Notification(method, params)
            }
        }
        return null
    }

    fun parseReadyInfo(params: JsonObject?): ReadyInfo? {
        if (params == null) return null
        val port = params.get("port")?.asInt ?: return null
        val token = params.get("token")?.asString ?: return null
        val origin = params.get("origin")?.asString ?: return null
        val sidebarUrl = params.get("sidebarUrl")?.asString ?: return null
        val rttUrl = params.get("rttUrl")?.asString ?: return null
        val version = params.get("version")?.asString ?: "0.0.0"
        return ReadyInfo(port, token, origin, sidebarUrl, rttUrl, version)
    }
}
