package com.emberprobe.clion.ui

import com.emberprobe.clion.host.EmberProbeHostService
import com.intellij.ide.BrowserUtil
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationManager
import com.intellij.ui.components.JBLabel
import com.intellij.ui.jcef.JBCefApp
import com.intellij.ui.jcef.JBCefBrowser
import org.cef.browser.CefBrowser
import org.cef.browser.CefFrame
import org.cef.handler.CefRequestHandlerAdapter
import org.cef.network.CefRequest
import java.awt.BorderLayout
import java.awt.event.HierarchyEvent
import java.awt.event.HierarchyListener
import javax.swing.JComponent
import javax.swing.JPanel
import javax.swing.SwingConstants

class EmberProbeBrowserView(initialMessage: String = "Starting EmberProbe...") : Disposable {

    private val container = JPanel(BorderLayout())
    private var browser: JBCefBrowser? = null
    private val statusLabel = JBLabel(initialMessage, SwingConstants.CENTER)
    private var currentUrl: String? = null

    init {
        if (JBCefApp.isSupported()) {
            val jbCef = JBCefBrowser()
            jbCef.jbCefClient.addRequestHandler(object : CefRequestHandlerAdapter() {
                override fun onBeforeBrowse(
                    cefBrowser: CefBrowser?,
                    frame: CefFrame?,
                    request: CefRequest?,
                    userGesture: Boolean,
                    isRedirect: Boolean
                ): Boolean {
                    val url = request?.url ?: return false
                    if (userGesture && (url.startsWith("https://") || url.startsWith("http://")) && !url.startsWith("http://127.0.0.1:")) {
                        BrowserUtil.browse(url)
                        return true
                    }
                    return false
                }
            }, jbCef.cefBrowser)
            browser = jbCef
            container.add(jbCef.component, BorderLayout.CENTER)
            displayStatus(initialMessage)
        } else {
            statusLabel.text = "JCEF is not available in this IDE runtime. EmberProbe views require JCEF."
            container.add(statusLabel, BorderLayout.CENTER)
        }
    }

    val component: JComponent
        get() = container

    fun loadUrl(url: String) {
        if (currentUrl == url) return
        currentUrl = url
        browser?.loadURL(url)
    }

    fun reload() {
        ApplicationManager.getApplication().invokeLater {
            if (currentUrl != null) browser?.cefBrowser?.reloadIgnoreCache()
        }
    }

    fun connect(host: EmberProbeHostService, viewId: String): Disposable {
        fun reportVisibility() {
            if (host.isRunning()) {
                host.sendNotification("host.viewVisibility", mapOf("viewId" to viewId, "visible" to container.isShowing))
            }
        }
        val visibility = HierarchyListener { event ->
            if (event.changeFlags and HierarchyEvent.SHOWING_CHANGED.toLong() != 0L) reportVisibility()
        }
        container.addHierarchyListener(visibility)
        val ready = host.onReady { info ->
            ApplicationManager.getApplication().invokeLater {
                if (info === host.readyInfo && browser != null) {
                    reportVisibility()
                    loadUrl(if (viewId == "emberprobe.rttTerminal") info.rttUrl else info.sidebarUrl)
                }
            }
        }
        val reload = host.onNotification("ui.reloadView") { params ->
            if (params?.get("viewId")?.asString == viewId) reload()
        }
        val stopped = host.onStopped {
            ApplicationManager.getApplication().invokeLater {
                if (host.readyInfo == null) displayStatus(host.lastError ?: "Restarting EmberProbe…")
            }
        }
        host.ensureStarted().whenComplete { _, error ->
            if (error != null) ApplicationManager.getApplication().invokeLater {
                if (host.readyInfo == null) {
                    displayStatus(error.cause?.message ?: error.message ?: "EmberProbe did not start. Restart the Sidecar.")
                }
            }
        }
        return Disposable {
            container.removeHierarchyListener(visibility)
            if (host.isRunning()) host.sendNotification("host.viewVisibility", mapOf("viewId" to viewId, "visible" to false))
            ready.dispose()
            reload.dispose()
            stopped.dispose()
            dispose()
        }
    }

    private fun displayStatus(message: String) {
        currentUrl = null
        browser?.loadHTML(
            """<!doctype html><html><head><meta name="color-scheme" content="light dark"></head>
                <body style="font-family:sans-serif;padding:16px;overflow-wrap:anywhere;">${escapeHtml(message)}</body></html>"""
        )
    }

    override fun dispose() {
        browser?.dispose()
        browser = null
    }

    private fun escapeHtml(text: String): String =
        text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
}
