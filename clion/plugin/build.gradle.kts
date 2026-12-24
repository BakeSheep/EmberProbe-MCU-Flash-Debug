plugins {
    id("java")
    id("org.jetbrains.kotlin.jvm") version "2.4.20"
    id("org.jetbrains.intellij.platform") version "2.20.1"
}

group = providers.gradleProperty("pluginGroup").get()
version = providers.gradleProperty("pluginVersion").get()

repositories {
    mavenCentral()
    intellijPlatform {
        defaultRepositories()
    }
}

kotlin {
    jvmToolchain(25)
}

dependencies {
    val clionVersion = providers.gradleProperty("clionVersion").get()
    val useIdea = providers.gradleProperty("useIdeaCommunity").orNull?.toBoolean() == true
    val localIdePath = providers.gradleProperty("localIdePath").orNull
        ?: providers.environmentVariable("CLION_HOME").orNull

    intellijPlatform {
        if (!localIdePath.isNullOrBlank()) {
            local(localIdePath)
        } else if (useIdea) {
            intellijIdeaCommunity(clionVersion)
        } else {
            clion(clionVersion)
        }
        bundledPlugin("com.intellij.modules.jcef")
        bundledModule("intellij.platform.debugger")
        bundledModule("intellij.platform.debugger.impl")
    }

    testImplementation("org.junit.jupiter:junit-jupiter:5.12.2")
    testRuntimeOnly("org.junit.platform:junit-platform-launcher")
}

intellijPlatform {
    pluginConfiguration {
        id = "com.emberprobe.clion"
        name = "EmberProbe - MCU Flash & Debug"
        version = providers.gradleProperty("pluginVersion").get()
        ideaVersion {
            sinceBuild = providers.gradleProperty("pluginSinceBuild").get()
            untilBuild = provider { null }
        }
    }
}

tasks {
    test {
        useJUnitPlatform()
    }
    buildSearchableOptions {
        enabled = false
    }
}
