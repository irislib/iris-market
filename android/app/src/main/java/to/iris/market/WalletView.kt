package to.iris.market

import android.app.Application
import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.PersistableBundle
import android.text.format.DateUtils
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.FilterQuality
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import com.google.zxing.BarcodeFormat
import com.google.zxing.EncodeHintType
import com.google.zxing.common.BitMatrix
import com.google.zxing.qrcode.QRCodeWriter
import com.google.zxing.qrcode.decoder.ErrorCorrectionLevel
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.UUID
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONArray
import org.json.JSONObject
import to.iris.market.core.MarketWallet
import to.iris.market.core.invoiceIn
import to.iris.market.core.paymentCodeIn
import to.iris.market.core.previewCashuToken
import to.iris.market.core.publicKeyForSecret
import to.iris.market.core.shortPaymentCode
import to.iris.market.core.lightningInvoiceQr
import to.iris.market.core.isBrowserWalletBackup
import to.iris.market.core.nativeWalletBackupSeed
import to.iris.market.core.clearEmptyNativeWallet
import to.iris.market.core.restoreNativeWalletBackup
import to.iris.market.core.walletHasData

val LocalWalletAmountFormatter = compositionLocalOf<(String,String,Boolean)->String> { { amount,_,test -> "$amount ${if(test)"test sats" else "sats"}" } }
internal fun displayWalletAmount(sats:String,mint:String,currency:String,rate:PriceDisplay?,testOnly:Boolean=false):String {
    val amount=sats.toLongOrNull()?:return "$sats sats"
    return MarketMoney.display(amount,currency,testOnly||isTestMint(mint),rate)
}
internal fun displayWalletAmount(sats:String,mint:String,profile:MarketSnapshot,testOnly:Boolean=false):String =
    displayWalletAmount(sats,mint,profile.currency,profile.satsDisplayPrice,testOnly)
val LocalWalletOpener = compositionLocalOf<(String?) -> Unit> { {} }
internal fun walletServiceName(mint:String)=if(isTestMint(mint))"Testnut · test money" else mintLabel(mint)
private const val TOKEN_REVIEW_ERROR = "This payment code could not be read. Check that you copied all of it."
private val TEST_MINT_HOSTS = setOf("testnut.cashu.space", "nofees.testnut.cashu.space")
private val PENDING_LOOK_KINDS = setOf("top_up", "token_send")
internal fun mintLabel(mint:String)=runCatching {java.net.URI(mint).host}.getOrNull()?:"Mint"
internal fun isTestMint(mint:String)=runCatching {java.net.URI(mint).host}.getOrNull() in TEST_MINT_HOSTS||BuildConfig.DEBUG&&mint==System.getenv("MARKET_ESCROW_TEST_MINT")
private fun entries(value:JSONObject,key:String):List<JSONObject> = value.optJSONArray(key)?.let { list -> (0 until list.length()).map {list.getJSONObject(it)} }?:emptyList()
internal data class NativeWalletState(val ready:Boolean=false,val busy:Boolean=false,val error:String="",val message:String="",val snapshot:JSONObject=JSONObject(),val preview:JSONObject?=null,val invoice:JSONObject?=null,val token:JSONObject?=null,val qr:JSONObject?=null,val sendReview:JSONObject?=null,val lightningReview:JSONObject?=null,val backup:String="",
    /** What the wallet still needs for the payment that was asked for. */
    val missing:Long?=null,
    /** Some of it was used by another copy of this wallet. */
    val usedElsewhere:Boolean=false,
    /** This profile has no wallet on this device yet. */
    val untouched:Boolean=false)
/** Whether this profile already has a wallet on this device. */
internal fun MarketModel.hasWallet(owner:String):Boolean {
    val application=getApplication<Application>()
    val secure=SecureRecord(application)
    val device=if(secure.get("active-account")==owner)JSONObject(secure.get("account-$owner")).getString("device") else secure.get("identity")
    return walletHasData(File(application.noBackupFilesDir,"market-wallets").absolutePath,owner,publicKeyForSecret(device))
}
/** What went wrong, already in words for the person who sees it. */
internal class WalletProblem(message:String):Exception(message)
/** The wallet has one writer. Pages and protected payments take turns. */
internal val walletGate=Mutex()

/** Short-lived pooled wallet handle for escrow bridge calls, avoiding a fresh Tokio runtime + SQLite open per call. */
internal object EscrowWalletPool {
    private data class Key(val dir: String, val owner: String, val device: String, val seed: String)
    private const val IDLE_CLOSE_MS = 15_000L
    private val poolScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var key: Key? = null
    private var handle: MarketWallet? = null
    private var idleJob: Job? = null

    /** Must be called while holding [walletGate]. */
    fun closeLocked() {
        idleJob?.cancel(); idleJob = null
        handle?.close(); handle = null; key = null
    }

    suspend fun close() {
        walletGate.withLock { closeLocked() }
    }

    suspend fun <T> withWallet(material: WalletCredentials.Material, block: (MarketWallet) -> T): T =
        withContext(Dispatchers.IO) {
            walletGate.withLock {
                val target = Key(material.baseDirectory.absolutePath, material.owner, material.device, material.seed)
                idleJob?.cancel(); idleJob = null
                if (key != target || handle == null) {
                    closeLocked()
                    handle = MarketWallet(target.dir, target.owner, target.device, target.seed)
                    key = target
                }
                try {
                    block(requireNotNull(handle))
                } catch (e: Throwable) {
                    closeLocked()
                    throw e
                } finally {
                    if (handle != null) {
                        val expected = handle
                        idleJob = poolScope.launch {
                            delay(IDLE_CLOSE_MS)
                            walletGate.withLock {
                                if (isActive && handle === expected) closeLocked()
                            }
                        }
                    }
                }
            }
        }
}

private val MISSING_SATS_REGEX = Regex("Not enough money in this wallet\\. Add ([0-9]{1,13}) sats")
internal fun missingSats(reason:String?):Long?=reason?.let {MISSING_SATS_REGEX.find(it)}?.groupValues?.get(1)?.toLongOrNull()?.takeIf {it>0}
/** One serialized session, separate from profile snapshots and messaging. */
internal class NativeWalletSession(private val model:MarketModel,private val owner:String) {
    val state=MutableStateFlow(NativeWalletState())
    private val scope=CoroutineScope(SupervisorJob()+Dispatchers.Main.immediate)
    private val mutex=Mutex()
    private var wallet:MarketWallet?=null
    private var closing=false
    private val tokenReviewGeneration=java.util.concurrent.atomic.AtomicLong()
    fun run(task:suspend NativeWalletSession.()->Unit) {
        if(closing||state.value.busy)return
        state.value=state.value.copy(busy=true,error="",message="",missing=null)
        scope.launch {
            try {withContext(Dispatchers.IO){mutex.withLock {if(!closing)task()}}}
            catch(e:CancellationException){throw e}
            catch(e:Exception){
                val missing=missingSats(marketErrorMessage(e))
                state.value=state.value.copy(missing=missing,usedElsewhere=missing!=null&&marketErrorMessage(e)?.contains("used on another device")==true,error=(e as? WalletProblem)?.message ?: if(missing!=null)"Your wallet doesn’t have enough for this and the fee yet." else WalletWords.known(marketErrorMessage(e)) ?: "This didn’t work. Your money and unfinished payments are still saved here. Check your connection and try again.")
                // What moved to another device is not in the balance any more.
                if(state.value.usedElsewhere&&state.value.ready)withContext(Dispatchers.IO){mutex.withLock {if(!closing)runCatching {refresh(false)}}}
            }
            finally {state.value=state.value.copy(busy=false)}
        }
    }
    private var holding=false
    private suspend fun hold(){if(!holding){walletGate.lock();holding=true;EscrowWalletPool.closeLocked()}}
    private fun release(){wallet?.close();wallet=null;if(holding){holding=false;walletGate.unlock()}}
    suspend fun open(){
        hold()
        try {val material=model.walletMaterial(owner);wallet?.close();wallet=null;wallet=MarketWallet(material.baseDirectory.absolutePath,material.owner,material.device,material.seed);refresh(false);state.value=state.value.copy(ready=true,untouched=false)}
        catch(e:Throwable){release();throw e}
    }
    /** Looking never makes a wallet: a backup can only be restored where there is none yet. */
    suspend fun openExisting(){if(model.hasWallet(owner))open() else state.value=state.value.copy(untouched=true)}
    /** Looks for money on its way without holding anybody up: what they press meanwhile comes next. */
    suspend fun look(){
        val snapshot=withContext(Dispatchers.IO){mutex.withLock {if(closing||state.value.busy||!state.value.ready)null else runCatching {JSONObject(requireNotNull(wallet).snapshot(true))}.getOrNull()}}
        if(snapshot!=null&&!state.value.busy)state.value=state.value.copy(snapshot=snapshot)
    }
    fun refresh(network:Boolean){
        val snapshot=JSONObject(requireNotNull(wallet).snapshot(network))
        // Only right after a restored wallet was checked.
        val checked=snapshot.optJSONObject("checked")
        fun text(name:String)=checked?.optLong(name)?.takeIf {it>0}?.let {MarketMoney.whole(it,checked.optBoolean("test_only"))}
        state.value=state.value.copy(snapshot=snapshot,message=if(checked==null)state.value.message else WalletWords.checked(text("gone"),text("found")))
    }
    /** Reads a payment code. Money kept by a service this person already uses goes straight in; for any other, [NativeWalletState.preview] asks first. */
    fun take(token:String,done:()->Unit){
        val generation=tokenReviewGeneration.get()
        run {
            val preview=try {JSONObject(previewCashuToken(token))} catch(e:CancellationException){throw e}
            catch(_:Exception){if(!closing&&generation==tokenReviewGeneration.get())state.value=state.value.copy(preview=null,error=TOKEN_REVIEW_ERROR);return@run}
            if(closing||generation!=tokenReviewGeneration.get())return@run
            if(!uses(preview.getString("mint"))){state.value=state.value.copy(preview=preview);return@run}
            accept(token,preview.getString("mint"));done()
        }
    }
    suspend fun accept(token:String,mint:String){if(!state.value.ready)open();receive(token,mint)}
    private fun uses(mint:String)=mint in PaymentMints.all||entries(state.value.snapshot,"balances").any {it.optString("mint")==mint}
    fun clearPreview(){tokenReviewGeneration.incrementAndGet();state.value=state.value.copy(preview=null,error=if(state.value.error==TOKEN_REVIEW_ERROR)"" else state.value.error)}
    fun forgetError(){if(!state.value.busy)state.value=state.value.copy(error="",missing=null)}
    fun clearActionFeedback(){clearPreview();state.value=state.value.copy(message="")}
    fun clearReviews(){state.value=state.value.copy(sendReview=null,lightningReview=null,token=null,error="",missing=null)}
    /** Orders and messages say where the money is once a wallet has found out. */
    private suspend fun known(kept:Boolean,token:String,came:Long=0,orderID:String?=null)=withContext(Dispatchers.Main){if(token.isNotBlank())model.foundMoney(token,kept,came,orderID)}
    /** [move] tells how much came in, after fees. */
    private suspend fun settling(token:String,orderID:String?=null,move:()->Long){
        withContext(Dispatchers.Main){model.collectingMoney(token)}
        val came=try {move()} catch(e:Exception){if(WalletWords.gone(marketErrorMessage(e))!=null)known(false,token);throw e}
        known(true,token,came,orderID)
    }
    private fun receiving(token:String,mint:String):Long=JSONObject(requireNotNull(wallet).receive(token,mint)).optLong("amount")
    suspend fun receive(token:String,mint:String){
        var came=0L
        settling(token){receiving(token,mint).also {came=it}};refresh(false)
        state.value=state.value.copy(preview=null,message=if(came>0)"You got ${MarketMoney.whole(came,isTestMint(mint))}." else "The money is in your wallet.")
    }
    /** Collects a payment sent for one order into this wallet. */
    suspend fun collect(token:String,mint:String,orderID:String)=once {settling(token,orderID){receiving(token,mint)}}
    /** Brings back money this person sent for an order, while nobody has collected it. */
    suspend fun takeBack(token:String,mint:String)=once {
        try {settling(token){requireNotNull(wallet).takeBack(token,mint).toLong()}}
        catch(e:Exception){throw if(WalletWords.gone(marketErrorMessage(e))!=null)WalletProblem(WalletWords.SENT_GONE) else e}
    }
    private suspend fun once(task:suspend ()->Unit){open();try {task()} finally {release();state.value=state.value.copy(ready=false)}}
    fun reviewSend(mint:String,amount:ULong,id:String){state.value=state.value.copy(sendReview=JSONObject(requireNotNull(wallet).previewSend(mint,amount,id)))}
    /** Makes a payment code. A fee is shown first. */
    fun createCode(mint:String,amount:ULong,id:String){reviewSend(mint,amount,id);state.value.sendReview?.takeIf {it.getLong("fee_sat")==0L}?.let(::sendReviewed)}
    /** Money for a cancelled order goes back whole, or a little less when fees take the rest. */
    fun reviewRefund(mint:String,amount:ULong,id:String){state.value=state.value.copy(sendReview=JSONObject(requireNotNull(wallet).previewRefund(mint,amount,id)))}
    fun sendReviewed(review:JSONObject):JSONObject {val token=JSONObject(requireNotNull(wallet).sendReviewed(review.getString("mint_url"),review.getLong("amount_sat").toULong(),review.getLong("fee_sat").toULong(),review.getString("request_id")));refresh(false);state.value=state.value.copy(token=token,sendReview=null);return token}
    suspend fun payOrder(review:JSONObject,orderID:String){
        val name=review.getString("request_id")
        withContext(Dispatchers.Main){model.paymentStarted(orderID,name,owner)}
        try {
            val token=sendReviewed(review)
            withContext(Dispatchers.Main){model.sendOrderPaymentToken(orderID,token.getString("token"),owner)}
        } catch(e:Exception){
            val over=runCatching {!requireNotNull(wallet).isUnsent(name)}.getOrDefault(false)
            withContext(kotlinx.coroutines.NonCancellable+Dispatchers.Main){model.paymentStopped(name,over)}
            throw e
        }
        state.value=state.value.copy(message="Sent privately.")
    }
    /** Money of payments that were started here and never reached anybody. */
    suspend fun bringBack(payments:List<UnsentPayment>)=once {
        var held=false
        payments.forEach {payment->
            held=held||JSONObject(requireNotNull(wallet).bringBack(payment.requestId)).getString("state")=="held"
            withContext(Dispatchers.Main){model.paymentStopped(payment.requestId,true)}
        }
        if(held)throw WalletProblem(WalletWords.HELD)
    }
    /** Before another payment for the same order: what an earlier one left behind is spent first. */
    suspend fun bringBackEarlier(payments:List<UnsentPayment>)=payments.forEach {payment->
        if(runCatching {requireNotNull(wallet).bringBack(payment.requestId)}.isSuccess)withContext(Dispatchers.Main){model.paymentStopped(payment.requestId,true)}
    }
    fun reviewLightning(mint:String,invoice:String){state.value=state.value.copy(lightningReview=JSONObject(requireNotNull(wallet).previewLightning(mint,invoice)))}
    fun payLightning(review:JSONObject){val result=JSONObject(requireNotNull(wallet).payLightning(review.getString("mint_url"),review.getString("quote_id"),review.getLong("fee_sat").toULong()));refresh(false);state.value=state.value.copy(lightningReview=null,message=if(result.optString("state")=="paid")"Paid." else "Your payment is on its way. Refresh later to see it arrive.")}
    fun exportBackup(password:String){state.value=state.value.copy(backup=requireNotNull(wallet).exportBackup(password))}
    /** A wallet that is here already has to be empty, and makes room first. */
    suspend fun restoreBackup(backup:String,password:String,finished:List<String>){
        hold()
        try {
            val seed=nativeWalletBackupSeed(backup,password,owner)
            if(state.value.ready){
                val old=model.walletMaterial(owner);wallet?.close();wallet=null
                try {clearEmptyNativeWallet(old.baseDirectory.absolutePath,old.owner,old.device,old.seed,finished)} catch(e:Exception){open();throw e}
                state.value=state.value.copy(ready=false,untouched=true,snapshot=JSONObject())
            }
            val material=model.walletMaterial(owner,seed)
            restoreNativeWalletBackup(material.baseDirectory.absolutePath,material.owner,material.device,backup,password,material.seed)
            open()
        } catch(e:CancellationException){throw e}
        catch(e:Exception){if(wallet==null)release();throw WalletProblem(WalletWords.restoreProblem(marketErrorMessage(e)))}
        state.value=state.value.copy(message="Wallet restored. Don’t use the old one again.")
    }
    /** Money from a browser joins the wallet here, whatever that already holds. */
    suspend fun collectBackup(backup:String,password:String){
        val found=try {if(wallet==null)open();JSONObject(requireNotNull(wallet).collectBrowserBackup(backup,password))}
        catch(e:CancellationException){throw e}
        catch(e:Exception){throw WalletProblem(WalletWords.restoreProblem(marketErrorMessage(e)))}
        refresh(false)
        fun sats(key:String)=found.optLong(key).takeIf {it>0}?.let {MarketMoney.whole(it,found.optBoolean("test_only"))}
        val text=WalletWords.collected(sats("amount"),sats("left"),found.optBoolean("unfinished"),sats("locked"))
        if(found.optLong("amount")==0L&&found.optLong("left")>0)throw WalletProblem(text)
        state.value=state.value.copy(message=text)
    }
    /** Money of the person's lost devices joins the wallet here. Asking again brings only what was left behind. True when nothing is left to ask for. */
    suspend fun collectWords():Boolean {
        val words=requireNotNull(model.recoveryWords(owner)).words
        val relays=JSONObject(model.state.value.settings).optJSONArray("relays")?.let {list->(0 until list.length()).map(list::getString)}.orEmpty()
        if(wallet==null)open()
        val found=JSONObject(requireNotNull(wallet).collectFromWords(words,relays));refresh(false)
        fun sats(key:String)=found.optLong(key).takeIf {it>0}?.let {MarketMoney.whole(it,found.optBoolean("test_only"))}
        val silent=found.optJSONArray("unreached")?.let {list->(0 until list.length()).map {mintLabel(list.getString(it))}}.orEmpty()
        state.value=state.value.copy(message=WalletWords.fromWords(sats("amount"),sats("left"),silent))
        return found.optLong("left")==0L&&silent.isEmpty()
    }
    fun pending(id:String){state.value=state.value.copy(token=JSONObject(requireNotNull(wallet).pendingToken(id)))}
    suspend fun reclaim(mint:String,id:String){
        val token=runCatching {JSONObject(requireNotNull(wallet).pendingToken(id)).getString("token")}.getOrDefault("")
        if(token.isNotBlank())withContext(Dispatchers.Main){model.collectingMoney(token)}
        val reclaimed=try {requireNotNull(wallet).reclaim(mint,id)} catch(e:Exception){
            if(WalletWords.gone(marketErrorMessage(e))==null)throw e
            known(false,token);refresh(false);state.value=state.value.copy(token=null,message=WalletWords.USED);return
        }
        known(reclaimed>0uL,token,reclaimed.toLong());refresh(true);state.value=state.value.copy(token=null,message=if(reclaimed>0uL)"You took back ${MarketMoney.whole(reclaimed.toLong(),isTestMint(mint))}." else "Nothing came back. Someone may have used the code already.")
    }
    fun topUp(mint:String,amount:ULong){val invoice=JSONObject(requireNotNull(wallet).topUp(mint,amount));state.value=state.value.copy(invoice=invoice,qr=null);runCatching {require(!invoice.optBoolean("test_only")&&!isTestMint(invoice.getString("mint")));JSONObject(lightningInvoiceQr(invoice.getString("invoice")))}.getOrNull()?.let {state.value=state.value.copy(qr=it)};refresh(false)}
    fun close(){closing=true;scope.launch(Dispatchers.IO){mutex.withLock {release()};scope.cancel()}}
}

private enum class WalletStep(val title: String) { HOME("Wallet"), SEND("Send"), CODE("Payment code"), RECEIVE("Receive") }

/** Amounts in the person's own currency, with the exact sats beside them. */
private class WalletMoneyText(private val profile: MarketSnapshot) {
    fun shown(sats: Long, mint: String, test: Boolean = false) = displayWalletAmount(sats.toString(), mint, profile, test)
    fun exact(sats: Long, mint: String, test: Boolean = false) = MarketMoney.whole(sats, test || isTestMint(mint))
    val currency get() = profile.currency
    val rate get() = profile.satsDisplayPrice
}
/** Somebody looked around or made a code, but no money ever came. */
private val JSONObject.isUnused get() = optString("keeps").isEmpty() && entries(this, "activity").all { it.optString("kind") == "top_up" && it.optString("status") != "complete" }
private val JSONObject.isTestMoney get() = optBoolean("test_only") || isTestMint(optString("mint"))

/** Opens by itself: what somebody has, adding and sending it, and what happened to it. */
@Composable fun WalletView(model: MarketModel, profile: MarketSnapshot, initialToken: String? = null, close: () -> Unit) {
    if (profile.demo || profile.publicKey.isBlank()) Column(Modifier.fillMaxWidth().padding(24.dp), verticalArrangement = Arrangement.spacedBy(20.dp)) {
        PageHeader("Wallet", "Close", close)
        Text("Switch to your live profile to use a wallet.", color = Muted)
    } else key(profile.publicKey, initialToken) { WalletPage(model, profile, initialToken.orEmpty(), close) }
}

@Composable private fun WalletPage(model: MarketModel, profile: MarketSnapshot, initialToken: String, close: () -> Unit) {
    val context = LocalContext.current
    var step by remember { mutableStateOf(if (initialToken.isBlank()) WalletStep.HOME else WalletStep.RECEIVE) }
    var incoming by remember { mutableStateOf(initialToken) }
    var chosenKeeper by remember { mutableStateOf<String?>(null) }
    val keeper = chosenKeeper ?: PaymentMints.preferred
    var payFrom by remember { mutableStateOf<String?>(null) }
    var invoice by remember { mutableStateOf("") }
    var amount by remember { mutableStateOf("") }
    var sendID by remember { mutableStateOf(UUID.randomUUID().toString()) }
    var sendReviewedFrom by remember { mutableStateOf("") }
    var adding by remember { mutableStateOf<MoneyNeeded?>(null) }
    // What was on screen while another page holds the wallet: only one page can, so it is handed over and taken back.
    var kept by remember { mutableStateOf<JSONObject?>(null) }
    adding?.let { needed ->
        BackHandler { adding = null }
        AddMoneyView(needed, profile, model) { adding = null }
        return
    }
    val session = remember { NativeWalletSession(model, profile.publicKey) }
    val wallet by session.state.collectAsStateWithLifecycle()
    DisposableEffect(session) { onDispose { session.close() } }
    var attempt by remember { mutableIntStateOf(0) }
    var slow by remember { mutableStateOf(false) }
    var scanning by remember { mutableStateOf(false) }
    var copied by remember { mutableStateOf(false) }
    var details by remember { mutableStateOf(false) }
    var restoring by remember { mutableStateOf(false) }
    val words = rememberKeptWords(model, profile.publicKey)
    var backupDue by remember(profile.publicKey) { mutableStateOf(ProfileBackupReminder.due(context, profile.publicKey)) }
    var lost by remember { mutableStateOf(false) }
    var bringing by remember { mutableStateOf(false) }
    var lostAnswered by remember(profile.publicKey) { mutableStateOf(LostDevice.answered(context, profile.publicKey)) }
    // This profile was brought here with its words, so another device may still hold its money.
    val asksLost = words != null && !words.madeHere && !lostAnswered
    fun answerLost() { LostDevice.answer(context, profile.publicKey); lostAnswered = true }
    var takingBack by remember { mutableStateOf<Pair<String, String>?>(null) }
    LaunchedEffect(session, attempt) {
        // Opening reads this device only. Then the services are asked once.
        val receiving = step == WalletStep.RECEIVE && incoming.isNotBlank()
        session.run {
            openExisting()
            // A restored wallet waits until its owner says the old one is no longer used.
            if (!receiving && state.value.ready && !state.value.snapshot.optBoolean("review_required")) refresh(true)
        }
    }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val snapshot = if (wallet.ready) wallet.snapshot else kept ?: JSONObject()
    val money = remember(profile.currency, profile.satsDisplayPrice) { WalletMoneyText(profile) }
    val places = remember(snapshot) { entries(snapshot, "balances").map { WalletWords.Money(it.optString("mint"), it.optLong("amount"), it.isTestMoney) } }
    val activity = remember(snapshot) { entries(snapshot, "activity") }
    val held = remember(places) { places.filter { it.sats > 0 }.map { it.mint } }
    val coming = remember(step, wallet.ready, wallet.snapshot, activity) {
        step == WalletStep.HOME && wallet.ready && !wallet.snapshot.optBoolean("review_required") &&
            activity.any { it.optString("kind") in PENDING_LOOK_KINDS && it.optString("status") == "pending" }
    }
    LaunchedEffect(lifecycle, session, coming) {
        if (coming) lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            repeat(WalletWords.LOOKS) { delay(WalletWords.LOOK_AGAIN); session.look() }
        }
    }
    // Somebody scans the code from this screen, so it notices soon.
    val shownCode = wallet.token?.optString("operation_id").takeIf { step == WalletStep.CODE }
    val collected = remember(shownCode, wallet.ready, activity) {
        shownCode != null && wallet.ready && activity.any { it.optString("operation_id") == shownCode && it.optString("kind") == "token_send" && it.optString("status") == "complete" }
    }
    LaunchedEffect(lifecycle, session, shownCode, collected) {
        if (shownCode != null && !collected) lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            repeat(WalletWords.CODE_LOOKS) { delay(WalletWords.CODE_LOOK_AGAIN); session.look() }
        }
    }
    // Nothing is left in a code that was already used.
    LaunchedEffect(wallet.error) { if (wallet.error == WalletWords.GONE) incoming = "" }
    LaunchedEffect(session) { delay(700); slow = true }
    val scroll = rememberScrollState()
    LaunchedEffect(step) { scroll.scrollTo(0) }
    // Something was finished, so the wallet shows what it changed.
    LaunchedEffect(wallet.message) { if (wallet.message.isNotBlank()) { details = false; restoring = false; scroll.animateScrollTo(0) } }

    LaunchedEffect(held) { PaymentMints.check(held) }
    val sources = remember(places, step) { WalletWords.sources(places, test = step == WalletStep.CODE) }
    val payer = remember(sources, payFrom, keeper) { WalletWords.payer(sources, payFrom ?: walletKeeper(keeper)) }
    val ready = wallet.ready && !wallet.busy
    val checkFirst = snapshot.optBoolean("review_required")

    fun go(next: WalletStep) { session.clearActionFeedback(); session.clearReviews(); if (step == WalletStep.RECEIVE) incoming = ""; copied = false; step = next }
    fun add(needed: MoneyNeeded) { if (wallet.ready) kept = wallet.snapshot; adding = needed }
    fun addAny() = add(MoneyNeeded(walletKeeper(keeper), 0))
    fun refresh() = session.run { refresh(true) }
    fun bringMoney() { bringing = true; session.run { val all = collectWords(); withContext(Dispatchers.Main) { if (all) answerLost(); details = false; lost = false } } }
    /** Whoever pastes or scans a whole code wants the money, not another button. Each code is tried once by itself. */
    var taken by remember { mutableStateOf("") }
    var code by remember(initialToken) { mutableStateOf<String?>(null) }
    var checkingCode by remember(initialToken) { mutableStateOf(initialToken.isNotBlank()) }
    fun take(text: String) {
        session.clearPreview(); taken = ""; incoming = text
        if (text != code) { code = null; checkingCode = text.isNotBlank() }
    }
    LaunchedEffect(incoming) {
        if (incoming.isBlank()) { code = null; checkingCode = false; return@LaunchedEffect }
        if (incoming == code) { checkingCode = false; return@LaunchedEffect }
        checkingCode = true
        if (incoming.length < 20) delay(120)
        val found = withContext(Dispatchers.Default) { paymentCodeIn(incoming) }
        code = found
        checkingCode = false
        if (found != null && found != incoming) incoming = found
    }
    LaunchedEffect(step, code, taken, wallet.busy, wallet.ready, wallet.untouched) {
        if (step != WalletStep.RECEIVE || code == null || taken == code || wallet.busy || !wallet.ready && !wallet.untouched && wallet.error.isBlank()) return@LaunchedEffect
        taken = code!!; session.take(code!!) { incoming = ""; step = WalletStep.HOME }
    }
    /** What a whole invoice costs is looked up at once, again when it is paid from somewhere else. */
    var priced by remember { mutableStateOf("") }
    var bill by remember { mutableStateOf<String?>(null) }
    var checkingBill by remember { mutableStateOf(false) }
    // A developer's own test service can pay its own invoices.
    val pays = ready && !checkFirst && sources.isNotEmpty() && (!isTestMint(payer) || payer == PaymentMints.all.first())
    fun pay(text: String) {
        session.clearReviews(); priced = ""; invoice = text
        if (text != bill) { bill = null; checkingBill = text.isNotBlank() }
    }
    LaunchedEffect(invoice) {
        if (invoice.isBlank()) { bill = null; checkingBill = false; return@LaunchedEffect }
        if (invoice == bill) { checkingBill = false; return@LaunchedEffect }
        checkingBill = true
        if (invoice.length < 20) delay(120)
        val found = withContext(Dispatchers.Default) { invoiceIn(invoice) }
        bill = found
        checkingBill = false
        if (found != null && found != invoice) invoice = found
    }
    LaunchedEffect(step, bill, payer, priced, pays) {
        if (step != WalletStep.SEND) priced = ""
        val currentBill = bill
        if (step != WalletStep.SEND || currentBill == null || !pays || priced == payer + currentBill) return@LaunchedEffect
        priced = payer + currentBill; session.run { clearReviews(); reviewLightning(payer, currentBill) }
    }

    BackHandler(step != WalletStep.HOME) { go(WalletStep.HOME) }
    Column(Modifier.fillMaxWidth().verticalScroll(scroll).imePadding().padding(24.dp).navigationBarsPadding(), verticalArrangement = Arrangement.spacedBy(24.dp)) {
        PageHeader(step.title, if (step == WalletStep.HOME) "Close" else if (step == WalletStep.CODE && wallet.token != null) "Done" else "Cancel") { if (step == WalletStep.HOME) close() else go(WalletStep.HOME) }
        val problem: @Composable () -> Unit = {
            if (wallet.error.isNotBlank()) Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                val missing = wallet.missing
                if (missing == null) Text(wallet.error, color = MaterialTheme.colorScheme.error) else {
                    Text("You need ${MarketMoney.whole(missing, isTestMint(payer))} more, payment fee included.")
                    if (wallet.usedElsewhere) Text(WalletWords.ELSEWHERE_USED, color = Muted)
                    MarketButton("Add money", primary = false, enabled = !wallet.busy) { add(MoneyNeeded(payer, missing)) }
                }
            } else if (wallet.busy && step != WalletStep.HOME) SmallText("Working…")
        }
        val checkCard: @Composable () -> Unit = {
            if (checkFirst) WalletCard {
                Text("Check this wallet first", style = MaterialTheme.typography.titleMedium)
                SmallText("You restored it from a backup. Check once that its money is still there, then you can spend it. Don’t use the old wallet again.")
                MarketButton("Check now", enabled = ready) { refresh() }
            }
        }
        when {
            step == WalletStep.RECEIVE -> {
                checkCard()
                ReceiveMoney(incoming, code, checkingCode, wallet, money, ::take, { scanning = true }) { mint -> val currentCode = code; if (currentCode != null) session.run { accept(currentCode, mint); incoming = ""; step = WalletStep.HOME } }
            }
            !wallet.ready && !wallet.untouched && !wallet.busy && wallet.error.isNotBlank() -> {
                Text("Your wallet could not open. Nothing in it has changed.")
                MarketButton("Try again", Modifier.testTag("walletTryAgain")) { attempt++ }
            }
            !wallet.ready && !wallet.untouched && kept == null -> if (slow) Text("Opening your wallet…", color = Muted)
            step == WalletStep.HOME -> {
                if (wallet.message.isNotBlank()) WalletNotice(wallet.message)
                WalletBalance(places, money, wallet.busy)
                PaymentMints.notices(held).forEach { WalletCard { Text(it, Modifier.testTag("walletClosingNotice")) } }
                if (asksLost) LostDeviceCard(wallet.busy, bringing, true, { answerLost() }) { bringMoney() }
                if (words?.money == true && backupDue && held.isNotEmpty()) ProfileBackupReminderCard(model, profile.publicKey, false, profile.serverCopy?.on == true) { backupDue = ProfileBackupReminder.due(context, profile.publicKey) }
                if (!details) problem()
                checkCard()
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        MarketButton("Add money", Modifier.weight(1f).testTag("walletAddMoney")) { addAny() }
                        MarketButton("Send", Modifier.weight(1f).testTag("walletSend"), primary = false) { go(WalletStep.SEND) }
                    }
                    QuietButton("Got a payment code? Paste or scan it", Modifier.testTag("walletReceive"), Icons.Filled.QrCodeScanner) { go(WalletStep.RECEIVE) }
                    if (words == null && (wallet.untouched || wallet.ready && snapshot.isUnused)) QuietButton("Have a wallet backup? Restore it first", icon = Icons.Filled.Restore) { details = true; restoring = true }
                    if (words == null && (wallet.untouched || wallet.ready && snapshot.isUnused)) SmallText(WalletWords.ELSEWHERE)
                }
                if (snapshot.optInt("warning_count") > 0) Column {
                    SmallText("Some of your money could not be checked just now. It is still saved here.")
                    QuietButton("Refresh", enabled = ready) { refresh() }
                }
                WalletActivity(activity, money, ready, checkFirst, { id -> session.run { pending(id); step = WalletStep.CODE } }) { mint, id -> takingBack = mint to id }
                Fold("Backup and details", details, { details = !details }, Modifier.testTag("walletDetails"), MaterialTheme.typography.titleMedium) {
                    if (!wallet.untouched) SaveBackup(session, wallet, ready, profile.people[profile.publicKey]?.displayName.orEmpty(), rememberKeptWords(model, profile.publicKey))
                    RestoreBackup(session, wallet, profile.escrowInvites, restoring) { restoring = !restoring }
                    if (words != null && !asksLost) Fold("Lost a device?", lost, { lost = !lost }) { LostDeviceCard(wallet.busy, bringing, false) { bringMoney() } }
                    problem()
                    WalletPlaces(places, money, keeper) { chosenKeeper = it }
                    if (!wallet.untouched) QuietButton("Refresh", icon = Icons.Filled.Refresh, enabled = ready) { refresh() }
                }
            }
            step == WalletStep.CODE && wallet.token != null -> {
                val token = wallet.token!!
                val mint = token.optString("mint"); val sats = token.optLong("amount"); val test = token.isTestMoney
                val shown = money.shown(sats, mint, test); val exact = money.exact(sats, mint, test)
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(shown, style = MaterialTheme.typography.headlineLarge)
                    SmallText((if (shown != exact) "$exact · " else "") + "Fee " + money.exact(token.optLong("fee"), mint, test))
                }
                if (collected) Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) { Icon(Icons.Filled.CheckCircle, null, tint = Forest); Text("They have the money now.", Modifier.testTag("walletCodeCollected"), style = MaterialTheme.typography.titleMedium) }
                else Text("Anyone with this code can take the money. You can take it back until someone uses it.", color = Muted)
                if (!collected) PaymentCodeQr(token.getString("token"))
                if (!collected) Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    MarketButton("Share code", Modifier.testTag("walletShareCode"), enabled = !checkFirst) { context.startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, token.getString("token")), "Share payment code")) }
                    MarketButton(if (copied) "Copied" else "Copy code", Modifier.testTag("walletCopyCode"), primary = false, enabled = !checkFirst) { copySensitive(context, token.getString("token")); copied = true }
                    problem()
                    QuietButton("Take back", enabled = ready) { takingBack = mint to token.getString("operation_id") }
                } else problem()
            }
            // Someone who never had money learns that first. Others may still check an earlier payment.
            sources.isEmpty() && activity.isEmpty() -> { Text("There is no money to send yet.", color = Muted); MarketButton("Add money") { addAny() } }
            step == WalletStep.SEND -> {
                checkCard()
                val review = wallet.lightningReview
                if (bill == null) Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("Paste or scan a Lightning invoice", style = MaterialTheme.typography.titleMedium)
                    WalletField(invoice, ::pay, "Lightning invoice", Modifier.testTag("walletInvoice"), lines = 2)
                    PasteOrScan(true, ::pay) { scanning = true }
                    SmallText(if (invoice.isBlank() || checkingBill) "You see the amount and the fee before you pay." else "This is not a whole Lightning invoice. Those start with “lnbc”. Check that you copied all of it.")
                }
                if (review != null) {
                    PaymentReview(review, money, atMost = true)
                    val state = review.optString("state")
                    if (state == "paid") Text("This invoice was already paid.") else {
                        if (state == "pending") SmallText("You already started this payment. Checking it never pays twice.")
                        MarketButton(if (state == "pending") "Check this payment" else "Pay", Modifier.testTag("walletPay"), enabled = ready && !checkFirst) { session.run { payLightning(review); invoice = ""; step = WalletStep.HOME } }
                    }
                }
                PayFrom(sources, payer, money, !wallet.busy) { payFrom = it; session.clearReviews() }
                if (review == null) {
                    if (bill != null && wallet.error.isNotBlank()) MarketButton("Try again", Modifier.testTag("walletReviewInvoice"), enabled = pays) { priced = "" }
                    if (sources.isEmpty()) SmallText(if (WalletWords.totals(places).test > 0) "You only have test money, which can’t pay a real invoice." else "There is no money to send right now.")
                }
                problem()
                if (bill != null) QuietButton("Use another invoice", Modifier.testTag("walletOtherInvoice"), enabled = !wallet.busy) { pay("") }
                QuietButton("Send as a payment code instead", Modifier.testTag("walletSendCode")) { go(WalletStep.CODE) }
            }
            else -> {
                checkCard()
                val value = amount.toLongOrNull()?.takeIf { it in 1..1_000_000_000_000 }
                // The amount is all there is to type here.
                val typing = remember { FocusRequester() }
                LaunchedEffect(Unit) { runCatching { typing.requestFocus() } }
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("How much?", style = MaterialTheme.typography.titleMedium)
                    WalletField(amount, { amount = it.filter { digit -> digit in '0'..'9' }.take(13); sendID = UUID.randomUUID().toString(); session.clearReviews() }, if (isTestMint(payer)) "Amount in test sats" else "Amount in sats", Modifier.focusRequester(typing).testTag("walletCodeAmount"), enabled = !wallet.busy, keyboard = KeyboardType.Number)
                    if (value != null && money.shown(value, payer) != money.exact(value, payer)) SmallText(money.shown(value, payer))
                }
                val review = wallet.sendReview
                if (review != null) {
                    PaymentReview(review, money, atMost = false)
                    MarketButton("Create code", Modifier.testTag("walletCreateCode"), enabled = ready && !checkFirst) { session.run { sendReviewed(review); amount = ""; sendID = UUID.randomUUID().toString() } }
                } else {
                    PayFrom(sources, payer, money, !wallet.busy) { payFrom = it }
                    MarketButton("Create code", Modifier.testTag("walletReviewCode"), enabled = ready && value != null && !checkFirst) {
                        // The same request asked twice is one payment, but only from the same place.
                        if (sendReviewedFrom != payer) { sendReviewedFrom = payer; sendID = UUID.randomUUID().toString() }
                        val id = sendID
                        session.run { createCode(payer, value!!.toULong(), id); if (state.value.token != null) { amount = ""; sendID = UUID.randomUUID().toString() } }
                    }
                }
                problem()
                SmallText("You get a code to share. Anyone with this code can take the money. You can take it back until someone uses it.")
            }
        }
    }
    takingBack?.let { (mint, id) -> AlertDialog(onDismissRequest = { takingBack = null }, title = { Text("Take this money back?") },
        text = { Text("This works only while nobody has used the code. The code then stops working. Money locked for an order can’t come back this way.") },
        confirmButton = { TextButton(enabled = ready, onClick = { takingBack = null; session.run { reclaim(mint, id); step = WalletStep.HOME } }) { Text("Take back") } },
        dismissButton = { TextButton(onClick = { takingBack = null }) { Text("Cancel") } }) }
    if (scanning) {
        val paying = step == WalletStep.SEND
        LocalQRScannerDialog(if (paying) "Scan invoice" else "Scan payment code", if (paying) "This is not a Lightning invoice." else "This is not a payment code.", "You can paste instead.", { if (paying) invoiceIn(it) else paymentCodeIn(it) },
            { scanning = false; if (paying) pay(it) else take(it) }) { scanning = false }
    }
}

/** A service somebody typed in only counts once it is a secure address. */
private fun walletKeeper(choice: String): String = choice.trim().takeIf { it in PaymentMints.all || it.startsWith("https://") && mintLabel(it) != "Mint" } ?: PaymentMints.preferred

@Composable private fun SmallText(text: String, modifier: Modifier = Modifier) = Text(text, modifier, color = Muted, style = MaterialTheme.typography.bodyMedium)

@Composable private fun QuietButton(text: String, modifier: Modifier = Modifier, icon: ImageVector? = null, enabled: Boolean = true, onClick: () -> Unit) =
    TextButton(onClick, modifier, enabled, contentPadding = PaddingValues(0.dp)) {
        if (icon != null) { Icon(icon, null, Modifier.size(20.dp)); Spacer(Modifier.width(8.dp)) }
        Text(text)
    }

@Composable private fun WalletCard(content: @Composable ColumnScope.() -> Unit) = Surface(Modifier.fillMaxWidth(), RoundedCornerShape(20.dp), color = White, border = BorderStroke(1.dp, Line)) {
    Column(Modifier.padding(18.dp), verticalArrangement = Arrangement.spacedBy(12.dp), content = content)
}

@Composable private fun WalletField(value: String, change: (String) -> Unit, label: String, modifier: Modifier = Modifier, enabled: Boolean = true, lines: Int = 1, keyboard: KeyboardType = KeyboardType.Text, secret: Boolean = false, hint: String? = null) =
    OutlinedTextField(value, change, modifier.fillMaxWidth(), enabled, label = { Text(label) }, supportingText = hint?.let { { Text(it) } }, singleLine = lines == 1, minLines = lines, maxLines = if (lines == 1) 1 else lines + 3,
        shape = RoundedCornerShape(14.dp), keyboardOptions = KeyboardOptions(keyboardType = if (secret) KeyboardType.Password else keyboard), visualTransformation = if (secret) PasswordVisualTransformation() else VisualTransformation.None,
        colors = OutlinedTextFieldDefaults.colors(unfocusedBorderColor = Line, focusedBorderColor = Forest, unfocusedContainerColor = White, focusedContainerColor = White))

@Composable private fun PasteOrScan(enabled: Boolean, paste: (String) -> Unit, scan: () -> Unit) {
    val context = LocalContext.current
    Row(horizontalArrangement = Arrangement.spacedBy(20.dp)) {
        QuietButton("Paste", icon = Icons.Filled.ContentPaste, enabled = enabled) {
            (context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager).primaryClip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(context)?.toString()?.trim()?.takeIf { it.isNotEmpty() }?.let(paste)
        }
        QuietButton("Scan", icon = Icons.Filled.QrCodeScanner, enabled = enabled, onClick = scan)
    }
}

@Composable private fun Fold(title: String, open: Boolean, toggle: () -> Unit, modifier: Modifier = Modifier, style: androidx.compose.ui.text.TextStyle = MaterialTheme.typography.titleSmall, content: @Composable ColumnScope.() -> Unit) = Column {
    Row(modifier.fillMaxWidth().clickable(role = Role.Button, onClick = toggle).padding(vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(title, Modifier.weight(1f), style = style)
        Icon(if (open) Icons.Filled.ExpandLess else Icons.Filled.ExpandMore, if (open) "Show less" else "Show more", tint = Muted)
    }
    if (open) Column(Modifier.fillMaxWidth().padding(top = 6.dp, bottom = 8.dp), verticalArrangement = Arrangement.spacedBy(14.dp), content = content)
}

@Composable private fun WalletNotice(text: String) = Surface(Modifier.fillMaxWidth().testTag("walletNotice"), RoundedCornerShape(16.dp), color = Mint) {
    Row(Modifier.padding(16.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) { Icon(if (text == WalletWords.USED) Icons.Filled.Info else Icons.Filled.CheckCircle, null, Modifier.size(20.dp)); Text(text) }
}

@Composable private fun WalletBalance(places: List<WalletWords.Money>, money: WalletMoneyText, busy: Boolean) = Row(verticalAlignment = Alignment.Top) {
    val total = WalletWords.totals(places)
    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        if (total.real > 0) {
            // How old the rate is belongs in the small line.
            val big = MarketMoney.display(total.real, money.currency, false, money.rate?.copy(stale = false)); val exact = MarketMoney.whole(total.real)
            Text(big, Modifier.testTag("walletBalance"), style = MaterialTheme.typography.headlineLarge.copy(fontSize = if (big.length > 11) 34.sp else 44.sp, lineHeight = 50.sp))
            if (big != exact) Text(exact + if (money.rate?.stale == true) " · older rate" else "", color = Muted)
        } else {
            Text("No money yet", Modifier.testTag("walletBalance"), style = MaterialTheme.typography.headlineLarge)
            Text("Add money to pay for orders. What you earn lands here too.", color = Muted)
        }
        if (total.test > 0) SmallText("Test money: " + MarketMoney.whole(total.test, test = true), Modifier.testTag("walletTestMoney"))
    }
    if (busy) CircularProgressIndicator(Modifier.padding(top = 14.dp).size(20.dp).semantics { contentDescription = "Checking your money" }, strokeWidth = 2.dp)
}

@Composable private fun WalletActivity(rows: List<JSONObject>, money: WalletMoneyText, ready: Boolean, checkFirst: Boolean, show: (String) -> Unit, takeBack: (String, String) -> Unit) {
    if (rows.isEmpty()) return
    val context = LocalContext.current
    var shown by remember { mutableIntStateOf(8) }
    Column(verticalArrangement = Arrangement.spacedBy(18.dp)) {
        Text("Activity", style = MaterialTheme.typography.titleLarge)
        rows.take(shown).forEach { row ->
            val kind = row.optString("kind"); val status = row.optString("status"); val mint = row.optString("mint"); val test = row.isTestMoney
            val entry = WalletWords.entry(kind, status)
            val amount = if (row.has("back")) row.optLong("back") else row.optLong("amount")
            val value = money.shown(amount, mint, test); val exact = money.exact(amount, mint, test)
            val note = entry.note ?: if (amount < row.optLong("amount")) "You sent ${money.exact(row.optLong("amount"), mint, test)}. Fees took the rest." else null
            val date = row.optLong("created_at").takeIf { it > 0 }?.let { DateUtils.formatDateTime(context, it * 1000, DateUtils.FORMAT_SHOW_DATE or DateUtils.FORMAT_ABBREV_MONTH or DateUtils.FORMAT_SHOW_TIME) }
            val fee = row.optLong("fee").takeIf { it > 0 && entry.direction < 0 }?.let { "Fee " + money.exact(it, mint, test) }
            Column {
                Row(Modifier.fillMaxWidth().semantics(mergeDescendants = true) {}, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                        Text(entry.title, fontWeight = FontWeight.Medium)
                        note?.let { SmallText(it) }
                        SmallText(listOfNotNull(date, fee).joinToString(" · "))
                    }
                    Column(horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(3.dp)) {
                        Text((if (entry.direction > 0) "+" else if (entry.direction < 0) "−" else "") + value, color = if (entry.direction == 0) Muted else Ink, fontWeight = FontWeight.Medium)
                        if (value != exact) SmallText(exact)
                    }
                }
                val operation = row.optString("operation_id").takeUnless { it.isBlank() || it == "null" }
                if (kind == "token_send" && status == "pending" && operation != null) Row(horizontalArrangement = Arrangement.spacedBy(20.dp)) {
                    QuietButton("Show code again", enabled = ready && !checkFirst) { show(operation) }
                    QuietButton("Take back", enabled = ready) { takeBack(mint, operation) }
                }
            }
        }
        if (rows.size > shown) QuietButton("Show more") { shown += 40 }
    }
}

@Composable private fun PaymentReview(review: JSONObject, money: WalletMoneyText, atMost: Boolean) = WalletCard {
    val mint = review.getString("mint_url")
    @Composable fun line(title: String, sats: Long, total: Boolean = false) {
        val value = money.shown(sats, mint); val exact = money.exact(sats, mint); val style = if (total) MaterialTheme.typography.titleMedium else MaterialTheme.typography.bodyLarge
        Row(Modifier.fillMaxWidth().semantics(mergeDescendants = true) {}, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(title, Modifier.weight(1f), color = if (total) Ink else Muted, style = style)
            Column(horizontalAlignment = Alignment.End) { Text(value, style = style); if (value != exact) SmallText(exact) }
        }
    }
    line("Amount", review.getLong("amount_sat"))
    line(if (atMost) "Fee, at most" else "Fee", review.getLong("fee_sat"))
    line(if (atMost) "Total, at most" else "Total", review.getLong("max_total_sat"), total = true)
}

@Composable private fun PayFrom(sources: List<WalletWords.Money>, payer: String, money: WalletMoneyText, enabled: Boolean, choose: (String) -> Unit) {
    if (sources.size < 2) return
    Column {
        Text("Pay from", style = MaterialTheme.typography.titleSmall)
        sources.forEach { source -> ChoiceRow((if (source.test) "Test money" else mintLabel(source.mint)) + " · " + money.shown(source.sats, source.mint, source.test), source.mint == payer, enabled) { choose(source.mint) } }
    }
}
@Composable private fun ChoiceRow(text: String, chosen: Boolean, enabled: Boolean = true, choose: () -> Unit) =
    Row(Modifier.fillMaxWidth().selectable(chosen, enabled, Role.RadioButton, onClick = choose).padding(vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) { RadioButton(chosen, onClick = null, enabled = enabled); Spacer(Modifier.width(10.dp)); Text(text) }

@Composable private fun ReceiveMoney(text: String, code: String?, checking: Boolean, wallet: NativeWalletState, money: WalletMoneyText, take: (String) -> Unit, scan: () -> Unit, accept: (String) -> Unit) {
    val preview = wallet.preview
    if (preview == null) {
        if (code == null || wallet.error == TOKEN_REVIEW_ERROR) Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("Paste or scan a payment code", style = MaterialTheme.typography.titleMedium)
            // Above the field, where the keyboard never covers it.
            if (wallet.error.isNotBlank()) Text(wallet.error, color = MaterialTheme.colorScheme.error)
            WalletField(text, take, "Payment code", Modifier.testTag("walletCode"), lines = 3)
            PasteOrScan(true, take, scan)
            if (wallet.error.isBlank()) SmallText(if (text.isBlank() || checking) "The money goes straight into your wallet." else TOKEN_REVIEW_ERROR)
        } else if (wallet.busy || wallet.error.isBlank()) Text("Adding the money to your wallet…", color = Muted)
        else {
            Text(wallet.error, color = MaterialTheme.colorScheme.error)
            MarketButton("Try again", Modifier.testTag("walletReceiveAgain")) { take(code) }
            QuietButton("Use another code", Modifier.testTag("walletOtherCode")) { take("") }
        }
        return
    }
    val mint = preview.getString("mint"); val test = preview.isTestMoney; val sats = preview.optLong("amount")
    val shown = money.shown(sats, mint, test); val exact = money.exact(sats, mint, test)
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(shown, style = MaterialTheme.typography.headlineLarge)
        if (shown != exact) SmallText(exact)
        if (test) SmallText("Test money without value.")
    }
    WalletCard {
        Text("Kept by " + mintLabel(mint), style = MaterialTheme.typography.titleMedium)
        SmallText(mint)
        SmallText("This service holds the money until you spend it. Accept it only if you trust them. They may take a small fee.")
    }
    if (wallet.error.isNotBlank()) Text(wallet.error, color = MaterialTheme.colorScheme.error)
    MarketButton(if (wallet.busy) "Adding the money…" else "Accept", Modifier.testTag("walletAccept"), enabled = !wallet.busy) { accept(mint) }
    QuietButton("Use another code", Modifier.testTag("walletOtherCode"), enabled = !wallet.busy) { take("") }
}

private const val BACKUP_BYTES = 64 * 1024 * 1024

@Composable private fun SaveBackup(session: NativeWalletSession, wallet: NativeWalletState, ready: Boolean, person: String, words: KeptWords?) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var open by remember { mutableStateOf(false) }
    var password by remember { mutableStateOf("") }
    var repeated by remember { mutableStateOf("") }
    var problem by remember { mutableStateOf("") }
    fun saved(message: String) { session.state.value = session.state.value.copy(backup = "", message = message) }
    val file = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/json")) { target: Uri? ->
        val backup = session.state.value.backup
        if (target != null && backup.isNotBlank()) scope.launch {
            withContext(Dispatchers.IO) { runCatching { requireNotNull(context.contentResolver.openOutputStream(target, "wt")).use { it.write(backup.toByteArray()) } } }
                .onSuccess { saved("Backup saved.") }.onFailure { problem = "The backup could not be saved." }
        }
    }
    Fold("Save a backup", open, { open = !open; password = ""; repeated = "" }) {
        val outside = entries(wallet.snapshot, "balances").filter { it.optLong("amount") > 0 }.map { it.optString("mint") }.filter { it !in PaymentMints.all && !isTestMint(it) }.map(::mintLabel)
        SmallText(WalletWords.whyBackup(words?.money == true, outside))
        WalletField(password, { password = it }, "Backup password", secret = true, enabled = !wallet.busy, hint = "At least 12 characters")
        WalletField(repeated, { repeated = it }, "Repeat password", secret = true, enabled = !wallet.busy)
        WalletWords.passwordProblem(password, repeated)?.let { SmallText(it) }
        MarketButton("Save backup", primary = false, enabled = ready && password.toByteArray().size >= 12 && password == repeated) { val secret = password; password = ""; repeated = ""; problem = ""; session.run { exportBackup(secret); withContext(Dispatchers.Main) { runCatching { file.launch(WalletWords.backupName(person)) } } } }
        if (wallet.busy) SmallText("Working…")
        SmallText("It holds everything in this wallet, locked with your password. Without the password nobody can open it, so keep that somewhere else.")
        SmallText(WalletWords.backupOpens(words != null))
        if (wallet.backup.isNotBlank()) {
            Text("Your backup is ready.")
            MarketButton("Save to a file") { file.launch(WalletWords.backupName(person)) }
            QuietButton("Copy the backup instead") { runCatching { copySensitive(context, wallet.backup) }.onSuccess { saved("Backup copied.") }.onFailure { problem = "This backup is too large to copy. Save it to a file." } }
        }
        if (problem.isNotBlank()) Text(problem, color = MaterialTheme.colorScheme.error)
    }
}

@Composable private fun LostDeviceCard(busy: Boolean, bringing: Boolean, asking: Boolean, keepApart: () -> Unit = {}, bring: () -> Unit) = Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
    if (asking) Text("Did you lose your other device?", style = MaterialTheme.typography.titleMedium)
    SmallText("Your 12 words can bring the money of a lost device here. If you still use that device, leave the money there. A payment that nobody has collected yet comes back too, so pay it again.")
    MarketButton("Bring my money here", Modifier.testTag("walletBringMoney"), primary = asking, enabled = !busy, onClick = bring)
    if (asking) QuietButton("I still use it", Modifier.testTag("walletKeepApart"), enabled = !busy, onClick = keepApart)
    if (bringing && busy) SmallText("Looking for your money. This can take a minute…")
}

@Composable private fun RestoreBackup(session: NativeWalletSession, wallet: NativeWalletState, orders: List<EscrowInboxCard>, open: Boolean, toggle: () -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var backup by remember { mutableStateOf("") }
    var fromBrowser by remember { mutableStateOf(false) }
    var pasting by remember { mutableStateOf(false) }
    var password by remember { mutableStateOf("") }
    var stopped by remember { mutableStateOf(false) }
    var problem by remember { mutableStateOf("") }
    val file = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { source: Uri? ->
        if (source != null) scope.launch {
            withContext(Dispatchers.IO) { runCatching { readBackup(context, source) } }
                .onSuccess { (raw, browser) -> backup = raw; fromBrowser = browser; pasting = false; problem = "" }.onFailure { problem = "Choose a wallet backup file under 64 MB." }
        }
    }
    LaunchedEffect(backup, pasting) {
        if (pasting) {
            fromBrowser = if (backup.isBlank()) false else withContext(Dispatchers.Default) { isBrowserWalletBackup(backup) }
        }
    }
    Fold("Restore a backup", open, { password = ""; toggle() }) {
        val chosen = backup.isNotBlank()
        val finished = orders.filter { it.past }.map { it.id }
        val keeps = if (wallet.untouched) "" else wallet.snapshot.optString("keeps").takeUnless { it == "protected" && finished.isNotEmpty() && orders.none { order -> order.joined && !order.past } }.orEmpty()
        MarketButton(if (backup.isBlank() || pasting) "Choose backup file" else "Backup file selected", primary = false, enabled = !wallet.busy) { file.launch(arrayOf("application/json", "application/octet-stream", "text/*")) }
        if (pasting) WalletField(backup, { backup = it }, "Copied backup", enabled = !wallet.busy, lines = 2) else QuietButton("Paste a copied backup instead", enabled = !wallet.busy) { backup = ""; fromBrowser = false; pasting = true }
        when {
            !chosen -> SmallText("A backup from the app or from a browser opens here.")
            fromBrowser -> SmallText("This backup was made in a browser. Its money moves into the wallet on this device, so the browser has nothing left to spend.")
            keeps.isNotEmpty() -> SmallText(WalletWords.keeps(keeps))
            else -> {
                SmallText("The wallet from your backup opens for your current profile on this device." + if (wallet.untouched) "" else " It takes the place of the empty wallet here.")
                if (entries(wallet.snapshot, "activity").any { it.optString("kind") == "top_up" && it.optString("status") == "pending" }) SmallText("The code you made for adding money stops working then, so don’t pay it.")
            }
        }
        // The button stays in sight above the keyboard, together with the password it needs.
        if (chosen && (fromBrowser || keeps.isEmpty())) Column(Modifier.fillMaxWidth().comesIntoView().staysAboveKeyboard(), verticalArrangement = Arrangement.spacedBy(14.dp)) {
            WalletField(password, { password = it }, "Backup password", secret = true, enabled = !wallet.busy)
            WalletWords.passwordHint(password)?.let { SmallText(it) }
            if (fromBrowser) MarketButton("Move the money here", enabled = !wallet.busy && password.toByteArray().size >= 12) {
                val data = backup; val secret = password; password = ""; problem = ""
                session.run { collectBackup(data, secret); backup = ""; fromBrowser = false }
            } else Row(Modifier.fillMaxWidth().toggleable(stopped, !wallet.busy, Role.Checkbox) { stopped = it }.padding(vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                Checkbox(stopped, onCheckedChange = null, enabled = !wallet.busy); Spacer(Modifier.width(10.dp)); Text("I stopped using the original wallet and want to restore on this device")
            }
            if (!fromBrowser) MarketButton("Restore wallet", enabled = !wallet.busy && stopped && password.toByteArray().size >= 12) {
                val data = backup; val secret = password; password = ""; problem = ""
                session.run { restoreBackup(data, secret, finished); backup = ""; fromBrowser = false }
            }
        }
        if (wallet.busy) SmallText("Working…")
        if (problem.isNotBlank()) Text(problem, color = MaterialTheme.colorScheme.error)
    }
}
private fun readBackup(context: Context, source: Uri): Pair<String, Boolean> = requireNotNull(context.contentResolver.openInputStream(source)).use { input ->
    val bytes = ByteArrayOutputStream(); val chunk = ByteArray(65_536)
    while (true) { val count = input.read(chunk); if (count < 0) break; require(bytes.size() + count <= BACKUP_BYTES); bytes.write(chunk, 0, count) }
    require(bytes.size() > 0)
    val text = bytes.toByteArray().decodeToString()
    text to isBrowserWalletBackup(text)
}

@Composable private fun WalletPlaces(places: List<WalletWords.Money>, money: WalletMoneyText, keeper: String, choose: (String) -> Unit) = Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
    Text("Where your money is kept", style = MaterialTheme.typography.titleSmall)
    SmallText("These services hold your bitcoin until you spend it. The key to it is on this device and in your backups.")
    places.forEach { place ->
        val value = money.shown(place.sats, place.mint, place.test); val exact = money.exact(place.sats, place.mint, place.test)
        Row(Modifier.fillMaxWidth().semantics(mergeDescendants = true) {}, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Column(Modifier.weight(1f)) { Text("Kept by " + mintLabel(place.mint)); if (place.test) SmallText("Test money without value") }
            Column(horizontalAlignment = Alignment.End) { Text(value); if (value != exact) SmallText(exact) }
        }
    }
    val options = remember(places) { (PaymentMints.all + places.map { it.mint }).distinct() }
    var typing by remember { mutableStateOf(keeper !in options) }
    Column {
        Text("Keep new money at", style = MaterialTheme.typography.titleSmall)
        options.forEach { option -> ChoiceRow(mintLabel(option) + if (isTestMint(option)) " · Test money" else "", !typing && option == keeper) { typing = false; choose(option) } }
        ChoiceRow("Another service", typing) { if (!typing) { typing = true; choose("") } }
    }
    if (typing) WalletField(keeper, choose, "Web address of the service", keyboard = KeyboardType.Uri, hint = if (walletKeeper(keeper) == keeper.trim()) null else "Enter an address that starts with https://")
}

/** Android hides this from the clipboard preview. */
internal fun copySensitive(context:Context,text:String){
    val clip=ClipData.newPlainText("Payment",text)
    if(Build.VERSION.SDK_INT>=33)clip.description.extras=PersistableBundle().apply {putBoolean(ClipDescription.EXTRA_IS_SENSITIVE,true)}
    (context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager).setPrimaryClip(clip)
}
/** Longer payment codes make a picture too fine to read from a screen. The web uses the same limit. */
private const val SCANNABLE = 1500
internal fun paymentCodeModules(code: String): BitMatrix? = if (code.isEmpty() || code.length > SCANNABLE) null else runCatching {
    QRCodeWriter().encode(code, BarcodeFormat.QR_CODE, 1, 1, mapOf(EncodeHintType.MARGIN to 4, EncodeHintType.ERROR_CORRECTION to ErrorCorrectionLevel.L))
}.getOrNull()
@Composable private fun PaymentCodeQr(code: String) {
    val picture by produceState<androidx.compose.ui.graphics.ImageBitmap?>(null, code) {
        value = withContext(Dispatchers.Default) {
            paymentCodeModules(shortPaymentCode(code))?.let { qr ->
                val dots = IntArray(qr.width * qr.height) { if (qr[it % qr.width, it / qr.width]) android.graphics.Color.BLACK else android.graphics.Color.WHITE }
                android.graphics.Bitmap.createBitmap(dots, qr.width, qr.height, android.graphics.Bitmap.Config.ARGB_8888).asImageBitmap()
            }
        }
    }
    val shown = picture ?: return
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        Image(shown, "Payment code", Modifier.widthIn(max = 320.dp).fillMaxWidth().aspectRatio(1f).clip(RoundedCornerShape(12.dp)).testTag("walletCodeQR"), filterQuality = FilterQuality.None)
        SmallText("The other person can scan this, or you can send it to them.")
    }
}
@Composable internal fun InvoiceQr(qr:JSONObject) {
    val modules=qr.optJSONArray("modules")?:return
    if(modules.length()==0||modules.length()>177)return
    Canvas(Modifier.fillMaxWidth().aspectRatio(1f).background(Color.White).padding(12.dp).semantics {contentDescription="Lightning invoice QR code"}) {
        val count=modules.length();val step=size.minDimension/(count+8)
        for(y in 0 until count){val row=modules.optJSONArray(y)?:continue;for(x in 0 until count)if(row.optBoolean(x))drawRect(Color.Black,Offset((x+4)*step,(y+4)*step),Size(step,step))}
    }
}
