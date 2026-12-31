import groovy.json.JsonSlurper
import org.jetbrains.intellij.platform.gradle.tasks.BuildPluginTask
import org.jetbrains.intellij.platform.gradle.tasks.BuildPluginVariantsTask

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
    // Target the 261 platform minimum. Gradle and the verifier can still run on JDK 25.
    jvmToolchain(21)
    compilerOptions.apiVersion.set(org.jetbrains.kotlin.gradle.dsl.KotlinVersion.KOTLIN_2_3)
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

// Keep the sandbox shared by variant builds free of host-specific binaries.
fun stageNative(target: String) = tasks.register<Sync>("stageNative_" + target.replace('-', '_')) {
    into(layout.buildDirectory.dir("native/$target"))
    from(repoRoot) {
        into("emberprobe-runtime")
        include("resources/probe-rs/$target/**")
        include("resources/openocd-$target.tar.gz")
        if (target != "darwin-arm64") {
            include("resources/xrdap/$target/**")
            include("dist/sampling-timer/node_modules/@koromix/koffi-$target/**")
        }
        if (target == "win32-x64") {
            include("resources/driver-helper/$target/**", "native/vendor/libwdi/COPYING-LGPL")
        }
    }
}

val windowsRuntime = stageNative("win32-x64")
val linuxRuntime = stageNative("linux-x64")
val macRuntime = stageNative("darwin-arm64")
val sourceUrl = "https://github.com/BakeSheep/EmberProbe-MCU-Flash-Debug/releases/download/" +
    "v$productVersion/emberprobe-openocd-source.tar.gz"

intellijPlatform {
    nativeVariants {
        enabled = true
        windows.x86_64.from(windowsRuntime)
        linux.x86_64.from(linuxRuntime)
        mac.arm64.from(macRuntime)
    }
    buildSearchableOptions = false
    pluginVerification {
        ides {
            current()
            providers.gradleProperty("additionalClionVersions").get().split(',').filter { it.isNotBlank() }.forEach {
                if (file(it).isDirectory) local(file(it)) else create("CL", it)
            }
        }
    }
    pluginConfiguration {
        id = "com.bakesheep.emberprobe"
        name = "EmberProbe - MCU Flash & Debug"
        version = productVersion
        changeNotes = """
            Windows x64, Linux x64 and macOS ARM64 include modified OpenOCD (GPLv3).
            <a href="$sourceUrl">Download the corresponding source for EmberProbe $productVersion</a> free of charge.
        """.trimIndent()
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
        include("src/samplingClock.js", "clion/host/*.js", "dist/sampling-timer/node_modules/koffi/**")
        include(bundles.map { "dist/$it" })
        include("resources/elf-wasm/**", "resources/openocd-targets-manifest.json")
        include("resources/deployment.schema.json")
        include("resources/openocd-targets/**", "resources/xrdap/*", "resources/probe-rs-targets/**")
        include("native/vendor/libwdi/COPYING") // GPLv3 text, also for OpenOCD
        include("native/openocd/*.patch", "native/openocd/build-lock.json", "native/openocd/README.md")
        include("native/openocd/build.sh", "native/openocd/build-darwin.sh", "native/openocd/prepare-build.js", "native/openocd/rebuild.sh")
    }
}

val supportedVariants = listOf("windows_x86_64", "linux_x86_64", "mac_arm64").map {
    tasks.named<BuildPluginTask>("buildPluginVariants_$it")
}

tasks {
    test {
        useJUnitPlatform()
    }
    // IntelliJ Platform Gradle Plugin 2.20.1 registers six variants even when only three have native files.
    named<BuildPluginVariantsTask>("buildPluginVariants") {
        setDependsOn(supportedVariants)
        archiveFiles.setFrom(supportedVariants.map { it.flatMap { task -> task.archiveFile } })
    }
    buildPlugin {
        // Keep the local development ZIP usable with the native files available here.
        from(windowsRuntime, linuxRuntime, macRuntime)
    }
    withType<BuildPluginTask>().configureEach {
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
