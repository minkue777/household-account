package com.household.account.startup

import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Shader
import android.graphics.drawable.BitmapDrawable
import android.util.AttributeSet
import android.util.TypedValue
import android.view.View
import android.view.animation.LinearInterpolator
import android.view.animation.PathInterpolator
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.TextView
import com.household.account.R
import kotlin.math.abs
import kotlin.math.roundToInt
import kotlin.random.Random

/** 한 번의 시작에는 한 세트만 표시합니다. 종료 시점은 웹 준비 신호가 결정합니다. */
class StartupLayout(context: Context, attrs: AttributeSet) : FrameLayout(context, attrs) {
    private val density = resources.displayMetrics.density
    private val picture by lazy { findViewById<ImageView>(R.id.startupArtwork) }
    private val title by lazy { findViewById<TextView>(R.id.startupHouseholdName) }
    private val subtitle by lazy { findViewById<TextView>(R.id.startupSubtitle) }
    private var bundledScene = true
    var onReleased: (() -> Unit)? = null

    fun release(fade: Boolean = false) {
        // 준비된 웹 화면은 즉시 사용할 수 있게 하고 그 위의 시작 그림만 걷습니다.
        isClickable = false
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        if (fade && isShown && ValueAnimator.areAnimatorsEnabled()) {
            animate().alpha(0f).setDuration(150L).withEndAction { clearArtwork() }
        } else {
            animate().cancel()
            clearArtwork()
        }
    }

    private fun clearArtwork() {
        visibility = View.GONE
        alpha = 1f
        picture.setImageDrawable(null)
        background = null
        title.text = null
        onReleased?.invoke()
    }

    fun bind(householdName: String?, scene: Bitmap? = null, artwork: Bitmap? = null) {
        isClickable = true
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_AUTO
        title.text = householdName?.takeIf { it.isNotBlank() } ?: context.getString(R.string.app_name)
        if (scene != null && artwork != null) {
            background = BitmapDrawable(resources, scene)
            picture.setImageBitmap(artwork)
            bundledScene = false
        } else {
            setBackgroundResource(R.drawable.startup_night)
            picture.setImageResource(R.drawable.startup_illustration)
            bundledScene = true
        }
    }

    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        if (picture.drawable == null) bind(null)
        val w = MeasureSpec.getSize(widthMeasureSpec)
        val h = MeasureSpec.getSize(heightMeasureSpec)
        val short = h <= 450 * density
        val ratio = picture.drawable.intrinsicWidth.toFloat() / picture.drawable.intrinsicHeight
        val maxHeight = h * (if (short) .39f else .28f)
        val artWidth = if (short) minOf(w * .64f, h * .39f) else minOf(w * .68f, maxHeight * ratio, 324 * density)
        picture.layoutParams.apply {
            width = artWidth.roundToInt().coerceAtMost(w - paddingLeft - paddingRight).coerceAtLeast(1)
            height = minOf(width / ratio, maxHeight).roundToInt().coerceAtLeast(1)
        }
        val titleSize = if (short) 25 * density else minOf(w * .106f, h * .0575f, 44 * density).coerceAtLeast(24 * density)
        val subtitleSize = if (short) 13 * density else minOf(w * .0397f, h * .023f, 17 * density).coerceAtLeast(12 * density)
        title.setTextSize(TypedValue.COMPLEX_UNIT_PX, titleSize)
        subtitle.setTextSize(TypedValue.COMPLEX_UNIT_PX, subtitleSize)
        (title.layoutParams as MarginLayoutParams).apply {
            height = (titleSize * 1.22f).roundToInt()
            topMargin = (if (short) h * .014f else minOf(h * .04f, w * .08f)).roundToInt()
        }
        (subtitle.layoutParams as MarginLayoutParams).apply {
            height = (subtitleSize * 1.45f).roundToInt()
            topMargin = (if (short) 2 * density else minOf(w * .0225f, h * .014f)).roundToInt()
        }
        findViewById<View>(R.id.startupContent).translationY = -h * .063f
        super.onMeasure(widthMeasureSpec, heightMeasureSpec)
    }

    private val snow = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.WHITE }
    private val flakes = Random(25).run { FloatArray(72) { nextFloat() } }
    private val easeInOut = PathInterpolator(.42f, 0f, .58f, 1f)
    private val cometLength = 62 * density
    private val comet = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        strokeWidth = 2 * density
        shader = LinearGradient(0f, 0f, cometLength, 0f, 0xfffffad9.toInt(), 0x00fffad9, Shader.TileMode.CLAMP)
    }
    private val motion = ValueAnimator.ofFloat(0f, 1f).apply {
        duration = 3_000L
        interpolator = LinearInterpolator()
        addUpdateListener { this@StartupLayout.invalidate() }
    }

    override fun onVisibilityAggregated(isVisible: Boolean) {
        super.onVisibilityAggregated(isVisible)
        if (isVisible && ValueAnimator.areAnimatorsEnabled()) motion.start() else motion.cancel()
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        if (!motion.isRunning) return
        val progress = motion.animatedFraction
        drawComet(canvas, progress * motion.duration)
        if (!bundledScene) return
        for (i in flakes.indices step 3) {
            val x = flakes[i] * (width + 24 * density) - 24 * density * progress
            val y = flakes[i + 1] * (height + 48 * density) - 48 * density * (1 - progress)
            snow.alpha = (75 + 105 * flakes[i + 2]).toInt()
            canvas.drawCircle(x, y, (.6f + flakes[i + 2]) * density, snow)
        }
    }

    private fun drawComet(canvas: Canvas, elapsedMs: Float) {
        val t = (elapsedMs - 800f) / 1_000f
        if (t <= 0f || t >= 1f) return
        val distance = easeInOut.getInterpolation(t) * density
        comet.alpha = (255 * easeInOut.getInterpolation(1f - abs(2 * t - 1f))).roundToInt()
        canvas.save()
        canvas.translate(width * .53f - 115 * distance, height * .11f + density + 61 * distance)
        canvas.rotate(-28f)
        canvas.drawLine(0f, 0f, cometLength, 0f, comet)
        canvas.restore()
    }
}
