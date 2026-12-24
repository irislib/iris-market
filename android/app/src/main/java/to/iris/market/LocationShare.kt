package to.iris.market

import android.Manifest
import android.annotation.SuppressLint
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.os.Looper
import android.os.SystemClock
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.abs

/** The [order] whose people can follow this phone now. [error] says why sharing for [failed] did not start or go on. */
internal data class LocationShareState(val order: String? = null, val failed: String? = null, val error: String? = null)

/**
 * Shares this phone's position with the people in one order, only after the person taps the button.
 * Goes on while they use a map app, always with a notification. Ends on Stop, when the order is done, or after an hour.
 */
internal class LocationShare(private val context: Context, private val scope: CoroutineScope, private val model: MarketModel) : LocationListener {
    private val mutable = MutableStateFlow(LocationShareState())
    val state = mutable.asStateFlow()
    private val manager = context.getSystemService(Context.LOCATION_SERVICE) as LocationManager
    private var owner = ""
    private var stop: String? = null
    private var sentAt = 0L
    private var latest: Location? = null
    private var clock: Job? = null

    fun allowed(): Boolean = granted(Manifest.permission.ACCESS_FINE_LOCATION) || granted(Manifest.permission.ACCESS_COARSE_LOCATION)
    private fun granted(name: String) = ContextCompat.checkSelfPermission(context, name) == PackageManager.PERMISSION_GRANTED
    fun refused(order: String) { mutable.value = LocationShareState(state.value.order, order, "Allow location access in system settings to share your position.") }

    @SuppressLint("MissingPermission")
    fun start(order: MarketOrder) {
        if (state.value.order == order.id) return
        end()
        val providers = (if (granted(Manifest.permission.ACCESS_FINE_LOCATION)) listOf(LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER) else listOf(LocationManager.NETWORK_PROVIDER))
            .filter { runCatching { manager.isProviderEnabled(it) }.getOrDefault(false) }
        if (!allowed()) { refused(order.id); return }
        if (providers.isEmpty()) { mutable.value = LocationShareState(failed = order.id, error = "Turn on location services to share your position."); return }
        owner = model.state.value.publicKey; stop = order.shareTo; sentAt = 0; latest = null
        try {
            running = this
            // The notification keeps this going behind other apps, and says so all the time.
            ContextCompat.startForegroundService(context, Intent(context, LocationShareService::class.java))
            providers.forEach { manager.requestLocationUpdates(it, 15_000L, 10f, this, Looper.getMainLooper()) }
        } catch (_: RuntimeException) {
            end(); mutable.value = LocationShareState(failed = order.id, error = "Could not share your position. Try again."); return
        }
        mutable.value = LocationShareState(order.id)
        val ends = SystemClock.elapsedRealtime() + 60 * 60 * 1000L
        clock = scope.launch { while (state.value.order == order.id) { delay(5_000); if (SystemClock.elapsedRealtime() >= ends) end() else follow() } }
    }
    fun end(error: String? = null) {
        val id = state.value.order
        clock?.cancel(); clock = null; latest = null
        runCatching { manager.removeUpdates(this) }
        if (running === this) running = null
        context.stopService(Intent(context, LocationShareService::class.java))
        mutable.value = LocationShareState(failed = id, error = error)
        if (id != null && order(id)?.terminal == false) model.updateOrder(id, JSONObject().put("location", JSONObject.NULL), onError = {})
    }
    private fun order(id: String): MarketOrder? = model.state.value.takeIf { it.publicKey == owner }?.orders?.firstOrNull { it.id == id }
    /** Goes on to the next stop, so the customer can follow the whole trip, and ends with the order. */
    private fun follow() {
        val next = state.value.order?.let(::order)?.shareTo ?: return end()
        if (next != stop) { stop = next; sentAt = 0 }
        // Movement is all the phone reports. Someone waiting at a counter is still there, but not for ever when the signal is gone.
        val position = latest ?: return
        if ((sentAt == 0L || SystemClock.elapsedRealtime() - sentAt >= 30_000) && SystemClock.elapsedRealtimeNanos() - position.elapsedRealtimeNanos < 600_000_000_000L) send(position)
    }
    override fun onLocationChanged(location: Location) {
        if (SystemClock.elapsedRealtimeNanos() - location.elapsedRealtimeNanos !in 0L until 120_000_000_000L) return
        if (!location.latitude.isFinite() || !location.longitude.isFinite() || abs(location.latitude) > 90 || abs(location.longitude) > 180) return
        latest = location
        if (sentAt == 0L || SystemClock.elapsedRealtime() - sentAt >= 15_000) send(location)
    }
    private fun send(location: Location) {
        val id = state.value.order ?: return
        sentAt = SystemClock.elapsedRealtime()
        model.updateOrder(id, JSONObject().put("location", JSONObject().put("coordinates", JSONArray(listOf(location.longitude, location.latitude))).put("stopId", stop)),
            onError = { if (state.value.order == id) end(if (order(id)?.shareTo == null) null else "Location sharing stopped. Try again.") })
    }
    override fun onProviderEnabled(provider: String) {}
    override fun onProviderDisabled(provider: String) {}
    @Deprecated("Deprecated in Android") override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) {}

    companion object {
        /** The share the notification belongs to. */
        internal var running: LocationShare? = null
    }
}

/** Holds the notification while a position is shared. */
class LocationShareService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == STOP) { LocationShare.running?.end(); stopSelf(); return START_NOT_STICKY }
        getSystemService(NotificationManager::class.java).createNotificationChannel(NotificationChannel("live-location", "Live location", NotificationManager.IMPORTANCE_LOW))
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_IMMUTABLE)
        val stop = PendingIntent.getService(this, 1, Intent(this, LocationShareService::class.java).setAction(STOP), PendingIntent.FLAG_IMMUTABLE)
        val notification = NotificationCompat.Builder(this, "live-location").setSmallIcon(R.drawable.ic_notification).setContentTitle("Sharing your location")
            .setContentText("Only the people in this order can see it.").setOngoing(true).setContentIntent(open).addAction(0, "Stop sharing", stop)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE).build()
        try { ServiceCompat.startForeground(this, 7, notification, if (Build.VERSION.SDK_INT >= 29) ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION else 0) }
        catch (_: RuntimeException) { LocationShare.running?.end("Could not share your position. Try again."); stopSelf() }
        if (LocationShare.running == null) stopSelf()
        return START_NOT_STICKY
    }
    /** Closing the app ends it. */
    override fun onTaskRemoved(rootIntent: Intent?) { LocationShare.running?.end(); stopSelf() }
    private companion object { const val STOP = "to.iris.market.STOP_SHARING" }
}
