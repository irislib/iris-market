package to.iris.market

import android.graphics.Bitmap
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class PhotoPagesTest {
    @get:Rule val compose = createComposeRule()
    private var closedAt by mutableStateOf<Int?>(null)

    private fun open() {
        val photos = (1..3).map { n -> PhotoItem("$n", null) { Bitmap.createBitmap(600, 800, Bitmap.Config.ARGB_8888).apply { eraseColor(0xff000000.toInt() or (n * 0x202020)) } } }
        compose.setContent { if (closedAt == null) PhotoPages("Lamp", photos, 0) { closedAt = it } }
        shows(1)
    }
    private fun shows(photo: Int) {
        compose.waitUntil(5_000) { compose.onAllNodesWithContentDescription("Photo $photo of 3").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithContentDescription("Lamp, photo $photo of 3").assertIsDisplayed()
    }
    private fun next() = compose.onNodeWithTag("photoPages").performTouchInput { swipeLeft() }

    @Test fun swipesThroughAllPhotosAndClosesOnTheLastOne() {
        open(); next(); shows(2); next(); shows(3)
        compose.onNodeWithContentDescription("Close photo").performClick()
        compose.waitForIdle()
        assertEquals(2, closedAt)
    }

    @Test fun aSwipeMovesAZoomedPhotoInsteadOfChangingIt() {
        open()
        val photo = compose.onNodeWithTag("photoPages")
        photo.performTouchInput { doubleClick(center) }; compose.waitForIdle()
        next(); shows(1)
        photo.performTouchInput { doubleClick(center) }; compose.waitForIdle()
        next(); shows(2)
    }

    @Test fun twoFingersZoomToo() {
        open()
        val photo = compose.onNodeWithTag("photoPages")
        photo.performTouchInput { pinch(center - Offset(40f, 0f), center - Offset(300f, 0f), center + Offset(40f, 0f), center + Offset(300f, 0f)) }
        next(); shows(1)
        photo.performTouchInput { pinch(center - Offset(400f, 0f), center - Offset(30f, 0f), center + Offset(400f, 0f), center + Offset(30f, 0f)) }
        next(); shows(2)
    }
}
