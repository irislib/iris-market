package to.iris.market

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import org.junit.Assert.assertEquals
import org.junit.Test

class PhotoPlaceTest {
    private val screen = Size(1000f, 2000f)
    private val wide = Size(2000f, 1000f)
    private val tall = Size(1000f, 2000f)

    @Test fun whatIsUnderTheFingersStaysThere() {
        val at = Offset(200f, -300f)
        val place = PhotoPlace().zoomed(2f, at, Offset.Zero, tall, screen)
        assertEquals(2f, place.scale, 0f)
        // The spot was 200, -300 from the middle before, and still is.
        assertEquals(at, place.offset + at * place.scale)
    }

    @Test fun aPhotoCannotBeDraggedPastItsEdge() {
        val far = PhotoPlace(2f).zoomed(1f, Offset.Zero, Offset(9000f, -9000f), tall, screen)
        assertEquals(Offset(500f, -1000f), far.offset)
        // A wide photo is only half as high as the screen when it is twice as large, so it stays in the middle.
        val flat = PhotoPlace(2f).zoomed(1f, Offset.Zero, Offset(9000f, -9000f), wide, screen)
        assertEquals(500f, flat.offset.x, 0f)
        assertEquals(0f, flat.offset.y, 0f)
    }

    @Test fun zoomingStopsAtBothEndsAndTheWholePhotoIsCentred() {
        assertEquals(PhotoPlace.CLOSEST, PhotoPlace(5f).zoomed(4f, Offset.Zero, Offset.Zero, tall, screen).scale, 0f)
        val back = PhotoPlace(2f, Offset(500f, 900f)).zoomed(0.1f, Offset(50f, 50f), Offset.Zero, tall, screen)
        assertEquals(1f, back.scale, 0f)
        assertEquals(0f, back.offset.getDistance(), 0f)
    }
}
