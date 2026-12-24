package to.iris.market

import android.view.ViewGroup
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.setValue

/**
 * All web pages of the app share a process that the system may stop, for example when memory runs low.
 * Its pages cannot be used again, and one that ignores this closes the app. Key a page by `current` to get a new one.
 */
internal class WebPages {
    var current by mutableIntStateOf(0); private set
    fun lost(view: WebView): Boolean {
        (view.parent as? ViewGroup)?.removeView(view)
        view.destroy()
        // A page that keeps failing stays empty instead of starting over forever.
        if (current < 5) current++
        return true
    }
}

internal open class RestartingWebClient(private val pages: WebPages) : WebViewClient() {
    override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean = pages.lost(view)
}

/** Without this a page measures its own height as zero, and a map that fills the page is not there. */
internal fun WebView.fillPage() {
    layoutParams = ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
}
