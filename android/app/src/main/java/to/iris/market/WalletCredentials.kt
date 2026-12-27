package to.iris.market

import android.app.Application
import java.io.File
import java.security.SecureRandom
import to.iris.market.core.recoveryWalletSeed

/** Opened only by an explicit wallet action. A new wallet comes from the profile’s twelve words, or from nothing else when it has none. No seed is derived from a Nostr key. */
object WalletCredentials {
    class Material(val baseDirectory: File, val owner: String, val device: String, val seed: String)
    fun name(owner: String, device: String) = "cashu.seed.$owner.$device"
    @Synchronized fun loadOrCreate(application: Application, owner: String, device: String, importedSeed:String?=null): Material {
        require(validHex(owner,64) && validHex(device,64)) { "This profile could not open its wallet." }
        val base=File(application.noBackupFilesDir,"market-wallets")
        val directory=File(File(base,owner),device)
        val record=SecureRecord(application)
        val name=name(owner,device)
        require(importedSeed==null||validHex(importedSeed,128)) { "Invalid imported recovery key." }
        val stored=record.get(name)
        val walletFolder=File(directory,"cashu")
        val existing=listOf("seed-binding","wallet.sqlite","wallet.sqlite-wal","wallet.sqlite-shm","seed.json").any { File(walletFolder,it).exists() }
        // A key without a wallet opens nothing, so the key of a backup may take its place.
        if(stored.isNotBlank()&&(existing||importedSeed==null||importedSeed==stored)) {
            check(importedSeed==null||importedSeed==stored) { "Existing wallet recovery material was preserved. Restore into a new wallet." }
            check(validHex(stored,128)) { "The saved wallet recovery key is not valid." }
            check(directory.isDirectory || directory.mkdirs()) { "The wallet could not open." }
            return Material(base,owner,device,stored)
        }
        check(!existing) {
            "This wallet needs its recovery key. Its existing funds were preserved."
        }
        if(importedSeed!=null) {
            record.put(name,importedSeed)
            check(record.get(name)==importedSeed) { "The imported recovery key could not be saved securely." }
            check(directory.isDirectory || directory.mkdirs()) { "The wallet could not open." }
            return Material(base,owner,device,importedSeed)
        }
        val seed=record.get(RecoveryWords.name(owner)).takeIf {it.isNotBlank()}?.let {recoveryWalletSeed(it,owner,device)} ?: randomSeed()
        record.put(name,seed)
        check(record.get(name)==seed) { "The wallet recovery key could not be saved securely." }
        check(directory.isDirectory || directory.mkdirs()) { "The wallet could not open." }
        return Material(base,owner,device,seed)
    }
    /** For a profile without words. A backup file is what brings this money back. */
    private fun randomSeed(): String {
        val bytes=ByteArray(64).also {SecureRandom().nextBytes(it)}
        return bytes.joinToString("") {(it.toInt() and 255).toString(16).padStart(2,'0')}.also {bytes.fill(0)}
    }
    private fun validHex(value: String,count: Int)=value.length==count && value.all {it in '0'..'9' || it in 'a'..'f'}
}
