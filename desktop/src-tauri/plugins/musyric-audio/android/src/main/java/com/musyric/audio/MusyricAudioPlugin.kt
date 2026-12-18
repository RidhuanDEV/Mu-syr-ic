package com.musyric.audio

import android.Manifest
import android.app.Activity
import android.content.ComponentName
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.view.HapticFeedbackConstants
import android.webkit.WebView
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.content.pm.PackageInfoCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.session.MediaController
import androidx.media3.session.SessionToken
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.Permission
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import com.google.common.util.concurrent.ListenableFuture
import java.io.File

@InvokeArg
internal class TrackArg {
    var path: String = ""
    var title: String = ""
    var artist: String = ""
    var album: String = ""
    var cover: String? = null
}

@InvokeArg
internal class SetQueueArgs {
    var tracks: List<TrackArg> = emptyList()
    var startIndex: Int = 0
    var positionMs: Long = 0L
    var play: Boolean = false
    var repeatMode: String = "off"
    var volume: Float = 1.0f
    var keepCurrent: Boolean = false
}

@InvokeArg
internal class SeekArgs {
    var seconds: Double = 0.0
}

@InvokeArg
internal class RepeatModeArgs {
    var mode: String = "off"
}

@InvokeArg
internal class VolumeArgs {
    var volume: Float = 1.0f
}

@InvokeArg
internal class InstallApkArgs {
    var path: String = ""
}

@InvokeArg
internal class HapticArgs {
    var style: String = "tick"
}

@TauriPlugin(
    permissions = [
        Permission(strings = [Manifest.permission.POST_NOTIFICATIONS], alias = "postNotification")
    ]
)
class MusyricAudioPlugin(private val activity: Activity) : Plugin(activity) {
    private val mainHandler = Handler(Looper.getMainLooper())
    private var webView: WebView? = null
    private var controllerFuture: ListenableFuture<MediaController>? = null
    private var controller: MediaController? = null
    private val pendingActions = mutableListOf<(MediaController) -> Unit>()
    private var inForeground = true
    private var lastError = false
    private var backCallback: OnBackPressedCallback? = null

    private val ticker = object : Runnable {
        override fun run() {
            val c = controller
            if (inForeground && c != null && c.isPlaying) {
                emitState(c)
                mainHandler.postDelayed(this, 250L)
            }
        }
    }

    private val playerListener = object : Player.Listener {
        override fun onIsPlayingChanged(isPlaying: Boolean) {
            if (isPlaying) lastError = false
            controller?.let { emitState(it) }
            updateTicker()
        }

        override fun onPlaybackStateChanged(playbackState: Int) {
            if (playbackState == Player.STATE_READY) lastError = false
            controller?.let { emitState(it) }
            updateTicker()
        }

        override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) {
            lastError = false
            controller?.let { emitState(it) }
        }

        override fun onPositionDiscontinuity(
            oldPosition: Player.PositionInfo,
            newPosition: Player.PositionInfo,
            reason: Int,
        ) {
            controller?.let { emitState(it) }
        }

        override fun onPlayerError(error: PlaybackException) {
            lastError = true
            controller?.let { emitState(it) }
            updateTicker()
        }
    }

    override fun load(webView: WebView) {
        this.webView = webView
        mainHandler.post {
            applySystemBars(activity.resources.configuration)
            registerBackHandler()
            ensureController()
        }
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        mainHandler.post {
            applySystemBars(newConfig)
        }
    }

    override fun onResume() {
        inForeground = true
        mainHandler.post {
            controller?.let { emitState(it) }
            updateTicker()
        }
    }

    override fun onPause() {
        inForeground = false
        mainHandler.removeCallbacks(ticker)
    }

    override fun onDestroy() {
        inForeground = false
        mainHandler.removeCallbacks(ticker)
        backCallback?.remove()
        backCallback = null
        controller?.removeListener(playerListener)
        controller = null
        controllerFuture?.let { MediaController.releaseFuture(it) }
        controllerFuture = null
        super.onDestroy()
    }

    private fun registerBackHandler() {
        val componentActivity = activity as? ComponentActivity ?: return
        backCallback?.remove()
        val cb = object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                trigger("backPressed", JSObject())
            }
        }
        componentActivity.onBackPressedDispatcher.addCallback(cb)
        backCallback = cb
    }

    @Suppress("DEPRECATION")
    private fun applySystemBars(config: Configuration) {
        val window = activity.window ?: return
        val nightMode = (config.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
        val surfaceColor = if (nightMode) Color.parseColor("#0F0C1B") else Color.parseColor("#FAF8FF")
        val navColor = if (nightMode) Color.parseColor("#1B152B") else Color.parseColor("#F2EDFA")
        window.statusBarColor = surfaceColor
        window.navigationBarColor = navColor
        val insetsController = WindowInsetsControllerCompat(window, window.decorView)
        insetsController.isAppearanceLightStatusBars = !nightMode
        insetsController.isAppearanceLightNavigationBars = !nightMode
    }

    private fun ensureController() {
        if (controller != null || controllerFuture != null) return
        val appContext = activity.applicationContext
        val token = SessionToken(appContext, ComponentName(appContext, MusyricPlaybackService::class.java))
        val future = MediaController.Builder(appContext, token).buildAsync()
        controllerFuture = future
        future.addListener({
            try {
                val c = future.get()
                controller = c
                c.addListener(playerListener)
                val queued = pendingActions.toList()
                pendingActions.clear()
                for (action in queued) {
                    action(c)
                }
                emitState(c)
                updateTicker()
            } catch (_: Exception) {
                controllerFuture = null
                pendingActions.clear()
            }
        }, ContextCompat.getMainExecutor(appContext))
    }

    private fun withController(action: (MediaController) -> Unit) {
        mainHandler.post {
            val c = controller
            if (c != null) {
                action(c)
            } else {
                pendingActions.add(action)
                ensureController()
            }
        }
    }

    private fun updateTicker() {
        mainHandler.removeCallbacks(ticker)
        val c = controller
        if (inForeground && c != null && c.isPlaying) {
            mainHandler.postDelayed(ticker, 250L)
        }
    }

    private fun buildState(c: MediaController): JSObject {
        val rawDuration = c.duration
        val durationMs = if (rawDuration == C.TIME_UNSET || rawDuration < 0L) 0L else rawDuration
        val posMs = c.currentPosition.coerceAtLeast(0L)
        val activePlaying = c.playWhenReady &&
            c.playbackState != Player.STATE_ENDED &&
            c.playbackState != Player.STATE_IDLE &&
            !lastError
        val state = JSObject()
        state.put("playing", activePlaying)
        state.put("clockRunning", c.isPlaying)
        state.put("index", if (c.mediaItemCount > 0) c.currentMediaItemIndex else -1)
        state.put("positionMs", posMs)
        state.put("durationMs", durationMs)
        state.put("hasMedia", c.mediaItemCount > 0)
        state.put("error", lastError)
        state.put("ended", c.playbackState == Player.STATE_ENDED)
        return state
    }

    private fun emitState(c: MediaController) {
        trigger("state", buildState(c))
    }

    private fun toRepeatMode(mode: String): Int = when (mode) {
        "one" -> Player.REPEAT_MODE_ONE
        "all" -> Player.REPEAT_MODE_ALL
        else -> Player.REPEAT_MODE_OFF
    }

    @Command
    fun setQueue(invoke: Invoke) {
        val args = invoke.parseArgs(SetQueueArgs::class.java)
        withController { c ->
            lastError = false
            if (args.tracks.isEmpty()) {
                c.pause()
                c.clearMediaItems()
                emitState(c)
                invoke.resolve()
                return@withController
            }

            val items = args.tracks.map { t ->
                val metaBuilder = MediaMetadata.Builder()
                    .setTitle(t.title)
                    .setArtist(t.artist)
                    .setAlbumTitle(t.album)
                val coverPath = t.cover
                if (!coverPath.isNullOrBlank()) {
                    val coverFile = File(coverPath)
                    if (coverFile.exists()) {
                        metaBuilder.setArtworkUri(Uri.fromFile(coverFile))
                    }
                }
                MediaItem.Builder()
                    .setUri(Uri.fromFile(File(t.path)))
                    .setMediaId(t.path)
                    .setMediaMetadata(metaBuilder.build())
                    .build()
            }

            val safeIndex = args.startIndex.coerceIn(0, items.lastIndex)
            val safePos = args.positionMs.coerceAtLeast(0L)
            c.repeatMode = toRepeatMode(args.repeatMode)
            c.volume = args.volume.coerceIn(0f, 1f)

            val currentIdx = c.currentMediaItemIndex
            val sameCurrent = args.keepCurrent &&
                c.mediaItemCount > 0 &&
                currentIdx in 0 until c.mediaItemCount &&
                c.currentMediaItem?.mediaId == items[safeIndex].mediaId

            if (sameCurrent) {
                if (currentIdx + 1 < c.mediaItemCount) {
                    c.removeMediaItems(currentIdx + 1, c.mediaItemCount)
                }
                if (currentIdx > 0) {
                    c.removeMediaItems(0, currentIdx)
                }
                if (safeIndex > 0) {
                    c.addMediaItems(0, items.subList(0, safeIndex))
                }
                if (safeIndex + 1 < items.size) {
                    c.addMediaItems(safeIndex + 1, items.subList(safeIndex + 1, items.size))
                }
            } else {
                c.setMediaItems(items, safeIndex, safePos)
                c.prepare()
                c.playWhenReady = args.play
            }
            emitState(c)
            updateTicker()
            invoke.resolve()
        }
    }

    @Command
    fun play(invoke: Invoke) {
        withController { c ->
            if (c.playbackState == Player.STATE_ENDED && c.mediaItemCount > 0) {
                c.seekTo(0L)
            }
            c.play()
            emitState(c)
            updateTicker()
            invoke.resolve()
        }
    }

    @Command
    fun pause(invoke: Invoke) {
        withController { c ->
            c.pause()
            emitState(c)
            updateTicker()
            invoke.resolve()
        }
    }

    @Command
    fun stop(invoke: Invoke) {
        withController { c ->
            c.pause()
            c.seekTo(0L)
            emitState(c)
            updateTicker()
            invoke.resolve()
        }
    }

    @Command
    fun next(invoke: Invoke) {
        withController { c ->
            if (c.hasNextMediaItem()) {
                c.seekToNextMediaItem()
                c.play()
            } else if (c.repeatMode == Player.REPEAT_MODE_ALL && c.mediaItemCount > 0) {
                c.seekTo(0, 0L)
                c.play()
            }
            emitState(c)
            invoke.resolve()
        }
    }

    @Command
    fun previous(invoke: Invoke) {
        withController { c ->
            if (c.currentPosition > 3000L || !c.hasPreviousMediaItem()) {
                c.seekTo(0L)
            } else {
                c.seekToPreviousMediaItem()
                c.play()
            }
            emitState(c)
            invoke.resolve()
        }
    }

    @Command
    fun seek(invoke: Invoke) {
        val args = invoke.parseArgs(SeekArgs::class.java)
        withController { c ->
            val targetMs = (args.seconds * 1000.0).toLong().coerceAtLeast(0L)
            c.seekTo(targetMs)
            emitState(c)
            invoke.resolve()
        }
    }

    @Command
    fun setRepeatMode(invoke: Invoke) {
        val args = invoke.parseArgs(RepeatModeArgs::class.java)
        withController { c ->
            c.repeatMode = toRepeatMode(args.mode)
            invoke.resolve()
        }
    }

    @Command
    fun setVolume(invoke: Invoke) {
        val args = invoke.parseArgs(VolumeArgs::class.java)
        withController { c ->
            c.volume = args.volume.coerceIn(0f, 1f)
            invoke.resolve()
        }
    }

    @Command
    fun getState(invoke: Invoke) {
        withController { c ->
            invoke.resolve(buildState(c))
        }
    }

    @Command
    fun haptic(invoke: Invoke) {
        val args = invoke.parseArgs(HapticArgs::class.java)
        mainHandler.post {
            val constant = when (args.style) {
                "click" -> HapticFeedbackConstants.CONTEXT_CLICK
                else -> HapticFeedbackConstants.CLOCK_TICK
            }
            webView?.performHapticFeedback(constant)
        }
        invoke.resolve()
    }

    @Command
    fun minimizeApp(invoke: Invoke) {
        mainHandler.post {
            activity.moveTaskToBack(true)
        }
        invoke.resolve()
    }

    @Command
    fun getAppVersionCode(invoke: Invoke) {
        try {
            val info = activity.packageManager.getPackageInfo(activity.packageName, 0)
            val obj = JSObject()
            obj.put("versionCode", PackageInfoCompat.getLongVersionCode(info))
            obj.put("versionName", info.versionName ?: "")
            invoke.resolve(obj)
        } catch (err: Exception) {
            invoke.reject("Could not read app version: ${err.message}")
        }
    }

    @Command
    fun canInstallPackages(invoke: Invoke) {
        val allowed = Build.VERSION.SDK_INT < Build.VERSION_CODES.O ||
            activity.packageManager.canRequestPackageInstalls()
        val obj = JSObject()
        obj.put("allowed", allowed)
        invoke.resolve(obj)
    }

    @Command
    fun openInstallPermissionSettings(invoke: Invoke) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            mainHandler.post {
                val intent = Intent(
                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:${activity.packageName}")
                ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                activity.startActivity(intent)
            }
        }
        invoke.resolve()
    }

    @Command
    fun installApk(invoke: Invoke) {
        val args = invoke.parseArgs(InstallApkArgs::class.java)
        val rawPath = args.path.trim()
        if (rawPath.isEmpty()) {
            invoke.reject("APK path is required.")
            return
        }
        try {
            val updatesRoot = File(activity.cacheDir, "updates").canonicalFile
            val apkFile = File(rawPath).canonicalFile
            if (!apkFile.path.startsWith(updatesRoot.path + File.separator) ||
                !apkFile.name.endsWith(".apk", ignoreCase = true) ||
                !apkFile.isFile
            ) {
                invoke.reject("Invalid APK update file path.")
                return
            }
            val authority = "${activity.packageName}.musyric.updateprovider"
            val uri = FileProvider.getUriForFile(activity, authority, apkFile)
            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            mainHandler.post {
                activity.startActivity(intent)
            }
            invoke.resolve()
        } catch (err: Exception) {
            invoke.reject("Could not launch installer: ${err.message}")
        }
    }
}
