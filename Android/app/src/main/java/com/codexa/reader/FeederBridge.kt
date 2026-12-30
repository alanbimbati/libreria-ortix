package com.codexa.reader

import android.net.Uri
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.webkit.WebView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import it.ortix.centro.CentroOrtix
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.text.DateFormat
import java.util.Date
import java.util.concurrent.Executors

/**
 * The `window.OrtixFeeder` message port of the Feeder page: shared folder and Launcher list.
 * Unlike a JavascriptInterface, which every page and frame can call, it exists only for the
 * main frame of the configured server. Create it while the activity is being constructed.
 */
class FeederBridge(private val activity: AppCompatActivity, private val server: () -> String?) {
    private class Request(
        val id: Int, val account: String, val reply: JavaScriptReplyProxy,
        /** The page is not waiting for it: it has to be loaded again to see the folder. */
        val proposed: Boolean = false
    )

    private val worker = Executors.newSingleThreadExecutor()
    private val centro by lazy { CentroOrtix(activity) }
    private val store by lazy { FeederStore(activity) }
    private val local by lazy { FeederLocal(activity) }
    private var attached = false
    /** The article open on the native screen, whose pictures the page is asked for. */
    var wanted = 0L
    /** The page stored a newer copy, or a picture of the wanted article. */
    var onKept: () -> Unit = {}
    @Volatile
    private var asking: Request? = null
    private var picking: Request? = null
    /** Writes the Syncthing status into the page, when it changes while the page is open. */
    var onSync: (String) -> Unit = {}
    /** Ortix gave the folder proposed to the person. */
    var onFolder: () -> Unit = {}
    private var shown: String? = null
    private var observer: Any? = null
    private val handler = Handler(Looper.getMainLooper())
    private val reread = Runnable { refreshSync() }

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

    /** Ortix's screens report nothing: read again when they close, and while Ortix says so. */
    fun onResume() {
        observer = centro.osserva {
            handler.removeCallbacks(reread)
            handler.postDelayed(reread, 1000)
        }
        val request = asking
        asking = null
        if (request != null) work(request) {
            val adopted = useAssigned(request, centro.stato())
            if (!request.proposed) answerFolder(request)
            else if (adopted) activity.runOnUiThread { onFolder() }
        }
        refreshSync()
    }

    fun onPause() {
        centro.smetti(observer)
        observer = null
        handler.removeCallbacks(reread)
    }

    fun close() = worker.shutdown()

    /** Signed out, or another server: nothing of that account is shown any more. */
    fun forgetAccount() {
        shown = null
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
                var propose = false
                if (store.folder(request.account).isEmpty()) {
                    val state = centro.stato()
                    propose = !useAssigned(request, state) && state.disponibile && !store.offered(request.account)
                }
                answerFolder(request)
                if (propose) propose(Request(0, request.account, request.reply, proposed = true))
            }
            "syncthing" -> {
                shown = request.account
                work(request) {
                    val status = syncthing(request.account)
                    answer(request, status)
                    push(status)
                }
            }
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

    /** First use with Ortix there: its folder for this app, after the person says yes twice. */
    private fun propose(request: Request) = activity.runOnUiThread {
        if (activity.isFinishing || activity.isDestroyed) return@runOnUiThread
        store.setOffered(request.account)
        AlertDialog.Builder(activity)
            .setTitle(R.string.folder_offer_title)
            .setMessage(R.string.folder_offer_message)
            .setPositiveButton(R.string.folder_offer_yes) { _, _ ->
                work(request) {
                    val path = File(Environment.getExternalStorageDirectory(), "Ortix/Libreria").absolutePath
                    asking = request
                    if (!centro.richiediCartella(activity, path)) {
                        asking = null
                        activity.runOnUiThread { Toast.makeText(activity, R.string.sync_refused, Toast.LENGTH_LONG).show() }
                    }
                }
            }
            .setNegativeButton(R.string.folder_offer_no, null)
            .show()
    }

    /** Ortix's folder if it gives one, its confirmation if it can, else the system picker. */
    private fun choose(request: Request) = work(request) {
        val state = centro.stato()
        if (useAssigned(request, state)) {
            answerFolder(request)
            return@work
        }
        if (state.disponibile) {
            asking = request
            if (centro.richiediCartella(activity)) return@work
            asking = null
        }
        activity.runOnUiThread {
            picking = request
            try {
                picker.launch(centro.scelta(state))
            } catch (e: android.content.ActivityNotFoundException) {
                picking = null
                answerFolder(request)
            }
        }
    }

    private fun refreshSync() {
        val account = shown ?: return
        worker.execute { push(syncthing(account)) }
    }

    private fun push(status: JSONObject) {
        // Without Ortix the page already shows its own words.
        if (!status.optBoolean("available")) return
        val text = JSONObject.quote(status.getString("explanation"))
        val label = JSONObject.quote(text(if (status.optBoolean("share")) R.string.sync_share else R.string.sync_open))
        activity.runOnUiThread {
            if (!activity.isDestroyed) onSync(
                "(()=>{const s=document.getElementById('feeder-ortix'),p=document.getElementById('ortix-sync');" +
                    "if(s&&p&&!s.classList.contains('hidden')){p.textContent=$text;" +
                    "const b=document.getElementById('ortix-share');b.textContent=$label;b.classList.remove('hidden')}})()"
            )
        }
    }

    /**
     * The «Sincronizzazione» section, worded as in every Ortix app (contract 2). All of it goes
     * in "explanation", which the page shows as it is; "available" only shows the button.
     */
    private fun syncthing(account: String): JSONObject {
        val out = JSONObject().put("devices", JSONArray()).put("conflicts", 0)
            .put("lastArrival", 0).put("elsewhere", false)
        if (CentroOrtix.impronta(activity, CentroOrtix.PACCHETTO) == null) {
            return out.put("available", false)
        }
        out.put("available", true)
        val contract = centro.contratto()
        val state = centro.stato()
        if (contract == 0 || !state.disponibile) {
            return out.put("explanation", lines(text(R.string.sync_title), text(R.string.sync_silent)))
        }
        // The folder chosen here may be another one than the one Ortix describes.
        val chosen = store.folder(account)
        val elsewhere = state.assegnata && chosen.isNotEmpty() &&
            chosen != state.percorso && chosen != state.uri?.toString()
        val devices = centro.dispositivi().map {
            val how = when {
                it.aggiornato -> R.string.sync_up_to_date
                it.collegato -> R.string.sync_behind
                else -> R.string.sync_away
            }
            "${it.nome}: ${text(how)}"
        }
        val conflicts = if (state.conflitti > 0) {
            listOf(activity.resources.getQuantityString(R.plurals.sync_conflicts, state.conflitti, state.conflitti)) +
                centro.conflitti().take(20).map { "${it.copia} – ${it.originale}" }
        } else emptyList()
        val last = if (state.ultimoArrivo > 0) {
            activity.getString(R.string.sync_last, DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT)
                .format(Date(state.ultimoArrivo)))
        } else null
        return out.put("share", state.assegnata).put("explanation", lines(
            text(R.string.sync_title),
            text(title(state.codice)),
            state.spiegazione,
            text(R.string.sync_books),
            if (elsewhere) text(R.string.sync_elsewhere) else null,
            *devices.toTypedArray(),
            *conflicts.toTypedArray(),
            last,
            text(R.string.sync_not_backup)
        ))
    }

    private fun title(code: String) = when (code) {
        CentroOrtix.Codici.NON_ASSEGNATA -> R.string.sync_no_folder
        CentroOrtix.Codici.NON_COLLEGATA -> R.string.sync_not_linked
        CentroOrtix.Codici.COLLEGATA -> R.string.sync_waiting_peer
        CentroOrtix.Codici.IN_CORSO -> R.string.sync_running
        CentroOrtix.Codici.AGGIORNATA -> R.string.sync_done
        CentroOrtix.Codici.SPENTO -> R.string.sync_off
        CentroOrtix.Codici.ATTESA -> R.string.sync_on_hold
        CentroOrtix.Codici.ERRORE -> R.string.sync_error
        CentroOrtix.Codici.IGNORATA -> R.string.sync_ignored
        else -> R.string.sync_unknown
    }

    private fun text(id: Int) = activity.getString(id)

    private fun lines(vararg parts: String?) = parts.filterNot { it.isNullOrEmpty() }.joinToString("\n")

    /** Set when Ortix refused to open its sharing screen: the next tap opens Ortix itself. */
    @Volatile
    private var refused = false

    /** Ortix's screen to choose the devices to share with, or else Ortix itself. */
    private fun openOrtix(request: Request) = work(request) {
        val share = !refused && centro.contratto() > 0 && centro.stato().assegnata
        refused = false
        if (share && !centro.richiediCondivisione(activity)) {
            refused = true
            push(JSONObject().put("available", true)
                .put("explanation", lines(text(R.string.sync_title), text(R.string.sync_refused))))
        } else if (!share) {
            activity.runOnUiThread {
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
