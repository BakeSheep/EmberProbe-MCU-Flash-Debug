package com.emberprobe.clion.ui

import com.emberprobe.clion.host.EmberProbeHostService
import com.intellij.ide.BrowserUtil
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.application.ModalityState
import com.intellij.ui.components.JBLabel
import com.intellij.ui.jcef.JBCefApp
import com.intellij.ui.jcef.JBCefBrowser
import com.intellij.ui.jcef.JBCefBrowserBuilder
import org.cef.browser.CefBrowser
import org.cef.browser.CefFrame
import org.cef.handler.CefLifeSpanHandlerAdapter
import org.cef.handler.CefRequestHandlerAdapter
import org.cef.network.CefRequest
import java.awt.BorderLayout
import java.awt.CardLayout
import java.awt.event.HierarchyEvent
import java.awt.event.HierarchyListener
import javax.swing.JComponent
import javax.swing.JPanel
import javax.swing.SwingConstants

class EmberProbeBrowserView(
    initialMessage: String = "Starting EmberProbe...",
    windowlessFrameRate: Int = DEFAULT_OSR_FPS,
    initialUrl: String? = null
) : Disposable {

    private val cardLayout = CardLayout()
    private val container = JPanel(cardLayout)
    private var browser: JBCefBrowser? = null
    private val statusLabel = JBLabel(formatStatusHtml(initialMessage), SwingConstants.CENTER)
    private val statusPanel = JPanel(BorderLayout()).apply {
        add(statusLabel, BorderLayout.CENTER)
    }
    private var currentUrl: String? = null

    init {
        container.add(statusPanel, CARD_STATUS)
        if (JBCefApp.isSupported()) {
            // CLion 2026.3 defaults JCEF OSR to 120 FPS; capping per-view OSR readback avoids
            // burning multiple CPU cores on GPU readbacks and Swing repaints during sampling.
            val builder = JBCefBrowserBuilder()
                .setWindowlessFramerate(windowlessFrameRate.coerceAtLeast(1))
            if (initialUrl != null) {
                builder.setUrl(initialUrl)
            }
            val jbCef = builder.build()
            jbCef.jbCefClient.addRequestHandler(object : CefRequestHandlerAdapter() {
                override fun onBeforeBrowse(
                    cefBrowser: CefBrowser?,
                    frame: CefFrame?,
                    request: CefRequest?,
                    userGesture: Boolean,
                    isRedirect: Boolean
                ): Boolean {
                    val url = request?.url ?: return false
                    if (userGesture && isExternalWebUrl(url)) {
                        BrowserUtil.browse(url)
                        return true
                    }
                    return false
                }
            }, jbCef.cefBrowser)
            jbCef.jbCefClient.addLifeSpanHandler(object : CefLifeSpanHandlerAdapter() {
                override fun onBeforePopup(
                    cefBrowser: CefBrowser?,
                    frame: CefFrame?,
                    targetUrl: String?,
                    targetFrameName: String?
                ): Boolean {
                    if (targetUrl != null && isExternalWebUrl(targetUrl)) {
                        BrowserUtil.browse(targetUrl)
                    }
                    return true
                }
            }, jbCef.cefBrowser)
            browser = jbCef
            container.add(jbCef.component, CARD_BROWSER)
            // Keep status messages on the Swing card instead of calling browser.loadHTML(...).
            // In out-of-process JCEF, a deferred loadHTML() flushed by onAfterCreated via
            // SwingUtilities.invokeLater can run after host.onReady calls loadURL(...) on the
            // EDT and permanently clobber the Sidecar view with the startup placeholder.
            if (initialUrl != null) {
                currentUrl = initialUrl
                cardLayout.show(container, CARD_BROWSER)
            } else {
                cardLayout.show(container, CARD_STATUS)
            }
        } else {
            statusLabel.text = formatStatusHtml("EmberProbe requires an IDE runtime with JCEF.")
            cardLayout.show(container, CARD_STATUS)
        }
    }

    val component: JComponent
        get() = container

    fun loadUrl(url: String) {
        val jbCef = browser ?: return
        cardLayout.show(container, CARD_BROWSER)
        container.revalidate()
        container.repaint()
        if (currentUrl == url) return
        currentUrl = url
        jbCef.loadURL(url)
    }

    fun reload() {
        ApplicationManager.getApplication().invokeLater({
            val url = currentUrl ?: return@invokeLater
            val jbCef = browser ?: return@invokeLater
            cardLayout.show(container, CARD_BROWSER)
            if (shouldReloadInPlace(jbCef.cefBrowser.url, url)) {
                jbCef.cefBrowser.reloadIgnoreCache()
            } else {
                jbCef.loadURL(url)
            }
        }, ModalityState.any())
    }

    fun trackVisibility(host: EmberProbeHostService, viewId: String): Disposable {
        fun reportVisibility() {
            val showing = container.isShowing
            browser?.cefBrowser?.setWindowVisibility(showing)
            if (host.isRunning()) {
                host.sendNotification("host.viewVisibility", mapOf("viewId" to viewId, "visible" to showing))
            }
        }
        val visibility = HierarchyListener { event ->
            if (event.changeFlags and HierarchyEvent.SHOWING_CHANGED.toLong() != 0L) reportVisibility()
        }
        container.addHierarchyListener(visibility)
        if (container.isShowing) reportVisibility()
        return Disposable {
            container.removeHierarchyListener(visibility)
            browser?.cefBrowser?.setWindowVisibility(false)
            if (host.isRunning()) host.sendNotification("host.viewVisibility", mapOf("viewId" to viewId, "visible" to false))
        }
    }

    fun connect(host: EmberProbeHostService, viewId: String): Disposable {
        val visibility = trackVisibility(host, viewId)
        val ready = host.onReady { info ->
            ApplicationManager.getApplication().invokeLater({
                if (info === host.readyInfo && browser != null) {
                    if (host.isRunning()) {
                        host.sendNotification("host.viewVisibility", mapOf("viewId" to viewId, "visible" to container.isShowing))
                    }
                    loadUrl(if (viewId == "emberprobe.rttTerminal") info.rttUrl else info.sidebarUrl)
                }
            }, ModalityState.any())
        }
        val reload = host.onNotification("ui.reloadView") { params ->
            if (params?.get("viewId")?.asString == viewId) reload()
        }
        val stopped = host.onStopped {
            ApplicationManager.getApplication().invokeLater({
                if (host.readyInfo == null) displayStatus(host.lastError ?: "Restarting EmberProbe…")
            }, ModalityState.any())
        }
        host.ensureStarted().whenComplete { _, error ->
            if (error != null) ApplicationManager.getApplication().invokeLater({
                if (host.readyInfo == null) {
                    displayStatus(error.cause?.message ?: error.message ?: "EmberProbe did not start. Restart the Sidecar.")
                }
            }, ModalityState.any())
        }
        return Disposable {
            visibility.dispose()
            ready.dispose()
            reload.dispose()
            stopped.dispose()
            dispose()
        }
    }

    private fun displayStatus(message: String) {
        currentUrl = null
        statusLabel.text = formatStatusHtml(message)
        cardLayout.show(container, CARD_STATUS)
        container.revalidate()
        container.repaint()
    }

    override fun dispose() {
        browser?.dispose()
        browser = null
    }

    companion object {
        const val DEFAULT_OSR_FPS = 30
        const val LIVE_WATCH_OSR_FPS = 60
        private const val CARD_STATUS = "status"
        private const val CARD_BROWSER = "browser"

        internal fun escapeHtml(text: String): String =
            text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")

        internal fun formatStatusHtml(message: String): String =
            "<html><div style=\"padding:16px;text-align:center;\">${escapeHtml(message)}</div></html>"

        internal fun isExternalWebUrl(url: String): Boolean =
            (url.startsWith("https://") || url.startsWith("http://")) && !url.startsWith("http://127.0.0.1:")

        internal fun shouldReloadInPlace(browserUrl: String?, targetUrl: String): Boolean =
            browserUrl == targetUrl
    }
}
