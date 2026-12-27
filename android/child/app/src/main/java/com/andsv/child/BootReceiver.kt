package com.andsv.child

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * Restart monitoring after the phone reboots or the app is updated, if the device has been paired.
 * Handles the standard BOOT_COMPLETED plus the non-standard power-on broadcasts some OEMs send
 * instead (e.g. Transsion/HTC "quickboot"), and MY_PACKAGE_REPLACED so an app update resumes
 * monitoring without the user reopening it.
 */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val action = intent.action
        val relevant = action == Intent.ACTION_BOOT_COMPLETED ||
            action == Intent.ACTION_LOCKED_BOOT_COMPLETED ||
            action == Intent.ACTION_MY_PACKAGE_REPLACED ||
            action == "android.intent.action.QUICKBOOT_POWERON" ||
            action == "com.htc.intent.action.QUICKBOOT_POWERON"
        if (relevant && Store(context).hasAnyPairedDestination) {
            // Register the watchdog first, so even if starting the service is refused from this
            // background state, the periodic job will revive monitoring shortly after.
            WatchdogWorker.schedulePeriodic(context)
            CaptureWorker.schedulePeriodic(context)
            OtaWorker.schedulePeriodic(context)
            AndsvService.start(context)
        }
    }
}
