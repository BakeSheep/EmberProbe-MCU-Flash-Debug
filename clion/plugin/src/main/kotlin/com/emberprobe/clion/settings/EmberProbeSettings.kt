package com.emberprobe.clion.settings

import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.components.PersistentStateComponent
import com.intellij.openapi.components.Service
import com.intellij.openapi.components.State
import com.intellij.openapi.components.Storage

@Service(Service.Level.APP)
@State(
    name = "EmberProbeSettings",
    storages = [Storage("emberprobe.xml")]
)
class EmberProbeSettings : PersistentStateComponent<EmberProbeSettings.State> {

    data class State(
        var nodePath: String = "",
        var customRuntimeDir: String = "",
        var preferClionCmakeBuild: Boolean = true,
        var language: String = "auto"
    )

    private var state = State()

    override fun getState(): State = state

    override fun loadState(state: State) {
        this.state = state
    }

    var nodePath: String
        get() = state.nodePath
        set(value) {
            state.nodePath = value.trim()
        }

    var customRuntimeDir: String
        get() = state.customRuntimeDir
        set(value) {
            state.customRuntimeDir = value.trim()
        }

    var preferClionCmakeBuild: Boolean
        get() = state.preferClionCmakeBuild
        set(value) {
            state.preferClionCmakeBuild = value
        }

    var language: String
        get() = state.language
        set(value) {
            state.language = value.trim().ifEmpty { "auto" }
        }

    companion object {
        fun getInstance(): EmberProbeSettings =
            ApplicationManager.getApplication().getService(EmberProbeSettings::class.java)
    }
}
