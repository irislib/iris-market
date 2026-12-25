package to.iris.market

import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.RGBLuminanceSource
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class PaymentCodeQrTest {
    private fun code(length: Int) = "cashuB" + String(CharArray(length - 6) { "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz0123456789_-"[(it * 7 + it / 11) % 60] })
    /** Three points for each square, as on a small phone. */
    private fun read(code: String): String {
        val qr = requireNotNull(paymentCodeModules(code)); val size = qr.width * 3
        val points = IntArray(size * size) { if (qr[it % size / 3, it / size / 3]) 0xff000000.toInt() else 0xffffffff.toInt() }
        return QRCodeReader().decode(BinaryBitmap(HybridBinarizer(RGBLuminanceSource(size, size, points))), mapOf(DecodeHintType.TRY_HARDER to true)).text
    }
    @Test fun theOtherPersonsPhoneReadsTheSameCode() { for (length in listOf(300, 900, 1500)) assertEquals(code(length), read(code(length))) }
    @Test fun aCodeTooLongToReadFromAScreenHasNoPicture() { assertNull(paymentCodeModules(code(1501))); assertNull(paymentCodeModules("")) }
}
