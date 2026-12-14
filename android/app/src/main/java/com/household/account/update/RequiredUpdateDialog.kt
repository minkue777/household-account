package com.household.account.update

import android.app.Dialog
import android.graphics.Color
import android.view.View
import android.view.ViewGroup
import android.view.Window
import android.widget.Button
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.graphics.drawable.toDrawable
import com.household.account.BuildConfig
import com.household.account.R
import kotlin.math.roundToInt

internal class RequiredUpdateDialog(
    activity: AppCompatActivity,
    version: String,
    onUpdate: () -> Unit
) : Dialog(activity) {
    var onFocus: (() -> Unit)? = null
    private val message: TextView
    private val action: Button

    init {
        requestWindowFeature(Window.FEATURE_NO_TITLE)
        setCancelable(false)
        setCanceledOnTouchOutside(false)
        setContentView(R.layout.required_update)
        findViewById<View>(R.id.updateCard).clipToOutline = true
        window?.apply {
            setBackgroundDrawable(Color.TRANSPARENT.toDrawable())
            setDimAmount(0.52f)
            val display = context.resources.displayMetrics
            val width = activity.window.decorView.width.takeIf { it > 0 } ?: display.widthPixels
            setLayout(minOf(width * 0.89f, 360 * display.density).roundToInt(), ViewGroup.LayoutParams.WRAP_CONTENT)
        }
        findViewById<TextView>(R.id.installedVersion).text = BuildConfig.VERSION_NAME
        findViewById<TextView>(R.id.updateVersion).text = version
        message = findViewById(R.id.updateMessage)
        action = findViewById(R.id.updateAction)
        action.setOnClickListener { onUpdate() }
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) onFocus?.invoke()
    }

    fun render(allowed: Boolean, installing: Boolean, failed: Boolean) {
        val (body, label) = when {
            installing -> R.string.update_installing_hint to R.string.update_installing
            !allowed -> R.string.update_permission_hint to R.string.update_permission
            failed -> R.string.update_retry_hint to R.string.update_retry
            else -> R.string.update_ready_hint to R.string.update_now
        }
        message.setText(body)
        action.setText(label)
        action.isEnabled = !installing
    }
}
