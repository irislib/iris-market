import SwiftUI
import PhotosUI
import UniformTypeIdentifiers
import ImageIO
#if os(iOS)
import UIKit
#endif

struct ListingMediaUpload: Decodable {
    let url: String, nhash: String, fileLink: String, name: String, mime: String
    let size: Int, isImage: Bool
}
struct PreparedListingFile: @unchecked Sendable {
    let data: Data, name: String, mime: String
    private let thumbnailCGImage: CGImage?
    init(data: Data, name: String, mime: String, thumbnailCGImage: CGImage? = nil) {
        self.data = data; self.name = name; self.mime = mime; self.thumbnailCGImage = thumbnailCGImage
    }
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
        guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = properties[kCGImagePropertyPixelWidth] as? Int,
              let height = properties[kCGImagePropertyPixelHeight] as? Int,
              width > 0, height > 0, width <= 64_000_000 / height,
              let fullImage = CGImageSourceCreateThumbnailAtIndex(source, 0, [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceThumbnailMaxPixelSize: 2560] as CFDictionary) else { throw CocoaError(.fileReadCorruptFile) }
        let thumb: CGImage? = max(fullImage.width, fullImage.height) <= 640
            ? fullImage
            : CGImageSourceCreateThumbnailAtIndex(source, 0, [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceShouldCacheImmediately: true, kCGImageSourceThumbnailMaxPixelSize: 640] as CFDictionary)
        return try encodePreparedImage(fullImage, thumbnail: thumb, name: name)
    }
    #if os(iOS)
    /// Resizes and encodes a captured camera UIImage off the main thread without EXIF metadata.
    static func image(_ captured: UIImage, name: String) throws -> Self {
        let pixelSize = CGSize(width: captured.size.width * captured.scale, height: captured.size.height * captured.scale)
        guard pixelSize.width > 0, pixelSize.height > 0 else { throw CocoaError(.fileReadCorruptFile) }
        let scale = min(1, 2560 / max(pixelSize.width, pixelSize.height))
        let targetSize = CGSize(width: max(1, (pixelSize.width * scale).rounded()), height: max(1, (pixelSize.height * scale).rounded()))
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        let rendered = UIGraphicsImageRenderer(size: targetSize, format: format).image { _ in
            captured.draw(in: CGRect(origin: .zero, size: targetSize))
        }
        guard let fullImage = rendered.cgImage else { throw CocoaError(.fileReadCorruptFile) }
        let thumb: CGImage?
        if max(fullImage.width, fullImage.height) <= 640 {
            thumb = fullImage
        } else {
            let thumbScale = 640 / max(targetSize.width, targetSize.height)
            let thumbSize = CGSize(width: max(1, (targetSize.width * thumbScale).rounded()), height: max(1, (targetSize.height * thumbScale).rounded()))
            thumb = UIGraphicsImageRenderer(size: thumbSize, format: format).image { _ in
                rendered.draw(in: CGRect(origin: .zero, size: thumbSize))
            }.cgImage
        }
        return try encodePreparedImage(fullImage, thumbnail: thumb, name: name)
    }
    #endif
    private static func encodePreparedImage(_ image: CGImage, thumbnail: CGImage?, name: String) throws -> Self {
        let output = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(output, UTType.jpeg.identifier as CFString, 1, nil) else { throw CocoaError(.fileWriteUnknown) }
        CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: 0.9] as CFDictionary)
        guard CGImageDestinationFinalize(destination), output.length <= 8 * 1024 * 1024 else { throw CocoaError(.fileWriteUnknown) }
        return Self(data: output as Data, name: name + ".jpg", mime: "image/jpeg", thumbnailCGImage: thumbnail)
    }
    /// What the bytes are, whatever the sender calls them.
    static func photoType(_ data: Data) -> String? {
        guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary), let type = (CGImageSourceGetType(source) as String?).flatMap({ UTType($0) }),
              [UTType.jpeg, .png, .webP, .gif].contains(type) else { return nil }
        return type.preferredMIMEType
    }
    /// A small picture for the screen, already decoded off the main thread.
    var thumbnail: Image? {
        thumbnailCGImage.map { Image(decorative: $0, scale: 1) }
    }
}
