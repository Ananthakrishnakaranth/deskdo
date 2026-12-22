package app.deskdo.android

import android.content.Context
import android.content.Intent
import android.net.Uri
import org.json.JSONObject
import java.time.Instant

/** One of the newest emails, as sent by the server (sender, subject and date only). */
data class MailRow(val from: String, val subject: String, val at: Long, val unread: Boolean, val url: String)

/** What the widget shows above the tasks. `error`: why the newest check failed, "" if it didn't. */
data class MailInfo(val rows: List<MailRow>, val error: String)

object Mail {
    const val MAX_ROWS = 2

    /** Null when no Gmail account is connected. */
    fun parse(json: String?): MailInfo? {
        if (json == null) return null
        return try {
            val o = JSONObject(json)
            if (!o.getBoolean("connected")) return null
            val arr = o.getJSONArray("messages")
            MailInfo(
                rows = (0 until minOf(arr.length(), MAX_ROWS)).map {
                    val m = arr.getJSONObject(it)
                    MailRow(m.getString("from"), m.getString("subject"), Instant.parse(m.getString("date")).toEpochMilli(), m.getBoolean("unread"), m.getString("url"))
                },
                error = if (o.isNull("error")) "" else o.getString("error"),
            )
        } catch (e: Exception) {
            null
        }
    }

    /**
     * A server that just restarted may answer before it has read the inbox. Keep the emails we
     * already have in that case, instead of blanking the widget.
     */
    fun merge(old: String?, new: String): String {
        val n = JSONObject(new)
        if (old == null || !n.getBoolean("connected") || !n.isNull("checkedAt")) return new
        val o = JSONObject(old)
        if (o.optString("email") != n.optString("email")) return new
        return n.put("messages", o.getJSONArray("messages")).toString()
    }

    /** The Gmail app if it's installed (it can't be told which email to open), else the website. */
    fun openIntent(ctx: Context, url: String): Intent =
        (ctx.packageManager.getLaunchIntentForPackage(GMAIL_APP) ?: Intent(Intent.ACTION_VIEW, Uri.parse(url)))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)

    const val WEB_HOST = "mail.google.com"
    private const val GMAIL_APP = "com.google.android.gm"
}
