package to.iris.market

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.ImageFormat
import android.graphics.SurfaceTexture
import android.hardware.camera2.*
import android.media.ImageReader
import android.net.Uri
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import android.view.Surface
import android.view.TextureView
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.google.zxing.*
import com.google.zxing.common.HybridBinarizer
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.nio.ByteBuffer
import java.util.concurrent.atomic.AtomicBoolean

/** Bulk-copies the Y luminance plane from a YUV_420_888 buffer into a reusable byte array. */
internal fun copyYPlane(buffer: ByteBuffer, width: Int, height: Int, rowStride: Int, pixelStride: Int, dest: ByteArray) {
    val src = buffer.duplicate()
    if (pixelStride == 1) {
        if (rowStride == width) {
            src.position(0)
            src.get(dest, 0, width * height)
        } else {
            for (y in 0 until height) {
                src.position(y * rowStride)
                src.get(dest, y * width, width)
            }
        }
    } else {
        for (y in 0 until height) {
            val rowOffset = y * rowStride
            val destOffset = y * width
            for (x in 0 until width) {
                dest[destOffset + x] = src.get(rowOffset + x * pixelStride)
            }
        }
    }
}

/** Decode a single luminance frame using the same reader for successive camera frames. */
internal class CameraQRDecoder {
    private val reader = MultiFormatReader().apply {
        setHints(mapOf(DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE), DecodeHintType.TRY_HARDER to true))
    }

    fun decode(bytes: ByteArray, width: Int, height: Int): String? {
        // QR codes are rotation-invariant via finder patterns; a single pass suffices.
        val source = PlanarYUVLuminanceSource(bytes, width, height, 0, 0, width, height, false)
        return try {
            reader.decodeWithState(BinaryBitmap(HybridBinarizer(source))).text
        } catch (_: ReaderException) {
            null
        } finally {
            reader.reset()
        }
    }
}

/** Frames stay on this device and are discarded after decoding. */
private class LocalCameraQR(private val context:Context,private val result:(String)->Unit,private val failure:()->Unit):TextureView.SurfaceTextureListener {
    private val thread=HandlerThread("market-qr").apply{start()}
    private val handler=Handler(thread.looper)
    private val main=Handler(Looper.getMainLooper())
    private val closed=AtomicBoolean(false)
    private val delivered=AtomicBoolean(false)
    private var camera:CameraDevice?=null
    private var capture:CameraCaptureSession?=null
    private var reader:ImageReader?=null
    private var preview:Surface?=null
    private val decoder = CameraQRDecoder()
    private var yBuffer = ByteArray(0)
    private var lastDecodeMs = 0L
    override fun onSurfaceTextureAvailable(texture:SurfaceTexture,width:Int,height:Int){
        handler.post {
            if(closed.get())return@post
            try {
                val manager=context.getSystemService(Context.CAMERA_SERVICE) as CameraManager
                val id=manager.cameraIdList.firstOrNull{manager.getCameraCharacteristics(it).get(CameraCharacteristics.LENS_FACING)==CameraCharacteristics.LENS_FACING_BACK}?:manager.cameraIdList.firstOrNull()?:error("No camera")
                val sizes=manager.getCameraCharacteristics(id).get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)?.getOutputSizes(ImageFormat.YUV_420_888)?:error("Unsupported camera")
                val size=sizes.filter{it.width<=1280&&it.height<=1280}.minByOrNull{kotlin.math.abs(it.width-640)+kotlin.math.abs(it.height-480)}?:sizes.minByOrNull{it.width.toLong()*it.height}?:error("No image size")
                texture.setDefaultBufferSize(size.width,size.height);preview=Surface(texture)
                reader=ImageReader.newInstance(size.width,size.height,ImageFormat.YUV_420_888,2).also{input->input.setOnImageAvailableListener({source->
                    val image=runCatching{source.acquireLatestImage()}.getOrNull()?:return@setOnImageAvailableListener
                    try {
                        if(closed.get()||delivered.get())return@setOnImageAvailableListener
                        val now = SystemClock.elapsedRealtime()
                        if (now - lastDecodeMs < 100L) return@setOnImageAvailableListener
                        lastDecodeMs = now
                        val plane = image.planes[0]
                        val needed = image.width * image.height
                        if (yBuffer.size != needed) yBuffer = ByteArray(needed)
                        copyYPlane(plane.buffer, image.width, image.height, plane.rowStride, plane.pixelStride, yBuffer)
                        val value = decoder.decode(yBuffer, image.width, image.height)
                        value?.let{if(delivered.compareAndSet(false,true))main.post{if(!closed.get())result(it)}}
                    } finally {image.close()}
                },handler)}
                if(ContextCompat.checkSelfPermission(context,Manifest.permission.CAMERA)!=PackageManager.PERMISSION_GRANTED){fail();return@post}
                manager.openCamera(id,object:CameraDevice.StateCallback(){
                    override fun onOpened(device:CameraDevice){if(closed.get()){device.close();return};camera=device
                        device.createCaptureSession(listOf(requireNotNull(preview),requireNotNull(reader).surface),object:CameraCaptureSession.StateCallback(){
                            override fun onConfigured(session:CameraCaptureSession){if(closed.get()){session.close();return};capture=session
                                val request=device.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW).apply{addTarget(requireNotNull(preview));addTarget(requireNotNull(reader).surface);set(CaptureRequest.CONTROL_AF_MODE,CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE)}.build()
                                session.setRepeatingRequest(request,null,handler)
                            }
                            override fun onConfigureFailed(session:CameraCaptureSession){fail()}
                        },handler)
                    }
                    override fun onDisconnected(device:CameraDevice){device.close();fail()}
                    override fun onError(device:CameraDevice,error:Int){device.close();fail()}
                },handler)
            }catch(_:Exception){fail()}
        }
    }
    private fun fail(){if(!closed.get())main.post{if(!closed.get())failure()}}
    fun close(){if(!closed.compareAndSet(false,true))return;handler.post{runCatching{capture?.stopRepeating()};capture?.close();camera?.close();reader?.close();preview?.release();thread.quitSafely()}}
    override fun onSurfaceTextureDestroyed(texture:SurfaceTexture):Boolean{close();return true}
    override fun onSurfaceTextureSizeChanged(texture:SurfaceTexture,width:Int,height:Int){}
    override fun onSurfaceTextureUpdated(texture:SurfaceTexture){}
}

@Composable internal fun LocalQRScannerDialog(title: String, invalid: String, cameraHint: String,
    normalize: (String) -> String?, onValue: (String) -> Unit, close: () -> Unit) {
    val latestNormalize by rememberUpdatedState(normalize)
    val handleValue by rememberUpdatedState(onValue)
    val dismiss by rememberUpdatedState(close)
    val scope = rememberCoroutineScope()
    val context=LocalContext.current
    val lifecycle=LocalLifecycleOwner.current.lifecycle
    var resumed by remember(lifecycle){mutableStateOf(lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED))}
    DisposableEffect(lifecycle){val observer=LifecycleEventObserver{_,_->resumed=lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)};lifecycle.addObserver(observer);onDispose{lifecycle.removeObserver(observer)}}
    var allowed by remember{mutableStateOf(ContextCompat.checkSelfPermission(context,Manifest.permission.CAMERA)==PackageManager.PERMISSION_GRANTED)}
    var error by remember{mutableStateOf("")}
    val permission=rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()){granted->allowed=granted;if(!granted)error="Camera access is off. $cameraHint"}
    // Back from the phone's settings, where the camera may have been turned on.
    LaunchedEffect(resumed){if(resumed&&!allowed&&ContextCompat.checkSelfPermission(context,Manifest.permission.CAMERA)==PackageManager.PERMISSION_GRANTED){allowed=true;error=""}}
    LaunchedEffect(Unit){if(!allowed)permission.launch(Manifest.permission.CAMERA)}
    Dialog(onDismissRequest=close,properties=DialogProperties(usePlatformDefaultWidth=false)) {
        Surface(Modifier.fillMaxWidth().padding(20.dp),shape=MaterialTheme.shapes.large){Column(Modifier.padding(24.dp),verticalArrangement=Arrangement.spacedBy(16.dp)){
            Text(title,style=MaterialTheme.typography.titleLarge)
            if(allowed&&resumed&&error.isBlank()){
                val camera = remember(title) { LocalCameraQR(context, { raw ->
                    scope.launch(Dispatchers.Default) {
                        val value = latestNormalize(raw)
                        withContext(Dispatchers.Main.immediate) {
                            if (value == null) error = invalid
                            else { handleValue(value); dismiss() }
                        }
                    }
                }, { error = "Camera unavailable. $cameraHint" }) }
                DisposableEffect(camera){onDispose{camera.close()}}
                AndroidView(factory={TextureView(it).apply{surfaceTextureListener=camera}},modifier=Modifier.fillMaxWidth().height(320.dp))
            }
            Text(error.ifBlank{"Place the QR code inside the camera view."},style=MaterialTheme.typography.bodyMedium)
            // Once refused, only the phone's settings can turn the camera back on.
            if (error.isNotBlank()) TextButton(onClick = {
                if (allowed) error = ""
                else context.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}")))
            }) { Text(if (allowed) "Try again" else "Turn it on in Settings") }
            TextButton(onClick=close){Text("Cancel")}
        }}
    }
}
