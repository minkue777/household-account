package com.household.account.startup

import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.util.AttributeSet
import android.view.View
import android.view.ViewGroup
import android.view.animation.LinearInterpolator
import android.widget.FrameLayout
import com.household.account.R
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.roundToInt
import kotlin.random.Random

private const val ANIMATION_SECONDS = 3

/** 이름은 기존 세션에서 즉시 표시하고 장식만 움직입니다. 화면 종료는 웹 준비 신호가 결정합니다. */
class WinterStartupLayout(context: Context, attrs: AttributeSet) : FrameLayout(context, attrs) {
    private val density = resources.displayMetrics.density
    private val scene by lazy { requireNotNull(context.getDrawable(R.drawable.startup_night)) }
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val flakes = FloatArray(120).also { values ->
        val random = Random(25)
        for (i in values.indices) values[i] = random.nextFloat()
    }
    private val dots by lazy { findViewById<ViewGroup>(R.id.startupDots) }
    private val motion = ValueAnimator.ofFloat(0f, 1f).apply {
        duration = ANIMATION_SECONDS * 1_000L
        interpolator = LinearInterpolator()
        addUpdateListener {
            val elapsedSeconds = it.animatedFraction * ANIMATION_SECONDS
            for (i in 0 until dots.childCount) {
                val lift = (0.5 + 0.5 * cos(2 * PI * (elapsedSeconds - i / 3f))).toFloat()
                dots.getChildAt(i).apply {
                    alpha = .53f + .47f * lift
                    translationY = -3 * density * lift
                }
            }
            invalidate()
        }
    }

    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        val width = MeasureSpec.getSize(widthMeasureSpec)
        val height = MeasureSpec.getSize(heightMeasureSpec)
        val short = height <= 450 * density
        val maxWidth = width - paddingLeft - paddingRight
        val artWidth = if (short) minOf(width * .64f, height * .55f)
            else minOf(width * .91f, height * .43f, 384 * density)
        findViewById<View>(R.id.startupArtwork).layoutParams.apply {
            this.width = artWidth.roundToInt().coerceAtMost(maxWidth).coerceAtLeast(1)
            this.height = (this.width * 5f / 8).roundToInt()
        }
        val content = findViewById<View>(R.id.startupContent)
        (content.layoutParams as LayoutParams).bottomMargin = (height * .063f).roundToInt()
        (dots.layoutParams as LayoutParams).bottomMargin =
            ((height * (if (short) .04f else .07f)).roundToInt() - paddingBottom).coerceAtLeast(0)
        super.onMeasure(widthMeasureSpec, heightMeasureSpec)
    }

    override fun onVisibilityAggregated(isVisible: Boolean) {
        super.onVisibilityAggregated(isVisible)
        if (isVisible && ValueAnimator.areAnimatorsEnabled()) motion.start() else motion.cancel()
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        scene.setBounds(0, 0, width, height)
        scene.draw(canvas)
        val progress = motion.animatedFraction
        paint.color = Color.WHITE
        for (i in flakes.indices step 3) {
            val x = flakes[i] * (width + 24 * density) - 24 * density * progress
            val y = flakes[i + 1] * (height + 48 * density) - 48 * density * (1 - progress)
            paint.alpha = (85 + 140 * flakes[i + 2]).toInt()
            canvas.drawCircle(x, y, (.6f + flakes[i + 2]) * density, paint)
        }
        val flight = progress * ANIMATION_SECONDS - .16f
        if (flight > 0 && flight < 1) {
            val x = width * .53f - 115 * density * flight
            val y = height * .11f + 61 * density * flight
            for (i in 0..28) {
                paint.alpha = ((28 - i) * 8 * kotlin.math.sin(PI * flight)).toInt()
                canvas.drawCircle(x + density * 1.8f * i, y - density * i, density, paint)
            }
        }
    }
}
