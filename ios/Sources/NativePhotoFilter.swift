import Foundation

/// Matches the web entry-feed preference; this never filters stored listings.
enum NativePhotoFilter {
    /// Nothing is missing yet while listings are on their way, or still being chosen for Home. A typed search says so itself.
    static func loading(underway: Bool, searching: Bool, browsing: Bool) -> Bool { searching ? browsing : underway }
    /// A round of loading goes on until its end was seen, whatever other news the status shows meanwhile.
    static func underway(before: Bool, status: String) -> Bool {
        if status == "Connected" || status.hasPrefix("Offline") || status.hasPrefix("Could not connect") { return false }
        return status.hasPrefix("Opening") || status == "Connecting" || status == "Refreshing" || before
    }
    /// The automatic default gives way when nothing has a photo, so the first page is never empty because of it.
    static func resolved(choice: Bool?, loading: Bool, anyPhotos: @autoclosure () -> Bool) -> Bool? {
        choice ?? (loading || anyPhotos() ? nil : false)
    }
    static func wantsPhotos(choice: Bool?, query: String, side: String, map: Bool) -> Bool {
        choice ?? (!map && query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && side == "offer")
    }
    static func includes(imageURL: String?, choice: Bool?, query: String, side: String, map: Bool, photoless: Bool = false) -> Bool {
        // Bitcoin, rides and deliveries are offered without a photo.
        (photoless && choice == nil) || !wantsPhotos(choice: choice, query: query, side: side, map: map) || !(imageURL ?? "").isEmpty
    }
}
