package com.emberprobe.clion.ui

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
        } else {
            statusLabel.text = "JCEF is not available in this IDE runtime. EmberProbe views require JCEF."
            container.add(statusLabel, BorderLayout.CENTER)
        }
    }

    val component: JComponent
        get() = container

    fun loadUrl(url: String) {
        currentUrl = url
        ApplicationManager.getApplication().invokeLater {
            browser?.loadURL(url)
        }
    }

    fun reload() {
        val url = currentUrl ?: return
        ApplicationManager.getApplication().invokeLater {
            val b = browser
            if (b != null) {
                b.cefBrowser.reloadIgnoreCache()
            } else {
                statusLabel.text = "Reload requested: $url"
            }
        }
    }

    fun showStatus(message: String) {
        ApplicationManager.getApplication().invokeLater {
            if (browser == null) {
                statusLabel.text = message
            } else {
                browser?.loadHTML(
                    """<!doctype html><html><body style="font-family:sans-serif;padding:16px;color:#888;">${escapeHtml(message)}</body></html>"""
                )
            }
        }
    }

    override fun dispose() {
        browser?.dispose()
        browser = null
    }

    private fun escapeHtml(text: String): String =
        text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
}
