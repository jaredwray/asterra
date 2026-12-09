package org.asterra.privacy

import android.app.Activity
import android.view.WindowManager
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin

@InvokeArg
class SetCoverArgs {
    var enabled: Boolean = false
}

// While the app lock is on, FLAG_SECURE hides the window in the app switcher and in screenshots.
@TauriPlugin
class PrivacyPlugin(private val activity: Activity) : Plugin(activity) {
    @Command
    fun setCover(invoke: Invoke) {
        val args = invoke.parseArgs(SetCoverArgs::class.java)
        activity.runOnUiThread {
            if (args.enabled) {
                activity.window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
            } else {
                activity.window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
            }
            invoke.resolve()
        }
    }
}
