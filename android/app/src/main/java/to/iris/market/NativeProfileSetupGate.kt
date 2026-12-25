package to.iris.market

internal object NativeProfileSetupGate {
    // update_profile is explicit setup. Local preferences/saves and discovery
    // remain available; the action waits in memory and continues once there is a name.
    private val writes = setOf("publish", "save_collection", "close", "edit", "contact", "create_invite", "accept_invite", "private_match", "send_message", "request_order", "request_basket_order", "update_order")
    fun requiresSetup(command: String, nameRequired: Boolean, demo: Boolean): Boolean =
        nameRequired && !demo && command in writes
}
