package app.deskdo.android

import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import kotlin.concurrent.thread

/**
 * The full app (add, edit, reorder, delete) is the same PWA the browser uses, hosted in a WebView,
 * so there's one UI to maintain. The native sign-in token is exchanged for the PWA's cookie session
 * through /api/handoff, so you only sign in once.
 */
class MainActivity : Activity() {
    private lateinit var web: WebView

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val token = TokenStore.load(this)
        // SIGNED_OUT with a token: the server said it has expired (after 90 days). Sign in again here;
        // the web page's own sign-in form can't renew the token the home-screen widget uses.
        if (token == null || WidgetStore.status(this) == SyncStatus.SIGNED_OUT) {
            startActivity(Intent(this, LoginActivity::class.java))
            finish()
            return
        }
        val server = Prefs.serverUrl(this)
        val host = Uri.parse(server).host

        web = WebView(this).apply {
            setBackgroundColor(getColor(R.color.background))
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true // IndexedDB + localStorage for the offline outbox
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                    // Stay inside the app for our own pages; open anything else in the browser.
                    if (request.url.host == host) return false
                    try {
                        startActivity(
                            if (request.url.host == Mail.WEB_HOST) Mail.openIntent(this@MainActivity, request.url.toString())
                            else Intent(Intent.ACTION_VIEW, request.url),
                        )
                    } catch (e: Exception) {
                        Diag.recordError(this@MainActivity, "link", e) // no app can open it
                    }
                    return true
                }
            }
        }
        // The web app reports its list here whenever it changes (also when changes arrive live from
        // the laptop), so the home-screen widget updates instantly instead of on its next sync.
        web.addJavascriptInterface(WidgetBridge(applicationContext), "DeskDoAndroid")
        CookieManager.getInstance().setAcceptCookie(true)
        val root = FrameLayout(this).apply {
            setBackgroundColor(getColor(R.color.background))
            addView(web)
        }
        setContentView(root)
        root.padForSystemBars()

        if (savedInstanceState != null) {
            web.restoreState(savedInstanceState)
        } else {
            // Show the app right away (it renders from the phone's own storage), and hand the native
            // sign-in over to the page in the background. Never make the screen wait for the network:
            // the free server can take a minute to wake up.
            web.loadUrl("$server/")
            thread {
                val ok = try {
                    val cookies = CookieManager.getInstance()
                    val set = Api.handoffCookies(server, token, timeoutMs = 20_000, info = Diag.header(this, "handoff"))
                    set.forEach { cookies.setCookie(server, it) }
                    cookies.flush()
                    set.isNotEmpty()
                } catch (e: Exception) {
                    false // offline or server asleep: the page keeps retrying on its own
                }
                if (ok) runOnUiThread {
                    if (!isFinishing) web.evaluateJavascript("window.dispatchEvent(new Event('deskdo-session'))", null)
                }
            }
        }
    }

    override fun onResume() {
        super.onResume()
        if (!::web.isInitialized) return
        // Opening the app is what brings a frozen widget back (a phone that stopped the app leaves
        // the widget showing an old picture with dead buttons): redraw it now with fresh buttons,
        // restart the background refresh, and fetch the latest list.
        TodoWidgetProvider.refreshAll(this)
        RefreshAlarm.schedule(this)
        Sync.schedulePeriodic(this)
        Sync.runNow(this, trigger = "open")
        if (Diag.widgetCount(this) > 0) offerSetupOnce() else offerWidget()
    }

    /** Once per install, after the widget exists: the settings that keep it updating (see SetupActivity). */
    private fun offerSetupOnce() {
        val prefs = getSharedPreferences("deskdo_settings", Context.MODE_PRIVATE)
        if (prefs.getBoolean("setupShown", false)) return
        prefs.edit().putBoolean("setupShown", true).apply()
        startActivity(Intent(this, SetupActivity::class.java))
    }

    /**
     * Some launchers (notably Xiaomi HyperOS) make widgets from apps installed outside the Play Store
     * hard to find in their picker. Android can add the widget directly: offer that until a widget
     * exists or the user says not to ask again.
     */
    private fun offerWidget() {
        val mgr = AppWidgetManager.getInstance(this)
        val provider = ComponentName(this, TodoWidgetProvider::class.java)
        val prefs = getSharedPreferences("deskdo_settings", Context.MODE_PRIVATE)
        if (prefs.getBoolean("widgetOfferDismissed", false) || offerShown) return
        if (!mgr.isRequestPinAppWidgetSupported) return
        offerShown = true
        AlertDialog.Builder(this)
            .setTitle(R.string.widget_offer_title)
            .setMessage(R.string.widget_offer_message)
            .setPositiveButton(R.string.widget_offer_add) { _, _ -> mgr.requestPinAppWidget(provider, null, null) }
            .setNegativeButton(R.string.widget_offer_later, null)
            .setNeutralButton(R.string.widget_offer_never) { _, _ -> prefs.edit().putBoolean("widgetOfferDismissed", true).apply() }
            .show()
    }

    private var offerShown = false

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        if (::web.isInitialized) web.saveState(outState)
    }

    override fun onPause() {
        super.onPause()
        if (::web.isInitialized) {
            CookieManager.getInstance().flush()
            // You probably just changed the list: update the home-screen widget now.
            Sync.runNow(this, trigger = "pause")
        }
    }

    override fun onDestroy() {
        // Stop the page (and its live connection) with the screen; otherwise it keeps running unseen
        // for as long as the process happens to live.
        if (::web.isInitialized) {
            (web.parent as? ViewGroup)?.removeView(web)
            web.destroy()
        }
        super.onDestroy()
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (::web.isInitialized && web.canGoBack()) web.goBack() else @Suppress("DEPRECATION") super.onBackPressed()
    }
}

/** Exposed to the page as window.DeskDoAndroid. Only our own pages load in this WebView. */
class WidgetBridge(private val ctx: Context) {
    @JavascriptInterface
    fun onItemsChanged(json: String) {
        try {
            if (json.length > 200_000) return
            if (WidgetStore.saveFromApp(ctx, json)) TodoWidgetProvider.refreshAll(ctx)
        } catch (e: Exception) {
            Diag.recordError(ctx, "bridge", e)
        }
    }
}
