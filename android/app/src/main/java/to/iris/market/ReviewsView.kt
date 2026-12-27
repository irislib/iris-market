package to.iris.market

import androidx.compose.foundation.layout.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Star
import androidx.compose.material.icons.filled.StarBorder
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.launch
import org.json.JSONArray

internal data class MarketReview(val id:String,val author:String,val body:String,val rating:Double,val ratingMax:Int,val person:PublicPerson) {
    companion object { fun parse(raw:String):List<MarketReview> {val rows=JSONArray(raw);return (0 until rows.length()).map {val r=rows.getJSONObject(it);MarketReview(r.getString("id"),r.getString("author"),r.getString("body"),r.getDouble("rating"),r.getInt("ratingMax"),PublicPerson.parse(r.getJSONObject("person")))}}
        /** “★ 4.8 · 12 reviews” about somebody. */
        fun summary(reviews:List<MarketReview>):String {
            val stars=reviews.filter {it.ratingMax==5}
            return if(stars.isEmpty())"No reviews yet" else "★ %.1f · ".format(stars.sumOf {it.rating}/stars.size)+if(stars.size==1)"1 review" else "${stars.size} reviews"
        }
    }
}
/** What others say about somebody, in one line. For a choice between people. */
@Composable internal fun PersonRating(target:String,model:MarketModel) {
    var line by remember(target){mutableStateOf<String?>(null)}
    LaunchedEffect(target) {
        for(refresh in listOf(false,true)) runCatching {model.loadReviews(target,false,refresh)}.onSuccess {if(refresh||it.isNotEmpty())line=MarketReview.summary(it)}
        if(line==null)line="Reviews unavailable"
    }
    Text(line?:"Looking for reviews…",color=Muted,style=MaterialTheme.typography.bodySmall)
}
@Composable internal fun ReviewsView(target:String,model:MarketModel,product:Boolean=false) {
    val state by model.state.collectAsStateWithLifecycle()
    key(target,state.publicKey,state.demo) { ReviewsContent(target,model,product,state) }
}
@Composable private fun ReviewsContent(target:String,model:MarketModel,product:Boolean,state:MarketSnapshot) {
    val scope=rememberCoroutineScope()
    var reviews by remember(target){mutableStateOf(emptyList<MarketReview>())}
    var expanded by remember(target){mutableStateOf(false)}
    var writing by remember(target){mutableStateOf(false)}
    // 0 until the writer has chosen: nobody gives five stars by accident.
    var rating by remember(target){mutableIntStateOf(0)}
    var body by remember(target){mutableStateOf("")};var publishing by remember(target){mutableStateOf(false)}
    var failed by remember(target){mutableStateOf(false)}
    LaunchedEffect(target) {
        runCatching {model.loadReviews(target,product,false)}.onSuccess {reviews=it}
        runCatching {model.loadReviews(target,product,true)}.onSuccess {reviews=it}
    }
    val own=reviews.firstOrNull {it.author==state.publicKey&&it.ratingMax==5}
    Column(Modifier.fillMaxWidth(),verticalArrangement=Arrangement.spacedBy(10.dp)) {
        Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.SpaceBetween) {
            TextButton(onClick={expanded=!expanded}) {Text(if (!product) MarketReview.summary(reviews) else if (reviews.isEmpty()) "No reviews of this item yet" else if (reviews.size==1) "1 review" else "${reviews.size} reviews")}
            if(!product&&target!=state.publicKey&&state.canSign&&!state.demo) TextButton(onClick={
                writing=!writing;expanded=true;failed=false
                if(writing) {rating=own?.rating?.toInt()?:0;body=own?.body.orEmpty()}
            }) {Text(if(writing) "Cancel" else if(own!=null) "Change your review" else "Write a review")}
        }
        if(writing) Column(Modifier.staysAboveKeyboard(),verticalArrangement=Arrangement.spacedBy(10.dp)) {
            Text("How was it with ${state.person(target).displayName}?",style=MaterialTheme.typography.titleMedium)
            Row { (1..5).forEach {value->IconButton(onClick={rating=value}) {Icon(if(value<=rating)Icons.Filled.Star else Icons.Filled.StarBorder,if(value==1)"1 star" else "$value stars")}} }
            if(rating==0)Text("Tap the stars to rate.",style=MaterialTheme.typography.bodySmall,color=Muted)
            OutlinedTextField(body,{body=it},label={Text("Your experience · optional")},modifier=Modifier.fillMaxWidth(),minLines=3)
            Text("Your review will be public.",style=MaterialTheme.typography.bodySmall,color=Muted)
            if(failed)Text("Could not save your review. Your draft is still here.",style=MaterialTheme.typography.bodySmall,color=MaterialTheme.colorScheme.error)
            Button(enabled=!publishing&&rating>0&&body.length<=3000&&!state.demo&&state.canSign,onClick={publishing=true;failed=false;scope.launch {
                try {reviews=model.publishReview(target,rating,body,state.publicKey);writing=false;body="";rating=0}
                catch(e:kotlinx.coroutines.CancellationException){throw e}
                catch(_:Exception){failed=true}
                finally{publishing=false}
            }}) {Text(if(publishing) "Publishing…" else if(own!=null) "Update review" else "Publish review")}
        }
        if(expanded)reviews.forEach { review->
            Column(Modifier.padding(vertical=6.dp),verticalArrangement=Arrangement.spacedBy(6.dp)) {
                UserRow(review.person)
                Text(if(review.ratingMax==5) "★".repeat(review.rating.toInt())+"☆".repeat(5-review.rating.toInt()) else "${(review.rating*100).toInt()}% positive")
                if (review.body.isNotEmpty()) TranslatedText(review.body) { Text(it) }
            }
        }
    }
}
