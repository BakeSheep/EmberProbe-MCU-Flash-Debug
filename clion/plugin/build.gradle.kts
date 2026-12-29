import groovy.json.JsonSlurper

plugins {
    id("java")
    id("org.jetbrains.kotlin.jvm") version "2.4.20"
    id("org.jetbrains.intellij.platform") version "2.20.1"
}

group = providers.gradleProperty("pluginGroup").get()
val repoRoot = rootProject.projectDir.parentFile.parentFile
val manifest = JsonSlurper().parse(File(repoRoot, "package.json")) as Map<*, *>
val productVersion = manifest["version"] as String
version = productVersion

repositories {
    mavenCentral {
        content {
            excludeGroup("bundledModule")
            excludeGroup("bundledPlugin")
            excludeGroup("localIde")
        }
    }
    intellijPlatform {
        defaultRepositories()
    }
}

kotlin {
    jvmToolchain(25)
    compilerOptions.jvmDefault.set(org.jetbrains.kotlin.gradle.dsl.JvmDefaultMode.NO_COMPATIBILITY)
}

dependencies {
    val clionVersion = providers.gradleProperty("clionVersion").get()
    val localIdePath = providers.gradleProperty("localIdePath").orNull
        ?: providers.environmentVariable("CLION_HOME").orNull

    intellijPlatform {
        if (!localIdePath.isNullOrBlank()) {
            local(localIdePath)
        } else {
            clion(clionVersion)
        }
        bundledPlugin("com.intellij.clion")
        bundledPlugin("com.intellij.modules.jcef")
        bundledModule("intellij.platform.debugger")
        bundledModule("intellij.platform.debugger.impl")
    }

    testImplementation("org.junit.jupiter:junit-jupiter:5.12.2")
    testRuntimeOnly("org.junit.platform:junit-platform-launcher")
}

intellijPlatform {
    buildSearchableOptions = false
    pluginVerification {
        ides { current() }
    }
    pluginConfiguration {
        id = "com.bakesheep.emberprobe"
        name = "EmberProbe - MCU Flash & Debug"
        version = productVersion
        ideaVersion {
            sinceBuild = providers.gradleProperty("pluginSinceBuild").get()
            untilBuild = provider { null }
        }
    }
    publishing {
        token = providers.environmentVariable("JETBRAINS_MARKETPLACE_TOKEN")
    }
}

val stagedRuntimeDir = layout.buildDirectory.dir("emberprobe-runtime")

val stageEmberProbeRuntime by tasks.registering(Sync::class) {
    description = "Stage EmberProbe Node.js Sidecar host and built assets into emberprobe-runtime"
    into(stagedRuntimeDir)

    val bundles = listOf(
        "extension.js", "debugAdapter.js", "mcp-server.js", "samplingWorker.js", "chartHistoryWorker.js",
        "fftComputeWorker.js", "svdWorker.js", "elfWorker.js", "rttPanelXterm.js", "rttPanelXterm.css",
        "buildInfo.json"
    )
    inputs.property("productVersion", productVersion)
    doFirst {
        for (name in bundles) {
            check(File(repoRoot, "dist/$name").isFile) { "Missing dist/$name. Run npm run bundle first." }
        }
        val info = JsonSlurper().parse(File(repoRoot, "dist/buildInfo.json")) as Map<*, *>
        check(info["version"] == productVersion) { "Bundle and plugin versions differ" }
    }
    from(repoRoot) {
        include("package.json", "LICENSE", "THIRD_PARTY_NOTICES.md", "media/**", "src/webview/**")
        include("src/samplingClock.js", "clion/host/*.js", "dist/sampling-timer/**")
        include(bundles.map { "dist/$it" })
        include("resources/elf-wasm/**", "resources/openocd-*.tar.gz", "resources/openocd-targets-manifest.json")
        include("resources/deployment.schema.json")
        include("resources/openocd-targets/**", "resources/xrdap/**", "resources/probe-rs-targets/**")
        include("resources/probe-rs/**", "resources/driver-helper/win32-x64/**")
        include("native/vendor/libwdi/COPYING*", "native/openocd/emberprobe-openocd-source.tar.gz")
    }
}

tasks {
    test {
        useJUnitPlatform()
    }
    buildPlugin {
        filesMatching("**/emberprobe-probe-rs") {
            permissions { unix("755") }
        }
    }
    prepareSandbox {
        dependsOn(stageEmberProbeRuntime)
        from(stagedRuntimeDir) {
            into("${intellijPlatform.projectName.get()}/emberprobe-runtime")
        }
    }
    publishPlugin {
        val archiveOverride = providers.gradleProperty("publishArchiveFile").orNull
        if (!archiveOverride.isNullOrBlank()) {
            setDependsOn(emptyList<Any>())
            archiveFiles.setFrom(file(archiveOverride))
        }
    }
}
