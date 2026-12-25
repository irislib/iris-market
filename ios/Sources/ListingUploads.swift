import SwiftUI
import PhotosUI
import UniformTypeIdentifiers
import ImageIO

struct ListingMediaUpload: Decodable {
    let url: String, nhash: String, fileLink: String, name: String, mime: String
    let size: Int, isImage: Bool
}
struct PreparedListingFile {
    let data: Data, name: String, mime: String
    static func read(_ url: URL) throws -> Self {
        let scoped = url.startAccessingSecurityScopedResource(); defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let type = UTType(filenameExtension: url.pathExtension), limit = type?.conforms(to: .image) == true ? 64 : 8
        let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
        guard size > 0, size <= limit * 1024 * 1024 else { throw CocoaError(.fileReadTooLarge) }
        let data = try Data(contentsOf: url, options: .mappedIfSafe)
        if type?.conforms(to: .image) == true { return try image(data, name: url.deletingPathExtension().lastPathComponent) }
        return Self(data: data, name: url.lastPathComponent, mime: type?.preferredMIMEType ?? "application/octet-stream")
    }
    /// Resizes a photo and drops its metadata, such as where it was taken.
    static func image(_ data: Data, name: String) throws -> Self {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = properties[kCGImagePropertyPixelWidth] as? Int,
              let height = properties[kCGImagePropertyPixelHeight] as? Int,
              width > 0, height > 0, width <= 64_000_000 / height,
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceThumbnailMaxPixelSize: 2560] as CFDictionary) else { throw CocoaError(.fileReadCorruptFile) }
        let output = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(output, UTType.jpeg.identifier as CFString, 1, nil) else { throw CocoaError(.fileWriteUnknown) }
        CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: 0.9] as CFDictionary)
        guard CGImageDestinationFinalize(destination), output.length <= 8 * 1024 * 1024 else { throw CocoaError(.fileWriteUnknown) }
        return Self(data: output as Data, name: name + ".jpg", mime: "image/jpeg")
    }
    /// What the bytes are, whatever the sender calls them.
    static func photoType(_ data: Data) -> String? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil), let type = (CGImageSourceGetType(source) as String?).flatMap({ UTType($0) }),
              [UTType.jpeg, .png, .webP, .gif].contains(type) else { return nil }
        return type.preferredMIMEType
    }
    /// A small picture for the screen.
    var thumbnail: Image? {
        guard mime.hasPrefix("image/"), let source = CGImageSourceCreateWithData(data as CFData, nil),
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceThumbnailMaxPixelSize: 640] as CFDictionary) else { return nil }
        return Image(decorative: image, scale: 1)
    }
}
