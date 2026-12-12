package com.household.account.service

import android.app.Activity
import android.app.AlertDialog
import android.content.ContentValues
import android.database.sqlite.SQLiteDatabase
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.Gravity
import android.view.WindowManager
import android.widget.Button
import android.widget.FrameLayout
import com.household.account.R
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/** 기기 소유자가 시작한 짧은 진단 세션. 파일·백업·서버에 쓰지 않습니다. */
internal object NotificationDiagnostics {
    private const val WINDOW_MS = 10 * 60_000L
    private val handler = Handler(Looper.getMainLooper())
    private val expire = Runnable { stop() }
    private var expiresAt = 0L
    private var database: SQLiteDatabase? = null

    @Synchronized
    private fun active(): SQLiteDatabase? {
        if (database != null && SystemClock.elapsedRealtime() >= expiresAt) stop()
        return database
    }

    @Synchronized
    fun start() {
        stop()
        database = SQLiteDatabase.create(null).apply {
            execSQL("CREATE TABLE events (posted INTEGER, package TEXT, format TEXT, status TEXT)")
        }
        expiresAt = SystemClock.elapsedRealtime() + WINDOW_MS
        handler.postDelayed(expire, WINDOW_MS)
    }

    @Synchronized
    fun stop() {
        handler.removeCallbacks(expire)
        database?.close()
        database = null
    }

    @Synchronized
    fun record(packageName: String, posted: Long, format: () -> String): Entry? {
        val db = active() ?: return null
        val row = ContentValues().apply {
            put("posted", posted)
            put("package", packageName)
            put("format", format())
            put("status", "판정 중")
        }
        return Entry(db, db.insertOrThrow("events", null, row))
    }

    class Entry(private val db: SQLiteDatabase, private val id: Long) {
        fun update(status: String) {
            synchronized(NotificationDiagnostics) {
                if (active() === db) {
                    runCatching {
                        db.execSQL("UPDATE events SET status=? WHERE rowid=?", arrayOf<Any>(status, id))
                    }
                }
            }
        }
    }

    @Synchronized
    fun summary(): String {
        val db = active() ?: return ""
        val time = SimpleDateFormat("HH:mm:ss", Locale.KOREA)
        return db.rawQuery("SELECT posted,package,format,status FROM events ORDER BY rowid DESC LIMIT 100", null).use { rows ->
            buildString {
                while (rows.moveToNext()) {
                    append(time.format(Date(rows.getLong(0)))).append("  ").appendLine(rows.getString(1))
                    appendLine(rows.getString(3))
                    rows.getString(2).takeIf { it.isNotBlank() }?.let { appendLine(it) }
                    appendLine()
                }
            }
        }
    }

    fun attach(activity: Activity) {
        val button = Button(activity)
        var dialog: AlertDialog? = null
        fun refresh() {
            val running = active() != null
            button.text = if (running) "알림 진단 중 · 보기 / 종료" else "알림 진단"
            if (!running) dialog?.dismiss()
        }
        val checkExpiry = object : Runnable {
            override fun run() {
                if (!button.isAttachedToWindow) return
                refresh()
                if (active() != null) button.postDelayed(this, 1000L)
            }
        }
        button.setOnClickListener {
            val running = active() != null
            val builder = AlertDialog.Builder(activity)
            if (running) {
                builder.setTitle("알림 진단 중 · 최근 100건")
                    .setMessage(summary().ifBlank { "새로 도착한 알림이 없습니다." })
                    .setPositiveButton("종료하고 삭제") { _, _ -> stop(); refresh() }
                    .setNegativeButton("닫기", null)
            } else {
                builder.setTitle("10분 동안 알림을 진단할까요?")
                    .setMessage("알림 접근을 허용한 이 기기에서 모든 앱의 이름(패키지), 시각, 처리 결과와 가린 결제 형식을 메모리에 기록합니다. 진단 기록은 서버로 보내지 않으며 종료 시 삭제합니다. 기존 결제 자동 등록은 계속됩니다.")
                    .setPositiveButton("진단 시작") { _, _ ->
                        start()
                        button.removeCallbacks(checkExpiry)
                        checkExpiry.run()
                    }
                    .setNegativeButton("취소", null)
            }
            dialog = builder.create().apply {
                window?.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
                show()
            }
        }
        activity.findViewById<FrameLayout>(R.id.container).addView(button,
            FrameLayout.LayoutParams(FrameLayout.LayoutParams.WRAP_CONTENT,
                FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL))
        button.post(checkExpiry)
    }
}
