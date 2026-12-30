package com.codexa.reader

import android.net.Uri
import android.webkit.WebView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import it.ortix.centro.CentroOrtix
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executors

/**
 * The `window.OrtixFeeder` message port of the Feeder page: shared folder and Launcher list.
 * Unlike a JavascriptInterface, which every page and frame can call, it exists only for the
 * main frame of the configured server. Create it while the activity is being constructed.
 */
class FeederBridge(private val activity: AppCompatActivity, private val server: () -> String?) {
    private class Request(val id: Int, val account: String, val reply: JavaScriptReplyProxy)

    private val worker = Executors.newSingleThreadExecutor()
    private val centro by lazy { CentroOrtix(activity) }
    private val store by lazy { FeederStore(activity) }
    private val local by lazy { FeederLocal(activity) }
    private var attached = false
    /** The article open on the native screen, whose pictures the page is asked for. */
    var wanted = 0L
    /** The page stored a newer copy, or a picture of the wanted article. */
    var onKept: () -> Unit = {}
    private var asking: Request? = null
    private var picking: Request? = null

    private val picker = activity.registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val request = picking ?: return@registerForActivityResult
        picking = null
        val tree = result.data?.data
        if (tree != null) {
            val flags = android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION or
                    android.content.Intent.FLAG_GRANT_WRITE_URI_PERMISSION
            try {
                activity.contentResolver.takePersistableUriPermission(tree, flags)
                store.setFolder(request.account, tree.toString())
            } catch (e: SecurityException) {
                // A provider that does not give lasting access: keep what there was.
            }
        }
        answerFolder(request)
    }

    /** Call before loading a page, and again when the server changes. */
    fun attach(webView: WebView) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return
        if (attached) WebViewCompat.removeWebMessageListener(webView, NAME)
        attached = false
        val origin = originOf(server()) ?: return
        try {
            WebViewCompat.addWebMessageListener(webView, NAME, setOf(origin)) { _, message, _, isMainFrame, reply ->
                if (isMainFrame) handle(message.data, reply)
            }
            attached = true
        } catch (e: IllegalArgumentException) {
            // An address that is not a valid origin rule: no folder, the rest works.
        }
    }

    /** Ortix's confirmation screen reports nothing: read again when it closes. */
    fun onResume() {
        val request = asking ?: return
        asking = null
        work(request) {
            val state = centro.stato()
            activity.runOnUiThread {
                useAssigned(request, state)
                answerFolder(request)
            }
        }
    }

    fun close() = worker.shutdown()

    /** Signed out, or another server: nothing of that account is shown any more. */
    fun forgetAccount() {
        store.clearPublished()
        local.forget()
    }

    private fun handle(data: String?, reply: JavaScriptReplyProxy) {
        val message = try {
            JSONObject(data ?: return)
        } catch (e: Exception) {
            return
        }
        val user = message.optString("account")
        val address = server()
        if (user.isEmpty() || user.length > 200 || address == null) return
        val request = Request(message.optInt("id"), "$address|$user", reply)
        when (message.optString("type")) {
            // A folder Ortix has already given this app is used without asking again.
            "keep" -> work(request) {
                val missing = local.keep(address, user, message.getJSONObject("data"))
                answer(request, JSONObject().put("missing", missing))
                activity.runOnUiThread { onKept() }
            }
            "keepImage" -> work(request) {
                val article = message.optLong("article")
                local.setPicture(article, message.optInt("n"), message.optString("data"))
                answer(request, JSONObject())
                if (article == wanted) activity.runOnUiThread { onKept() }
            }
            // Marks made on the native screen: the page takes them over, then says so.
            "changes" -> work(request) {
                message.optJSONArray("done")?.let { local.taken(user, it) }
                answer(request, JSONObject().put("changes", local.changes(user)).put("want", wanted))
            }
            "status" -> work(request) {
                if (store.folder(request.account).isEmpty()) useAssigned(request, centro.stato())
                answerFolder(request)
            }
            "syncthing" -> work(request) { answer(request, syncthing(request.account)) }
            "ortix" -> openOrtix(request)
            "choose" -> choose(request)
            "read" -> work(request) {
                val files = JSONArray()
                folder(request.account).read().forEach { (name, text) ->
                    files.put(JSONObject().put("name", name).put("text", text))
                }
                answer(request, JSONObject().put("files", files).put("own", store.fileName(request.account)))
            }
            "write" -> work(request) {
                folder(request.account).write(store.fileName(request.account), message.getString("text"))
                answer(request, JSONObject())
            }
            "publish" -> work(request) {
                val missing = store.publish(request.account, message)
                answer(request, JSONObject().put("missing", JSONArray(missing)))
            }
            "image" -> work(request) {
                store.setPicture(request.account, message.optLong("article"), message.optString("data"))
                answer(request, JSONObject())
            }
        }
    }

    /** Ortix's folder if it gives one, its confirmation if it can, else the system picker. */
    private fun choose(request: Request) = work(request) {
        val state = centro.stato()
        activity.runOnUiThread {
            when {
                useAssigned(request, state) -> answerFolder(request)
                state.disponibile && centro.richiediCartella(activity) -> asking = request
                else -> {
                    picking = request
                    try {
                        picker.launch(centro.scelta(state))
                    } catch (e: android.content.ActivityNotFoundException) {
                        picking = null
                        answerFolder(request)
                    }
                }
            }
        }
    }

    /** What Ortix says about Syncthing and its folder for this app. */
    private fun syncthing(account: String): JSONObject {
        val state = centro.stato()
        val out = JSONObject().put("available", state.disponibile)
        if (!state.disponibile) return out
        val devices = JSONArray()
        centro.dispositivi().forEach {
            devices.put(JSONObject().put("name", it.nome).put("connected", it.collegato).put("upToDate", it.aggiornato))
        }
        // The folder chosen here may be another one than the one Ortix describes.
        val chosen = store.folder(account)
        val elsewhere = state.assegnata && chosen.isNotEmpty() &&
            chosen != state.percorso && chosen != state.uri?.toString()
        return out.put("explanation", state.spiegazione).put("assigned", state.assegnata)
            .put("elsewhere", elsewhere).put("devices", devices)
            .put("conflicts", state.conflitti).put("lastArrival", state.ultimoArrivo)
    }

    /** Ortix's screen to choose the devices to share with, or else Ortix itself. */
    private fun openOrtix(request: Request) = work(request) {
        activity.runOnUiThread {
            if (!centro.richiediCondivisione(activity)) {
                activity.packageManager.getLaunchIntentForPackage(CentroOrtix.PACCHETTO)
                    ?.let { activity.startActivity(it) }
            }
        }
        answer(request, JSONObject())
    }

    private fun useAssigned(request: Request, state: CentroOrtix.Stato): Boolean {
        if (!state.assegnata) return false
        val access = centro.accesso(state) ?: return false
        val location = access.cartella?.path ?: access.uri?.toString() ?: return false
        store.setFolder(request.account, location)
        return true
    }

    private fun folder(account: String): FeederFolder {
        val location = store.folder(account)
        check(location.isNotEmpty()) { "no folder" }
        return FeederFolder(activity.applicationContext, location)
    }

    private fun answerFolder(request: Request) = work(request) {
        val name = if (store.folder(request.account).isEmpty()) "" else folder(request.account).name
        // "native": this app has its own list and Syncthing status.
        answer(request, JSONObject().put("folder", name).put("native", true))
    }

    private fun work(request: Request, job: () -> Unit) {
        worker.execute {
            try {
                job()
            } catch (e: Exception) {
                answer(request, JSONObject().put("error", "folder"))
            }
        }
    }

    private fun answer(request: Request, body: JSONObject) {
        val text = body.put("id", request.id).toString()
        activity.runOnUiThread { if (!activity.isDestroyed) request.reply.postMessage(text) }
    }

    private companion object {
        const val NAME = "OrtixFeeder"
    }
}

/** "scheme://host[:port]" of a web address, or null. */
internal fun originOf(url: String?): String? {
    val uri = url?.let { Uri.parse(it) } ?: return null
    val scheme = uri.scheme?.lowercase()
    val host = uri.host
    if ((scheme != "http" && scheme != "https") || host.isNullOrEmpty()) return null
    val name = if (host.contains(':') && !host.startsWith("[")) "[$host]" else host
    return "$scheme://$name" + if (uri.port > 0) ":${uri.port}" else ""
}
