package com.emberprobe.clion.debug

import com.google.gson.JsonParser
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.util.concurrent.ExecutionException

class DapClientTest {

    @Test
    fun matchesResponsesBySequenceAndDispatchesEvents() {
        val sent = mutableListOf<Map<String, Any?>>()
        lateinit var client: DapClient
        client = DapClient("sess-1", sendToAdapter = { _, msg -> sent.add(msg) })

        val events = mutableListOf<String>()
        client.onEvent { event, _ -> events.add(event) }

        val threadsFuture = client.threads()
        assertEquals(1, sent.size)
        val seq = sent[0]["seq"] as Int
        assertEquals("threads", sent[0]["command"])

        client.handleIncoming(
            JsonParser.parseString(
                """{"seq":1,"type":"response","request_seq":$seq,"success":true,"command":"threads","body":{"threads":[{"id":7,"name":"TaskLED"}]}}"""
            ).asJsonObject
        )
        val threads = threadsFuture.get()
        assertEquals(1, threads.size)
        assertEquals(7, threads[0].id)
        assertEquals("TaskLED", threads[0].name)

        client.handleIncoming(
            JsonParser.parseString("""{"seq":2,"type":"event","event":"stopped","body":{"threadId":7,"reason":"breakpoint"}}""").asJsonObject
        )
        assertEquals(listOf("stopped"), events)
    }

    @Test
    fun rejectsFailedDapResponsesAndParsesStackAndVariables() {
        val sent = mutableListOf<Map<String, Any?>>()
        val client = DapClient("sess-2", sendToAdapter = { _, msg -> sent.add(msg) })

        val evalFuture = client.evaluate("g_counter", frameId = 3)
        val seq = sent[0]["seq"] as Int
        client.handleIncoming(
            JsonParser.parseString(
                """{"seq":1,"type":"response","request_seq":$seq,"success":false,"command":"evaluate","message":"No symbol"}"""
            ).asJsonObject
        )
        val ex = try {
            evalFuture.get()
            null
        } catch (e: ExecutionException) {
            e
        }
        assertNotNull(ex)
        assertTrue(ex?.cause?.message?.contains("No symbol") == true)

        val frames = DapProtocol.parseStackFrames(
            JsonParser.parseString(
                """{"stackFrames":[{"id":1,"name":"main","source":{"name":"main.c","path":"src/main.c"},"line":42,"column":1}]}"""
            )
        )
        assertEquals(1, frames.size)
        assertEquals("main", frames[0].name)
        assertEquals(42, frames[0].line)

        val vars = DapProtocol.parseVariables(
            JsonParser.parseString(
                """{"variables":[{"name":"speed","value":"120","type":"int","variablesReference":0}]}"""
            )
        )
        assertEquals("speed", vars[0].name)
        assertEquals("120", vars[0].value)
    }
}
