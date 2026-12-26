// Files the person picks with the system's document picker, for
// lib/ui/files.dart over 'dev.pirc.app/pick': each as its name, type, size
// and the path of a copy in the app's cache (pirc-uploads/<random>/<name>),
// made off the main thread, which the app reads as it sends and removes
// once sent; one over the call's max, or that cannot be copied, comes
// without a path.
//
// 'thumbnail' makes a video's picture: a JPEG of its frame at about 1 s,
// at most 400 pixels a side, beside the video, whose path it answers; or
// null when it cannot.
package dev.pirc.platform

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.provider.OpenableColumns
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import io.flutter.plugin.common.PluginRegistry

class Picker(private val context: Context, private val activity: () -> Activity?) : MethodChannel.MethodCallHandler, PluginRegistry.ActivityResultListener {
    private var pending: MethodChannel.Result? = null
    private var max = Long.MAX_VALUE

    override fun onMethodCall(call: MethodCall, result: MethodChannel.Result) {
        if (call.method == "thumbnail") {
            val path = call.argument<String>("path") ?: ""
            Thread {
                val made = try { thumbnail(path) } catch (e: Exception) { null }
                Handler(Looper.getMainLooper()).post { result.success(made) }
            }.start()
            return
        }
        if (call.method != "files") return result.notImplemented()
        val a = activity()
        if (pending != null || a == null) return result.error("busy", "the picker cannot show now", null)
        pending = result
        max = (call.argument<Number>("max") ?: Long.MAX_VALUE).toLong()
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "*/*"
            putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
        }
        a.startActivityForResult(intent, REQUEST)
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?): Boolean {
        if (requestCode != REQUEST) return false
        val result = pending ?: return true
        pending = null
        val uris = mutableListOf<Uri>()
        if (resultCode == Activity.RESULT_OK && data != null) {
            val clip = data.clipData
            if (clip != null) for (i in 0 until clip.itemCount) uris += clip.getItemAt(i).uri
            else data.data?.let { uris += it }
        }
        val max = this.max
        Thread {
            val files = uris.map { uri ->
                try {
                    copy(uri, max)
                } catch (e: Exception) {
                    mapOf<String, Any>("name" to (uri.lastPathSegment ?: "file"), "mimeType" to "application/octet-stream", "size" to 0L)
                }
            }
            Handler(Looper.getMainLooper()).post { result.success(files) }
        }.start()
        return true
    }

    private fun copy(uri: Uri, max: Long): Map<String, Any> {
        val r = context.contentResolver
        var name = uri.lastPathSegment ?: "file"
        var size = -1L
        r.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { c ->
            if (c.moveToFirst()) {
                c.getString(0)?.let { name = it }
                if (!c.isNull(1)) size = c.getLong(1)
            }
        }
        name = name.replace('/', '_').ifEmpty { "file" }
        val mime = r.getType(uri) ?: "application/octet-stream"
        if (size > max) return mapOf("name" to name, "mimeType" to mime, "size" to size)
        val dir = java.io.File(java.io.File(context.cacheDir, "pirc-uploads"), java.util.UUID.randomUUID().toString())
        dir.mkdirs()
        val out = java.io.File(dir, name)
        val input = r.openInputStream(uri) ?: throw java.io.IOException("unreadable")
        input.use { s -> out.outputStream().use { o -> s.copyTo(o, 64 * 1024) } }
        return mapOf("name" to name, "mimeType" to mime, "size" to out.length(), "path" to out.path)
    }

    private fun thumbnail(path: String): String? {
        val r = android.media.MediaMetadataRetriever()
        try {
            r.setDataSource(path)
            val frame = r.getFrameAtTime(1_000_000, android.media.MediaMetadataRetriever.OPTION_CLOSEST_SYNC) ?: r.frameAtTime ?: return null
            val scale = minOf(1f, 400f / maxOf(frame.width, frame.height))
            val small = android.graphics.Bitmap.createScaledBitmap(frame, maxOf(1, (frame.width * scale).toInt()), maxOf(1, (frame.height * scale).toInt()), true)
            val out = java.io.File(java.io.File(path).parentFile, ".preview-${java.util.UUID.randomUUID()}.jpg")
            out.outputStream().use { small.compress(android.graphics.Bitmap.CompressFormat.JPEG, 70, it) }
            return out.path
        } finally {
            r.release()
        }
    }

    private companion object {
        const val REQUEST = 0x7069
    }
}
