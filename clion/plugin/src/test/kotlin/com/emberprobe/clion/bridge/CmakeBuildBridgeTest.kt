package com.emberprobe.clion.bridge

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.io.File
import java.util.concurrent.TimeUnit

class CmakeBuildBridgeTest {
    @Test
    fun waitsForSelectedOutputAndRejectsUnknownTargets(@TempDir dir: File) {
        File(dir, "CMakeLists.txt").writeText("""
            cmake_minimum_required(VERSION 3.20)
            project(firmware NONE)
            add_custom_command(OUTPUT bin/app.elf
                COMMAND cmake -E make_directory bin
                COMMAND cmake -E touch bin/app.elf)
            add_custom_target(firmware DEPENDS bin/app.elf)
        """.trimIndent())
        val configure = ProcessBuilder("cmake", "-G", "Ninja", "-S", ".", "-B", "release")
            .directory(dir).inheritIO().start()
        assertTrue(configure.waitFor(30, TimeUnit.SECONDS))
        assertEquals(0, configure.exitValue())
        val build = File(dir, "release")
        assertEquals(0, runBuild(build, "bin/app.elf") { false })
        assertTrue(File(build, "bin/app.elf").isFile)
        File(build, "other.elf").writeText("stale")
        var failure = ""
        assertNotEquals(0, runBuild(build, "other.elf", onFailure = { failure = it }) { false })
        assertTrue(failure.contains("other.elf"))
        var checks = 0
        assertNull(runBuild(build, "bin/app.elf") { ++checks > 1 })
        var clock = 0L
        assertThrows(IllegalStateException::class.java) {
            runBuild(build, "bin/app.elf", nanoTime = { clock.also { clock += TimeUnit.MINUTES.toNanos(11) } }) { false }
        }
    }
}
