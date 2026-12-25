package to.iris.market

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.media.ExifInterface
import android.net.Uri
import android.provider.OpenableColumns
import org.json.JSONObject
import java.io.ByteArrayOutputStream

internal class PreparedListingFile(val data:ByteArray,val name:String,val mime:String) {
    /** A small picture for the screen. */
    fun thumbnail():Bitmap? {
        if(!mime.startsWith("image/"))return null
        val bounds=BitmapFactory.Options().apply {inJustDecodeBounds=true}
        BitmapFactory.decodeByteArray(data,0,data.size,bounds)
        var sample=1;while(maxOf(bounds.outWidth,bounds.outHeight)/(sample*2)>=480)sample*=2
        return BitmapFactory.decodeByteArray(data,0,data.size,BitmapFactory.Options().apply {inSampleSize=sample})
    }
}
internal data class ListingMediaUpload(val url:String,val fileLink:String,val name:String,val isImage:Boolean) {
    companion object {fun parse(raw:String):ListingMediaUpload {val json=JSONObject(raw);return ListingMediaUpload(json.getString("url"),json.getString("fileLink"),json.getString("name"),json.getBoolean("isImage"))}}
}
/** Resizes a photo and drops its metadata, such as where it was taken. Other files stay as they are. */
internal fun prepareListingFile(context:Context,uri:Uri,photoName:String?=null):PreparedListingFile {
    val resolver=context.contentResolver
    val mime=resolver.getType(uri) ?: if(photoName!=null) "image/*" else "application/octet-stream"
    val limit=(if(mime.startsWith("image/")) 32 else 8)*1024*1024
    val bytes=resolver.openInputStream(uri)?.use { input ->
        val output=ByteArrayOutputStream();val buffer=ByteArray(16384)
        while(true){val count=input.read(buffer);if(count<0)break;require(output.size()+count<=limit);output.write(buffer,0,count)}
        output.toByteArray()
    } ?: error("File unavailable")
    require(bytes.isNotEmpty())
    val name=photoName ?: resolver.query(uri,arrayOf(OpenableColumns.DISPLAY_NAME),null,null,null)?.use {if(it.moveToFirst())it.getString(0) else null} ?: "file"
    return if(mime.startsWith("image/"))preparePhoto(bytes,name) else PreparedListingFile(bytes,name,mime)
}
/** Upright, no larger than needed, and without where or when it was taken. */
internal fun preparePhoto(bytes:ByteArray,name:String):PreparedListingFile {
    val bounds=BitmapFactory.Options().apply {inJustDecodeBounds=true}
    BitmapFactory.decodeByteArray(bytes,0,bytes.size,bounds)
    require(bounds.outWidth>0&&bounds.outHeight>0&&bounds.outWidth.toLong()*bounds.outHeight<=64_000_000)
    var sample=1;while(maxOf(bounds.outWidth,bounds.outHeight)/sample>2560)sample*=2
    val decoded=BitmapFactory.decodeByteArray(bytes,0,bytes.size,BitmapFactory.Options().apply {inSampleSize=sample}) ?: error("Photo unavailable")
    val transform=Matrix()
    val orientation=runCatching {ExifInterface(bytes.inputStream()).getAttributeInt(ExifInterface.TAG_ORIENTATION,ExifInterface.ORIENTATION_NORMAL)}.getOrDefault(1)
    when(orientation){2->transform.setScale(-1f,1f);3->transform.setRotate(180f);4->transform.setScale(1f,-1f);5->{transform.setRotate(90f);transform.postScale(-1f,1f)};6->transform.setRotate(90f);7->{transform.setRotate(270f);transform.postScale(-1f,1f)};8->transform.setRotate(270f)}
    val scale=minOf(1f,2560f/maxOf(decoded.width,decoded.height));transform.postScale(scale,scale)
    val prepared=Bitmap.createBitmap(decoded,0,0,decoded.width,decoded.height,transform,true)
    try {
        val output=ByteArrayOutputStream();check(prepared.compress(Bitmap.CompressFormat.JPEG,90,output));require(output.size()<=8*1024*1024)
        return PreparedListingFile(output.toByteArray(),name.substringBeforeLast('.',name)+".jpg","image/jpeg")
    } finally {if(prepared!==decoded)prepared.recycle();decoded.recycle()}
}
