package com.emberprobe.clion.debug

import com.google.gson.JsonParser
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class DapClientTest {

    private fun recording(sent: MutableList<Map<String, Any?>>): DapTransportSender = { _, msg ->
        sent.add(msg)
        CompletableFuture.completedFuture(JsonParser.parseString("""{"ok":true}"""))
    }

    @Test
    fun passesFrameOffsetAndConditionalBreakpointArguments() {
        val sent = mutableListOf<Map<String, Any?>>()
        val client = DapClient("session", recording(sent))
        client.stackTrace(4, 50, 50)
        assertEquals(mapOf("threadId" to 4, "startFrame" to 50, "levels" to 50), sent.first()["arguments"])
        client.setBreakpoints("main.c", listOf(LineBreakpoint("main.c", 3, "i > 0")))
        assertEquals(
            mapOf("source" to mapOf("path" to "main.c"), "breakpoints" to listOf(mapOf("line" to 3, "condition" to "i > 0"))),
            sent.last()["arguments"]
        )
        client.close()
    }

    @Test
    fun staleSnapshotsAndClosedSessionsCannotBeUsed() {
        val sent = mutableListOf<Map<String, Any?>>()
        val client = DapClient("session", recording(sent))
        fun event(name: String) =
            client.handleIncoming(JsonParser.parseString("""{"type":"event","event":"$name"}""").asJsonObject)
        event("stopped")
        val before = client.snapshot()
        event("output")
        assertTrue(client.isCurrent(before))
        event("continued")
        assertFalse(client.isCurrent(before))
        event("stopped")
        val after = client.snapshot()
        event("stopped")
        assertFalse(client.isCurrent(after))
        val request = client.threads()
        client.close()
        assertTrue(request.isCompletedExceptionally)
        assertTrue(client.threads().isCompletedExceptionally)
        assertEquals(1, sent.size)
    }

    @Test
    fun rejectedExecutionRestoresOnlyTheOriginalStopWithFreshHandles() {
        for (event in listOf(null, "continued", "stopped", "terminated", "exited")) {
            val sent = mutableListOf<Map<String, Any?>>()
            val client = DapClient("session", recording(sent))
            fun emit(name: String) =
                client.handleIncoming(JsonParser.parseString("""{"type":"event","event":"$name"}""").asJsonObject)
            emit("stopped")
            val before = client.snapshot()
            val restored = mutableListOf<Int>()
            val result = client.control(before, { client.stepOut(1) }) { restored.add(it) }
            if (event != null) emit(event)
            client.handleIncoming(JsonParser.parseString(
                """{"type":"response","request_seq":1,"success":false,"message":"Outermost frame"}"""
            ).asJsonObject)
            assertTrue(result.isCompletedExceptionally)
            assertFalse(client.isCurrent(before))
            assertEquals(if (event == null) listOf(client.snapshot()) else emptyList<Int>(), restored)
            assertTrue(client.control(before, { client.next(1) }) { error("Stale control") }.isCompletedExceptionally)
            assertEquals(1, sent.size)
            client.close()
        }
    }

    @Test
    fun uncertainTransportFailureDoesNotInventAStop() {
        val client = DapClient("session", { _, _ -> CompletableFuture.failedFuture(java.util.concurrent.TimeoutException()) })
        var restored = false
        val result = client.control(client.snapshot(), { client.continueExec(1) }) { restored = true }
        assertTrue(result.isCompletedExceptionally)
        assertFalse(restored)
        client.close()
    }

    @Test
    fun failedTransportFailsImmediately() {
        val rejected = DapClient("gone", { _, _ ->
            CompletableFuture.completedFuture(JsonParser.parseString("""{"ok":false,"error":"Session lost"}"""))
        })
        val result = rejected.threads()
        assertTrue(result.isCompletedExceptionally)
        assertEquals("Session lost", assertThrows(ExecutionException::class.java) { result.get() }.cause?.message)
        val stopped = DapClient("closed", { _, _ -> CompletableFuture.failedFuture(IllegalStateException()) })
        assertTrue(stopped.threads().isCompletedExceptionally)
    }

    @Test
    fun matchesResponsesBySequenceAndDispatchesEvents() {
        val sent = mutableListOf<Map<String, Any?>>()
        lateinit var client: DapClient
        client = DapClient("sess-1", sendToAdapter = recording(sent))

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
        val client = DapClient("sess-2", sendToAdapter = recording(sent))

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
