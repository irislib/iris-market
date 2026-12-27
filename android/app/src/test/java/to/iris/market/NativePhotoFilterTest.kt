package to.iris.market

import org.junit.Assert.*
import org.junit.Test

class NativePhotoFilterTest {
    @Test fun onlyUnfilteredSellingHomeDefaultsToPhotos() {
        assertFalse(NativePhotoFilter.includes(null,null,"","offer",false))
        assertTrue(NativePhotoFilter.includes("https://photos.invalid/lamp.jpg",null,"","offer",false))
        for ((query,side,map) in listOf(Triple("lamp","offer",false),Triple("","request",false),Triple("","offer",true))) {
            assertTrue(NativePhotoFilter.includes(null,null,query,side,map))
            assertFalse(NativePhotoFilter.includes(null,true,query,side,map))
        }
        assertTrue(NativePhotoFilter.includes(null,null,"","offer",false,photoless=true))
        assertFalse(NativePhotoFilter.includes(null,true,"","offer",false,photoless=true))
        assertTrue(NativePhotoFilter.includes(null,false,"","offer",false))
        assertTrue(NativePhotoFilter.wantsPhotos(null," \n","offer",false))
        assertEquals(false,NativePhotoFilter.resolved(null,false) { false })
        assertNull(NativePhotoFilter.resolved(null,false) { true })
        assertNull(NativePhotoFilter.resolved(null,true) { false })
        assertEquals(true,NativePhotoFilter.resolved(true,false) { false })
        // Something else in the status, such as a saved setting, never ends the loading.
        var underway=true
        for((status,expected) in listOf("Opening your market…" to true,"Connecting" to true,"Settings saved" to true,"Connected" to false,
            "Profile saved" to false,"Refreshing" to true,"Offline · reconnecting" to false,"Connecting" to true,"Could not connect · retrying" to false)) {
            underway=NativePhotoFilter.underway(underway,status);assertEquals(status,expected,underway)
        }
        assertTrue(NativePhotoFilter.loading(true,searching=false,browsing=false))
        assertTrue(NativePhotoFilter.loading(false,searching=true,browsing=true))
        assertFalse(NativePhotoFilter.loading(true,searching=true,browsing=false))
        assertFalse(NativePhotoFilter.loading(false,searching=false,browsing=true))
    }
}
