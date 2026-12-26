// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

package dev.stratomicon.app

import android.graphics.Color
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.lifecycle.Lifecycle
import java.lang.ref.WeakReference

class MainActivity : TauriActivity() {
  companion object {
    private const val BACK_NAVIGATION_TIMEOUT_MS = 500L
  }

  private val mainHandler = Handler(Looper.getMainLooper())
  private var backNavigationInFlight = false
  private var backNavigationGeneration = 0L
  private var pendingBackTimeout: Runnable? = null
  private var activeWebViewRef: WeakReference<WebView>? = null

  override fun onCreate(savedInstanceState: Bundle?) {
    val chromeBackground = Color.parseColor("#0F1318")
    enableEdgeToEdge(
      statusBarStyle = SystemBarStyle.dark(chromeBackground),
      navigationBarStyle = SystemBarStyle.dark(chromeBackground),
    )
    super.onCreate(savedInstanceState)

    val contentView = findViewById<View>(android.R.id.content)
    contentView.setBackgroundColor(chromeBackground)
    ViewCompat.setOnApplyWindowInsetsListener(contentView) { view, windowInsets ->
      val insets = windowInsets.getInsets(
        WindowInsetsCompat.Type.systemBars() or
          WindowInsetsCompat.Type.displayCutout() or
          WindowInsetsCompat.Type.ime()
      )
      view.setPadding(insets.left, insets.top, insets.right, insets.bottom)
      WindowInsetsCompat.CONSUMED
    }
    ViewCompat.requestApplyInsets(contentView)
    registerBackNavigationBridge()
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    activeWebViewRef = WeakReference(webView)
  }

  override fun onPause() {
    cancelInFlightBackNavigation()
    super.onPause()
  }

  override fun onDestroy() {
    cancelInFlightBackNavigation()
    activeWebViewRef = null
    super.onDestroy()
  }

  private fun cancelPendingBackTimeout() {
    val runnable = pendingBackTimeout
    if (runnable != null) {
      mainHandler.removeCallbacks(runnable)
      pendingBackTimeout = null
    }
  }

  private fun cancelInFlightBackNavigation() {
    backNavigationGeneration += 1L
    backNavigationInFlight = false
    cancelPendingBackTimeout()
  }

  private fun registerBackNavigationBridge() {
    onBackPressedDispatcher.addCallback(
      this,
      object : OnBackPressedCallback(true) {
        override fun handleOnBackPressed() {
          if (backNavigationInFlight) {
            return
          }
          val webView = resolveActiveWebView()
          if (webView == null) {
            dispatchDefaultBack(this)
            return
          }
          backNavigationInFlight = true
          backNavigationGeneration += 1L
          val requestGeneration = backNavigationGeneration
          cancelPendingBackTimeout()
          val activityRef = WeakReference(this@MainActivity)
          val callbackRef = WeakReference<OnBackPressedCallback>(this)
          val timeoutRunnable = Runnable {
            val activity = activityRef.get() ?: return@Runnable
            if (
              !activity.backNavigationInFlight ||
              requestGeneration != activity.backNavigationGeneration
            ) {
              return@Runnable
            }
            activity.backNavigationGeneration += 1L
            activity.backNavigationInFlight = false
            activity.pendingBackTimeout = null
            val callback = callbackRef.get()
            if (callback != null) {
              activity.dispatchDefaultBack(callback)
            }
          }
          pendingBackTimeout = timeoutRunnable
          mainHandler.postDelayed(timeoutRunnable, BACK_NAVIGATION_TIMEOUT_MS)
          try {
            webView.evaluateJavascript(
              "Boolean(window.__stratomiconHandleBack && window.__stratomiconHandleBack())"
            ) { result ->
              val activity = activityRef.get() ?: return@evaluateJavascript
              activity.runOnUiThread {
                if (
                  !activity.backNavigationInFlight ||
                  requestGeneration != activity.backNavigationGeneration
                ) {
                  return@runOnUiThread
                }
                activity.cancelPendingBackTimeout()
                activity.backNavigationInFlight = false
                if (result != "true") {
                  val callback = callbackRef.get()
                  if (callback != null) {
                    activity.dispatchDefaultBack(callback)
                  }
                }
              }
            }
          } catch (_: RuntimeException) {
            cancelInFlightBackNavigation()
            dispatchDefaultBack(this)
          }
        }
      },
    )
  }

  private fun dispatchDefaultBack(callback: OnBackPressedCallback) {
    if (
      isFinishing ||
      isDestroyed ||
      !lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)
    ) {
      return
    }
    callback.isEnabled = false
    try {
      onBackPressedDispatcher.onBackPressed()
    } finally {
      callback.isEnabled = true
    }
  }

  private fun resolveActiveWebView(): WebView? {
    val retained = activeWebViewRef?.get()
    if (retained != null && retained.isAttachedToWindow && retained.isShown) {
      return retained
    }
    val discovered = findActiveWebView(window?.decorView)
    if (discovered != null) {
      activeWebViewRef = WeakReference(discovered)
    }
    return discovered
  }

  private fun findActiveWebView(root: View?): WebView? {
    if (root == null) {
      return null
    }
    val pending = ArrayDeque<View>()
    pending.addLast(root)
    while (pending.isNotEmpty()) {
      val current = pending.removeFirst()
      if (current is WebView && current.isAttachedToWindow && current.isShown) {
        return current
      }
      if (current is ViewGroup) {
        for (index in 0 until current.childCount) {
          current.getChildAt(index)?.let { child ->
            pending.addLast(child)
          }
        }
      }
    }
    return null
  }
}
