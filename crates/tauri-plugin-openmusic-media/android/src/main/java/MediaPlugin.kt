package app.openmusic.media

import android.Manifest
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.view.View
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import app.tauri.Logger
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Channel
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import org.json.JSONObject

@InvokeArg
class ListenArgs {
  lateinit var channel: Channel
}

@InvokeArg
class NowPlayingArgs {
  /** Track id and a counter from the page: a late update never replaces a newer one. */
  var id: String = ""
  var seq: Long = 0
  var title: String = ""
  var artist: String = ""
  var album: String? = null
  var artwork: String? = null
  var playing: Boolean = false
  var positionMs: Long = 0
  var durationMs: Long = 0
  /** In Liked Songs / can be liked (the cover widget's heart). */
  var liked: Boolean = false
  var canLike: Boolean = false
}

@InvokeArg
class RecentArgs {
  /** `[{kind, id, title, art}]`, newest first; `art` is a local image file. */
  var json: String = "[]"
}

@InvokeArg
class CookiesArgs {
  var url: String = ""
}

/** Shared between the plugin (webview side) and the playback service (notification side). */
object MediaBridge {
  @Volatile var channel: Channel? = null
  @Volatile var nowPlaying: NowPlayingArgs? = null
  @Volatile var webView: WebView? = null
  /**
   * The newest page, kept after its activity is destroyed (unlike [webView]): the playback service
   * keeps the app running, so a destroyed activity's page can go on playing. When the app is
   * opened again, the new page retires it (see [retire]).
   */
  @Volatile var page: WebView? = null
  /** A widget opened the app: what to do once the page asks (`{"action"|"kind","id"}` JSON). */
  @Volatile var pendingLaunch: String? = null
  private val main = Handler(Looper.getMainLooper())

  /**
   * A button on the notification, lock screen, headset or car was pressed, or the audio output
   * went away. Delivered straight into the page: the route through the app's IPC didn't reach a
   * page running in the background, so the buttons did nothing until the app was opened.
   */
  fun emit(action: String, positionMs: Long? = null) {
    val data = JSObject()
    data.put("action", action)
    if (positionMs != null) data.put("positionMs", positionMs)
    // The app's screen may be gone while its page still plays (see [page]).
    val wv = webView ?: page
    if (wv == null) {
      sendToChannel(data)
      return
    }
    main.post {
      wakeUp(wv)
      wv.evaluateJavascript("window.__omMedia?(window.__omMedia($data),1):0") { done ->
        // The page hasn't set up its player yet: fall back to the IPC route.
        if (done != "1") sendToChannel(data)
      }
    }
  }

  /** Undo the activity's pause of the webview so the page runs while the app is in the background. */
  fun wakeUp(wv: WebView) {
    wv.onResume()
    wv.resumeTimers()
    // The page counts as visible again, so it isn't treated as a background tab.
    wv.dispatchWindowVisibilityChanged(View.VISIBLE)
  }

  private fun sendToChannel(data: JSObject) {
    try {
      channel?.send(data)
    } catch (e: Exception) {
      Logger.error("openmusic-media: could not deliver ${data.optString("action")}: ${e.message}")
    }
  }

  /**
   * A page replaced by a newer one (the app's screen was closed and opened again while the
   * service kept the app running): it stops its player for good, then is freed. Otherwise it kept
   * playing its song alongside the new page's, and kept the notification on its song.
   */
  fun retire(old: WebView) {
    main.post {
      try {
        old.evaluateJavascript("window.__omShutdown&&window.__omShutdown()", null)
      } catch (e: Exception) {
        Logger.error("openmusic-media: could not stop an old page: ${e.message}")
      }
      main.postDelayed({
        try {
          old.stopLoading()
          old.loadUrl("about:blank")
          old.destroy()
        } catch (e: Exception) {
        }
      }, 1500)
    }
  }

  /** Show `args` (from the page, or from Rust with the artwork file), starting the service if needed. */
  fun apply(context: android.content.Context, args: NowPlayingArgs) {
    val cur = nowPlaying
    if (cur != null && args.seq < cur.seq) {
      // An older update arriving late: only take its artwork, if it's for the same track.
      if (args.id == cur.id && args.artwork != null && cur.artwork == null) {
        cur.artwork = args.artwork
        PlaybackService.instance?.refresh()
      }
      return
    }
    if (args.artwork == null && cur != null && cur.id == args.id) args.artwork = cur.artwork
    nowPlaying = args
    val running = PlaybackService.instance
    if (running != null) {
      running.refresh()
    } else if (args.playing) {
      // Started while the user is pressing play in the app, so the foreground start is allowed.
      try {
        ContextCompat.startForegroundService(context, Intent(context, PlaybackService::class.java))
      } catch (e: Exception) {
        Logger.error("openmusic-media: could not start the playback service: ${e.message}")
      }
    }
  }
}

@TauriPlugin
class MediaPlugin(private val activity: Activity) : Plugin(activity) {
  private var webView: WebView? = null
  private var askedForNotifications = false

  override fun load(webView: WebView) {
    this.webView = webView
    // wry asks for a user gesture before media plays; the player starts the next song and the
    // crossfade's second player on its own, so allow it.
    webView.settings.mediaPlaybackRequiresUserGesture = false
    val old = MediaBridge.page
    if (old != null && old !== webView) MediaBridge.retire(old)
    MediaBridge.page = webView
    MediaBridge.webView = webView
    MediaBridge.pendingLaunch = Widgets.launchJson(activity.intent)
    // Widget buttons now control this page instead of opening the app.
    Widgets.refreshAll(activity)
    // `window.OpenMusicMedia.update(json)`: the page reports the playing song directly, so the
    // notification follows song changes while the app is in the background.
    webView.addJavascriptInterface(PageBridge(), "OpenMusicMedia")
  }

  inner class PageBridge {
    @JavascriptInterface
    fun update(json: String) {
      val args = try {
        val o = JSONObject(json)
        NowPlayingArgs().apply {
          id = o.optString("id")
          seq = o.optLong("seq")
          title = o.optString("title")
          artist = o.optString("artist")
          album = o.optString("album").takeIf { o.has("album") && !o.isNull("album") }
          playing = o.optBoolean("playing")
          positionMs = o.optLong("positionMs")
          durationMs = o.optLong("durationMs")
          liked = o.optBoolean("liked")
          canLike = o.optBoolean("canLike")
        }
      } catch (e: Exception) {
        return
      }
      // A page that a newer one replaced: never let it take the notification back.
      if (MediaBridge.page !== webView) return
      activity.runOnUiThread { askForNotifications() }
      MediaBridge.apply(activity, args)
    }

    /**
     * Opens one of this project's GitHub pages (the latest release) in the phone's browser app:
     * not in an app that claims github.com links (the GitHub app) and not inside this app. Other
     * addresses are refused, since sign-in pages load in this webview too.
     */
    @JavascriptInterface
    fun openInBrowser(url: String): Boolean {
      if (!url.startsWith("https://github.com/knivesbatz/OpenMusic/")) return false
      activity.runOnUiThread { openInBrowserApp(Uri.parse(url)) }
      return true
    }

    /**
     * Download this project's newer APK from GitHub and install it (see SelfUpdate). False when
     * "Install unknown apps" still has to be allowed for the app (its settings page opens).
     */
    @JavascriptInterface
    fun installUpdate(url: String): Boolean = SelfUpdate.start(activity, url)

    /** The widget that opened the app, if any (once); "" when none. */
    @JavascriptInterface
    fun takeLaunch(): String {
      val l = MediaBridge.pendingLaunch ?: return ""
      MediaBridge.pendingLaunch = null
      return l
    }
  }

  private fun openInBrowserApp(uri: Uri) {
    val view = Intent(Intent.ACTION_VIEW, uri)
      .addCategory(Intent.CATEGORY_BROWSABLE)
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    // The default browser: whatever opens a web address that no app claims.
    val probe = Intent(Intent.ACTION_VIEW, Uri.parse("https://example.com/")).addCategory(Intent.CATEGORY_BROWSABLE)
    val browser = activity.packageManager
      .resolveActivity(probe, PackageManager.MATCH_DEFAULT_ONLY)
      ?.activityInfo?.packageName
      ?.takeIf { it != "android" } // "android" is the chooser: no default browser set
    val attempts = listOfNotNull(
      browser?.let { Intent(view).setPackage(it) },
      Intent(view).apply { selector = Intent.makeMainSelectorActivity(Intent.ACTION_MAIN, Intent.CATEGORY_APP_BROWSER) },
      view,
    )
    for (intent in attempts) {
      try {
        activity.startActivity(intent)
        return
      } catch (e: ActivityNotFoundException) {
      } catch (e: SecurityException) {
      }
    }
  }

  @Command
  fun listen(invoke: Invoke) {
    MediaBridge.channel = invoke.parseArgs(ListenArgs::class.java).channel
    invoke.resolve()
  }

  @Command
  fun update(invoke: Invoke) {
    val args = invoke.parseArgs(NowPlayingArgs::class.java)
    if (MediaBridge.page !== webView) return invoke.resolve()
    askForNotifications()
    MediaBridge.apply(activity, args)
    invoke.resolve()
  }

  /**
   * The webview's cookies for a URL ("name=value; …"), for adopting a sign-in. wry's own
   * cookies_for_url panics on the UI thread when its caller has already timed out, which crashed
   * the app while YouTube Music was loading after sign-in; this answers whenever it can.
   */
  @Command
  fun cookies(invoke: Invoke) {
    val url = invoke.parseArgs(CookiesArgs::class.java).url
    val ret = JSObject()
    ret.put("cookies", try { CookieManager.getInstance().getCookie(url) ?: "" } catch (e: Exception) { "" })
    invoke.resolve(ret)
  }

  /** Recently played albums and playlists for the home screen widget. */
  @Command
  fun recent(invoke: Invoke) {
    Widgets.recentChanged(activity, invoke.parseArgs(RecentArgs::class.java).json)
    invoke.resolve()
  }

  /** A widget opened the app while it was running: hand the page what it asked for. */
  override fun onNewIntent(intent: Intent) {
    val launch = Widgets.launchJson(intent) ?: return
    val wv = webView
    if (wv == null) {
      MediaBridge.pendingLaunch = launch
      return
    }
    Handler(Looper.getMainLooper()).post {
      wv.evaluateJavascript("window.__omLaunch?(window.__omLaunch($launch),1):0") { done ->
        if (done != "1") MediaBridge.pendingLaunch = launch
      }
    }
  }

  override fun onDestroy() {
    if (MediaBridge.webView === webView) MediaBridge.webView = null
    // Widget buttons open the app again.
    Widgets.refreshAll(activity)
  }

  @Command
  fun stop(invoke: Invoke) {
    MediaBridge.nowPlaying = null
    PlaybackService.instance?.stopPlayback()
    invoke.resolve()
  }

  // Leaving the app pauses the activity's WebView (wry calls WebView.onPause()) and hides the
  // page, which pauses the song: the <audio> element stops, and YouTube's mobile player pauses a
  // hidden page. While music is playing, undo all of that once the activity has finished pausing
  // or stopping, and tell the player so it resumes a song that was paused on the way out.
  override fun onPause() = keepPlaying()

  override fun onStop() = keepPlaying()

  private fun keepPlaying() {
    if (MediaBridge.nowPlaying?.playing != true) return
    val wv = webView ?: return
    Handler(Looper.getMainLooper()).post {
      MediaBridge.wakeUp(wv)
      wv.evaluateJavascript("window.__omBackground&&window.__omBackground()", null)
    }
  }

  private fun askForNotifications() {
    if (askedForNotifications || Build.VERSION.SDK_INT < 33) return
    askedForNotifications = true
    val perm = Manifest.permission.POST_NOTIFICATIONS
    if (ContextCompat.checkSelfPermission(activity, perm) != PackageManager.PERMISSION_GRANTED) {
      ActivityCompat.requestPermissions(activity, arrayOf(perm), 7301)
    }
  }
}
