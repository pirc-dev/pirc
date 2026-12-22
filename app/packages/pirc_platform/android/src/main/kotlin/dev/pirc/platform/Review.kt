// The system's own request for a rating, for lib/app/rating.dart over
// 'dev.pirc.app/review': Play decides whether it shows, and says nothing
// of what the person did.
package dev.pirc.platform

import android.app.Activity
import android.content.Context
import com.google.android.play.core.review.ReviewManagerFactory
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel

class Review(private val context: Context, private val activity: () -> Activity?) : MethodChannel.MethodCallHandler {
    override fun onMethodCall(call: MethodCall, result: MethodChannel.Result) {
        if (call.method != "request") return result.notImplemented()
        val a = activity() ?: return result.success(false)
        val manager = ReviewManagerFactory.create(context)
        manager.requestReviewFlow().addOnCompleteListener { asked ->
            if (!asked.isSuccessful) return@addOnCompleteListener result.success(false)
            manager.launchReviewFlow(a, asked.result).addOnCompleteListener { result.success(true) }
        }
    }
}
