import SwiftUI
import PhotosUI
import UniformTypeIdentifiers
import ImageIO

/// A photo chosen for a conversation. It leaves this device only with Send, locked for the people in the chat.
struct ChatPhotoDraft: Identifiable {
    let id = UUID()
    let file: PreparedListingFile
    let thumbnail: Image?
    /// Set once it is uploaded, so trying again never sends it twice.
    var link: String?
    static let limit = 6
    init(_ file: PreparedListingFile) { self.file = file; thumbnail = file.thumbnail }
}

/// Adds photos from the library or the camera, on a Mac also from files.
struct ChatPhotoButton: View {
    @EnvironmentObject private var store: MarketStore
    @Binding var photos: [ChatPhotoDraft]
    @Binding var problem: String?
    @State private var chosen: [PhotosPickerItem] = []
    @State private var choosePhotos = false
    @State private var takePhoto = false
    @State private var chooseFile = false
    @State private var preparing = false
    private var hasCamera: Bool {
        #if os(iOS)
        UIImagePickerController.isSourceTypeAvailable(.camera)
        #else
        false
        #endif
    }
    var body: some View {
        Group {
            if hasCamera {
                Menu {
                    Button { choosePhotos = true } label: { Label("Choose photos", systemImage: "photo.fill.on.rectangle.fill") }
                    Button { takePhoto = true } label: { Label("Take a photo", systemImage: "camera.fill") }
                } label: { symbol }
            } else {
                #if os(macOS)
                Menu {
                    Button { chooseFile = true } label: { Label("Choose a file", systemImage: "folder.fill") }
                    Button { choosePhotos = true } label: { Label("Choose photos", systemImage: "photo.fill.on.rectangle.fill") }
                } label: { symbol }.menuStyle(.button).menuIndicator(.hidden).fixedSize()
                #else
                Button { choosePhotos = true } label: { symbol }
                #endif
            }
        }
        .buttonStyle(.plain).disabled(preparing || photos.count >= ChatPhotoDraft.limit).accessibilityLabel("Add photos").accessibilityIdentifier("chatPhotos")
        .photosPicker(isPresented: $choosePhotos, selection: $chosen, maxSelectionCount: max(1, ChatPhotoDraft.limit - photos.count), selectionBehavior: .ordered, matching: .images)
        .onChange(of: chosen) { items in
            guard !items.isEmpty else { return }
            chosen = []
            prepare(items.map { item in {
                guard let data = try await item.loadTransferable(type: Data.self) else { throw CocoaError(.fileReadCorruptFile) }
                return try PreparedListingFile.image(data, name: "Photo")
            } })
        }
        #if os(macOS)
        .fileImporter(isPresented: $chooseFile, allowedContentTypes: [.image], allowsMultipleSelection: true) { result in
            guard case .success(let urls) = result else { return }
            prepare(urls.prefix(ChatPhotoDraft.limit - photos.count).map { url in { try PreparedListingFile.read(url) } })
        }
        #endif
        #if os(iOS)
        .fullScreenCover(isPresented: $takePhoto) {
            ListingCamera { photo in
                takePhoto = false
                if let photo { prepare([{ try PreparedListingFile.image(photo, name: "Photo") }]) }
            }.ignoresSafeArea()
        }
        #endif
    }
    private var symbol: some View {
        Group { if preparing { ProgressView() } else { Image(systemName: "camera.fill").marketFont(size: 18) } }
            .foregroundStyle(MarketTheme.ink).frame(width: 44, height: 44).background(MarketTheme.surface, in: Circle()).contentShape(Circle())
    }
    private func prepare(_ loads: [() async throws -> PreparedListingFile]) {
        preparing = true; problem = nil
        let owner = store.snapshot.publicKey
        Task {
            for load in loads.prefix(ChatPhotoDraft.limit - photos.count) {
                let file = try? await Task.detached(priority: .userInitiated) { try await load() }.value
                guard store.snapshot.publicKey == owner else { break }
                if let file { photos.append(ChatPhotoDraft(file)) } else { problem = "Could not use that photo. Choose another one." }
            }
            preparing = false
        }
    }
}

/// The chosen photos above the text field.
struct ChatPhotoStrip: View {
    @Binding var photos: [ChatPhotoDraft]
    let sending: Bool
    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 10) {
                ForEach(Array(photos.enumerated()), id: \.element.id) { index, photo in
                    Color.clear.frame(width: 72, height: 72).overlay { photo.thumbnail?.resizable().scaledToFill() }.background(MarketTheme.mint).clipShape(RoundedRectangle(cornerRadius: 14))
                        .overlay(alignment: .topTrailing) {
                            Button { photos.removeAll { $0.id == photo.id } } label: { Image(systemName: "xmark.circle.fill").marketFont(size: 22).symbolRenderingMode(.palette).foregroundStyle(MarketTheme.paper, MarketTheme.ink) }
                                .buttonStyle(.plain).padding(3).disabled(sending).accessibilityLabel("Remove photo \(index + 1)")
                        }
                }
                if sending { ProgressView("Sending…").marketFont(size: 13).padding(.leading, 6) }
            }.padding(.horizontal, 16)
        }.padding(.top, 10).accessibilityIdentifier("chatPhotoDraft")
    }
}

/// A photo or file in a message. A picture from somebody you never answered waits for a tap.
struct ChatFileView: View {
    @EnvironmentObject private var store: MarketStore
    let file: MarketFile
    let open: Bool
    @State private var image: CGImage?
    @State private var working = false
    @State private var failed = false
    @State private var large = false
    @State private var saving: PrivateFileDocument?
    var body: some View {
        if file.image { photo.task(id: file) { image = store.privatePhoto(file); if open && image == nil { await load() } } }
        else {
            Button { Task { await save() } } label: { Label(failed ? "Not available. Try again" : "Save \(file.name)", systemImage: "arrow.down.doc.fill").marketFont(size: 14, weight: .semibold).multilineTextAlignment(.leading) }
                .disabled(working || store.demo)
                .fileExporter(isPresented: Binding(get: { saving != nil }, set: { if !$0 { saving = nil } }), document: saving, contentType: .data, defaultFilename: file.name) { _ in saving = nil }
        }
    }
    private var photo: some View {
        Group {
            if let image {
                Button { large = true } label: { Color.clear.overlay { Image(decorative: image, scale: 1).resizable().scaledToFill() }.clipped().contentShape(Rectangle()) }.accessibilityLabel("Open photo")
            } else if working { ProgressView("Opening photo…") }
            else { Button { Task { await load() } } label: { Text(failed ? "Photo not available. Try again" : "Show photo").fontWeight(.semibold).multilineTextAlignment(.center).frame(maxWidth: .infinity, maxHeight: .infinity).contentShape(Rectangle()) } }
        }
        .buttonStyle(.plain).marketFont(size: 14).foregroundStyle(MarketTheme.ink)
        .frame(width: 220, height: 165).background(MarketTheme.paper).clipShape(RoundedRectangle(cornerRadius: 14))
        .sheet(isPresented: $large) { if let image { ChatPhotoPage(file: file, preview: image) } }
    }
    private func load() async {
        working = true; failed = false; defer { working = false }
        do { image = try await store.openPrivatePhoto(file, maxPixelSize: 640) } catch { failed = !Task.isCancelled }
    }
    private func save() async {
        working = true; failed = false; defer { working = false }
        do { saving = PrivateFileDocument(data: try await store.openPrivateFile(file.nhash)) } catch { failed = true }
    }
}

/// One photo as large as the screen. Tap twice for details.
private struct ChatPhotoPage: View {
    @EnvironmentObject private var store: MarketStore
    @Environment(\.dismiss) private var dismiss
    let file: MarketFile
    let preview: CGImage
    @State private var fullImage: CGImage?
    @State private var close = false
    var body: some View {
        let shown = fullImage ?? preview
        GeometryReader { space in
            ScrollView([.horizontal, .vertical]) {
                Image(decorative: shown, scale: 1).resizable().scaledToFit()
                    .frame(width: space.size.width * (close ? 2.5 : 1), height: space.size.height * (close ? 2.5 : 1))
                    .accessibilityElement().accessibilityLabel("Photo").accessibilityAddTraits(.isImage)
                    .onTapGesture(count: 2) { withAnimation { close.toggle() } }
            }
        }
        .background(Color.black.ignoresSafeArea())
        .overlay(alignment: .topTrailing) {
            Button { dismiss() } label: { Image(systemName: "xmark").marketFont(size: 15, weight: .bold).foregroundStyle(.white).frame(width: 44, height: 44).background(.black.opacity(0.55), in: Circle()) }
                .buttonStyle(.plain).padding(14).keyboardShortcut(.cancelAction).accessibilityLabel("Close photo")
        }
        .task(id: file.nhash) {
            if let cached = store.privatePhoto(file, maxPixelSize: 2048) {
                fullImage = cached
                return
            }
            if let loaded = try? await store.openPrivatePhoto(file, maxPixelSize: 2048), !Task.isCancelled {
                fullImage = loaded
            }
        }
        .marketSheetFrame()
    }
}

private struct PrivateFileDocument: FileDocument {
    static var readableContentTypes: [UTType] { [.data] }
    let data: Data
    init(data: Data) { self.data = data }
    init(configuration: ReadConfiguration) throws { data = configuration.file.regularFileContents ?? Data() }
    func fileWrapper(configuration: WriteConfiguration) throws -> FileWrapper { FileWrapper(regularFileWithContents: data) }
}

final class PrivatePhoto { let image: CGImage; init(_ image: CGImage) { self.image = image } }
extension MarketStore {
    private static func privatePhotoKey(_ file: MarketFile, maxPixelSize: Int) -> NSString {
        "\(file.nhash)|\(maxPixelSize)" as NSString
    }
    func privatePhoto(_ file: MarketFile, maxPixelSize: Int = 640) -> CGImage? {
        privatePhotos.object(forKey: Self.privatePhotoKey(file, maxPixelSize: maxPixelSize))?.image
    }
    /// The bytes decide what is shown as a photo, never its name.
    func openPrivatePhoto(_ file: MarketFile, maxPixelSize: Int = 640) async throws -> CGImage {
        let key = Self.privatePhotoKey(file, maxPixelSize: maxPixelSize)
        if let known = privatePhotos.object(forKey: key)?.image { return known }
        let data = try await openPrivateFile(file.nhash)
        let image: CGImage = try await Task.detached(priority: .userInitiated) {
            guard PreparedListingFile.photoType(data) != nil,
                  let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
                  let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                    kCGImageSourceCreateThumbnailFromImageAlways: true,
                    kCGImageSourceCreateThumbnailWithTransform: true,
                    kCGImageSourceShouldCacheImmediately: true,
                    kCGImageSourceThumbnailMaxPixelSize: maxPixelSize
                  ] as CFDictionary)
            else { throw CocoaError(.fileReadCorruptFile) }
            return image
        }.value
        privatePhotos.setObject(PrivatePhoto(image), forKey: key, cost: image.bytesPerRow * image.height)
        return image
    }
}
