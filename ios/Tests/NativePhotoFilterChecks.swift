@main struct NativePhotoFilterChecks {
    static func main() {
        precondition(!NativePhotoFilter.includes(imageURL: nil, choice: nil, query: "", side: "offer", map: false))
        precondition(NativePhotoFilter.includes(imageURL: "https://photos.invalid/lamp.jpg", choice: nil, query: "", side: "offer", map: false))
        for context in [("lamp", "offer", false), ("", "request", false), ("", "offer", true)] {
            precondition(NativePhotoFilter.includes(imageURL: nil, choice: nil, query: context.0, side: context.1, map: context.2))
            precondition(!NativePhotoFilter.includes(imageURL: nil, choice: true, query: context.0, side: context.1, map: context.2))
        }
        precondition(NativePhotoFilter.includes(imageURL: nil, choice: false, query: "", side: "offer", map: false))
        precondition(NativePhotoFilter.wantsPhotos(choice: nil, query: "  \n", side: "offer", map: false))
        precondition(NativePhotoFilter.includes(imageURL: nil, choice: nil, query: "", side: "offer", map: false, photoless: true))
        precondition(!NativePhotoFilter.includes(imageURL: nil, choice: true, query: "", side: "offer", map: false, photoless: true))
        precondition(NativePhotoFilter.resolved(choice: nil, loading: false, anyPhotos: false) == false)
        precondition(NativePhotoFilter.resolved(choice: nil, loading: false, anyPhotos: true) == nil)
        precondition(NativePhotoFilter.resolved(choice: nil, loading: true, anyPhotos: false) == nil)
        precondition(NativePhotoFilter.resolved(choice: true, loading: false, anyPhotos: false) == true)
        // Something else in the status, such as a saved setting, never ends the loading.
        var underway = true
        for (status, expected) in [("Opening your market…", true), ("Connecting", true), ("Settings saved", true), ("Connected", false), ("Profile saved", false),
                                   ("Refreshing", true), ("Offline · reconnecting", false), ("Connecting", true), ("Could not connect · retrying", false)] {
            underway = NativePhotoFilter.underway(before: underway, status: status); precondition(underway == expected, status)
        }
        precondition(NativePhotoFilter.loading(underway: true, searching: false, browsing: false) && NativePhotoFilter.loading(underway: false, searching: true, browsing: true))
        precondition(!NativePhotoFilter.loading(underway: true, searching: true, browsing: false) && !NativePhotoFilter.loading(underway: false, searching: false, browsing: true))
        print("Native photo filter: 16 home/search/map/manual checks passed")
    }
}
