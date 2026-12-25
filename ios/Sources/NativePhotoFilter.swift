import Foundation

/// Matches the web entry-feed preference; this never filters stored listings.
enum NativePhotoFilter {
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
