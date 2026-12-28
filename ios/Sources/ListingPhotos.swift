import SwiftUI
import PhotosUI

/// A photo or file chosen for a listing. It stays on this device until the listing is published.
struct ListingDraftFile: Identifiable {
    let id = UUID()
    let file: PreparedListingFile
    let thumbnail: Image?
    var upload: ListingMediaUpload?
    static let limit = 8
    init(_ file: PreparedListingFile) { self.file = file; thumbnail = file.thumbnail }
}

private struct ListingDraftTile: View {
    let item: ListingDraftFile
    var body: some View {
        Color.clear.overlay {
            if let image = item.thumbnail { image.resizable().scaledToFill() }
            else { VStack(spacing: 6) { Image(systemName: "doc.fill"); Text(item.file.name).font(.caption2).lineLimit(2).multilineTextAlignment(.center) }.padding(6) }
        }.background(MarketTheme.mint).clipShape(RoundedRectangle(cornerRadius: 14))
    }
}

/// Adds photos from the library, the camera or files. The first photo is the cover.
struct ListingPhotosField: View {
    @EnvironmentObject private var store: MarketStore
    @Binding var files: [ListingDraftFile]
    @Binding var preparing: Bool
    /// Something Home would show once it has a photo.
    let onHome: Bool
    @State private var chosen: [PhotosPickerItem] = []
    @State private var choosePhotos = false
    @State private var chooseFile = false
    @State private var takePhoto = false
    @State private var failed = false
    private let columns = [GridItem(.adaptive(minimum: 92, maximum: 130), spacing: 10)]
    private var hasCamera: Bool {
        #if os(iOS)
        UIImagePickerController.isSourceTypeAvailable(.camera)
        #else
        false
        #endif
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            LazyVGrid(columns: columns, alignment: .leading, spacing: 10) {
                ForEach(files) { item in
                    ListingDraftTile(item: item).aspectRatio(1, contentMode: .fit)
                        .overlay(alignment: .topTrailing) {
                            Button { files.removeAll { $0.id == item.id } } label: { Image(systemName: "xmark.circle.fill").marketFont(size: 24).symbolRenderingMode(.palette).foregroundStyle(MarketTheme.ink, MarketTheme.paper) }
                                .buttonStyle(.plain).padding(5).accessibilityLabel("Remove \(item.file.name)")
                        }
                }
                if files.count < ListingDraftFile.limit { addTile }
            }
            Text(failed ? "Could not use that file. Choose a photo, or a file under 8 MB." : onHome && files.isEmpty ? "Home shows listings with photos. People find others by searching." : "The first photo is the cover. Up to \(ListingDraftFile.limit).")
                .font(.footnote).foregroundStyle(failed ? .red : MarketTheme.muted)
        }
        .padding(.vertical, 4)
        .photosPicker(isPresented: $choosePhotos, selection: $chosen, maxSelectionCount: max(1, ListingDraftFile.limit - files.count), selectionBehavior: .ordered, matching: .images)
        .onChange(of: chosen) { items in
            guard !items.isEmpty else { return }
            chosen = []
            prepare(items.map { item in {
                guard let data = try await item.loadTransferable(type: Data.self) else { throw CocoaError(.fileReadCorruptFile) }
                return try PreparedListingFile.image(data, name: "Photo")
            } })
        }
        .fileImporter(isPresented: $chooseFile, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            guard case .success(let urls) = result else { return }
            prepare(urls.map { url in { try PreparedListingFile.read(url) } })
        }
        #if os(iOS)
        .fullScreenCover(isPresented: $takePhoto) {
            ListingCamera { photo in
                takePhoto = false
                if let photo { prepare([{ try PreparedListingFile.image(photo, name: "Photo") }]) }
            }.ignoresSafeArea()
        }
        #endif
        .onChange(of: store.snapshot.publicKey) { _ in files = []; failed = false }
    }
    private var addTile: some View {
        Menu {
            Button { choosePhotos = true } label: { Label("Choose photos", systemImage: "photo.fill.on.rectangle.fill") }
            if hasCamera { Button { takePhoto = true } label: { Label("Take a photo", systemImage: "camera.fill") } }
            Button { chooseFile = true } label: { Label("Choose a file", systemImage: "folder.fill") }
        } label: {
            Color.clear.aspectRatio(1, contentMode: .fit).overlay {
                VStack(spacing: 7) {
                    if preparing { ProgressView() } else { Image(systemName: "camera.fill").marketFont(size: 22) }
                    Text(files.isEmpty ? "Add photos" : "Add more").marketFont(size: 13, weight: .semibold)
                }.foregroundStyle(MarketTheme.ink)
            }
            .overlay { RoundedRectangle(cornerRadius: 14).strokeBorder(MarketTheme.muted.opacity(0.5), style: StrokeStyle(lineWidth: 2, dash: [6, 5])) }
            .contentShape(RoundedRectangle(cornerRadius: 14))
        }.buttonStyle(.plain).disabled(preparing).accessibilityIdentifier("listingUpload").accessibilityLabel(files.isEmpty ? "Add photos" : "Add more photos")
    }
    private func prepare(_ loads: [() async throws -> PreparedListingFile]) {
        preparing = true; failed = false
        let owner = store.snapshot.publicKey
        Task {
            for load in loads.prefix(ListingDraftFile.limit - files.count) {
                let file = try? await Task.detached(priority: .userInitiated) { try await load() }.value
                guard store.snapshot.publicKey == owner else { break }
                if let file { files.append(ListingDraftFile(file)) } else { failed = true }
            }
            preparing = false
        }
    }
}

/// The chosen photos on the review page.
struct ListingDraftPhotos: View {
    let files: [ListingDraftFile]
    var body: some View {
        if !files.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 10) { ForEach(files) { ListingDraftTile(item: $0).frame(width: 150, height: 150) } }
            }.accessibilityLabel("\(files.count) \(files.count == 1 ? "photo or file" : "photos or files")")
        }
    }
}

/// Photos of a published listing. Swipe for more.
struct ListingPhotosView: View {
    let listing: MarketListing
    @State private var page = 0
    @State private var large = false
    @Environment(\.displayScale) private var displayScale
    #if os(macOS)
    private let targetSize = CGSize(width: 760, height: 340)
    #else
    private let targetSize = CGSize(width: 600, height: 340)
    #endif
    private var photos: [URL] { ([listing.imageUrl].compactMap { $0 } + (listing.photos ?? [])).compactMap(URL.init(string:)) }
    var body: some View {
        let photos = photos
        Group {
            if photos.count > 1 {
                #if os(iOS)
                TabView(selection: $page) { ForEach(Array(photos.enumerated()), id: \.offset) { index, url in photo(url).tag(index) } }
                    .tabViewStyle(.page(indexDisplayMode: .never))
                    .overlay(alignment: .bottomTrailing) { counter(photos.count) }
                #else
                photo(photos[min(page, photos.count - 1)])
                    .overlay {
                        HStack { turn("chevron.left", "Previous photo", page > 0) { page -= 1 }; Spacer(); turn("chevron.right", "Next photo", page < photos.count - 1) { page += 1 } }.padding(12)
                    }
                    .overlay(alignment: .bottomTrailing) { counter(photos.count) }
                #endif
            } else if let url = photos.first { photo(url) }
            else { ListingPlaceholder(category: listing.category) }
        }.frame(height: photos.isEmpty ? 120 : photos.count > 1 ? 340 : 285).clipped().clipShape(RoundedRectangle(cornerRadius: 28))
            .accessibilityElement(children: .contain).accessibilityIdentifier("listingPhotos")
            .photoPages(isPresented: $large, title: listing.title, page: $page) {
                let known = MarketImageCache.quantizedPixels(points: targetSize.width, scale: displayScale)
                return photos.map { url in
                    PhotoItem(id: url.absoluteString, preview: MarketImageCache.shared.cachedImage(for: url, maxPixelSize: known)) { await MarketImageCache.shared.image(for: url, maxPixelSize: PhotoItem.maxPixelSize) }
                }
            }
    }
    private func photo(_ url: URL) -> some View {
        CachedAsyncImage(url: url, targetSize: targetSize) { image in
            Button { large = true } label: { Color.clear.overlay { image.resizable().scaledToFill() }.clipped().contentShape(Rectangle()) }.buttonStyle(.plain).accessibilityLabel("Open photo in full size")
        } placeholder: {
            ListingPlaceholder(category: listing.category)
        }
    }
    private func counter(_ count: Int) -> some View {
        Text("\(page + 1) / \(count)").marketFont(size: 12, weight: .semibold).monospacedDigit().foregroundStyle(.white).padding(.horizontal, 10).padding(.vertical, 5)
            .background(.black.opacity(0.55), in: Capsule()).padding(14).accessibilityLabel("Photo \(page + 1) of \(count)")
    }
    private func turn(_ symbol: String, _ label: String, _ enabled: Bool, _ action: @escaping () -> Void) -> some View {
        Button(action: action) { Image(systemName: symbol).marketFont(size: 15, weight: .bold).foregroundStyle(.white).frame(width: 34, height: 34).background(.black.opacity(0.55), in: Circle()) }
            .buttonStyle(.plain).opacity(enabled ? 1 : 0).disabled(!enabled).accessibilityLabel(label)
    }
}

#if os(iOS)
struct ListingCamera: UIViewControllerRepresentable {
    let done: (UIImage?) -> Void
    func makeCoordinator() -> Coordinator { Coordinator(done: done) }
    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera; picker.delegate = context.coordinator
        return picker
    }
    func updateUIViewController(_ controller: UIImagePickerController, context: Context) {}
    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let done: (UIImage?) -> Void
        init(done: @escaping (UIImage?) -> Void) { self.done = done }
        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            done(info[.originalImage] as? UIImage)
        }
        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { done(nil) }
    }
}
#endif
