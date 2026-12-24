package com.emberprobe.clion.host

import com.google.gson.JsonObject
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class SidecarProtocolTest {

    @Test
    fun preservesExplicitCancellationInResponses() {
        val encoded = SidecarProtocol.encodeResponse(com.google.gson.JsonPrimitive(3), mapOf("exitCode" to null))
        val response = SidecarProtocol.parseLine(encoded) as SidecarProtocol.IncomingMessage.Response
        assertTrue(response.result!!.asJsonObject.get("exitCode").isJsonNull)
    }

    @Test
    fun parsesResponseNotificationAndRequest() {
        val resp = SidecarProtocol.parseLine("""{"jsonrpc":"2.0","id":7,"result":{"ok":true}}""")
        assertTrue(resp is SidecarProtocol.IncomingMessage.Response)
        resp as SidecarProtocol.IncomingMessage.Response
        assertEquals(7L, resp.id)
        assertNull(resp.error)
        assertEquals(true, resp.result?.asJsonObject?.get("ok")?.asBoolean)

        val errResp = SidecarProtocol.parseLine("""{"jsonrpc":"2.0","id":8,"error":{"code":-32001,"message":"boom"}}""")
        assertTrue(errResp is SidecarProtocol.IncomingMessage.Response)
        assertEquals("boom", (errResp as SidecarProtocol.IncomingMessage.Response).error?.message)

        val notif = SidecarProtocol.parseLine("""{"jsonrpc":"2.0","method":"host.ready","params":{"port":1234}}""")
        assertTrue(notif is SidecarProtocol.IncomingMessage.Notification)
        assertEquals("host.ready", (notif as SidecarProtocol.IncomingMessage.Notification).method)

        val req = SidecarProtocol.parseLine("""{"jsonrpc":"2.0","id":11,"method":"ui.showInputBox","params":{"title":"Name"}}""")
        assertTrue(req is SidecarProtocol.IncomingMessage.Request)
        assertEquals("ui.showInputBox", (req as SidecarProtocol.IncomingMessage.Request).method)
    }

    @Test
    fun parsesReadyInfo() {
        val params = JsonObject().apply {
            addProperty("port", 43210)
            addProperty("token", "abc")
            addProperty("origin", "http://127.0.0.1:43210")
            addProperty("sidebarUrl", "http://127.0.0.1:43210/views/main?token=abc")
            addProperty("rttUrl", "http://127.0.0.1:43210/views/rtt?token=abc")
            addProperty("version", "0.9.6")
        }
        val info = SidecarProtocol.parseReadyInfo(params)
        assertNotNull(info)
        assertEquals(43210, info?.port)
        assertEquals("0.9.6", info?.version)
    }

    @Test
    fun ignoresInvalidJson() {
        assertNull(SidecarProtocol.parseLine(""))
        assertNull(SidecarProtocol.parseLine("not-json"))
    }
}
