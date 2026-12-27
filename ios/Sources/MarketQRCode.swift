import SwiftUI
import CoreImage.CIFilterBuiltins
import ImageIO

private enum MarketQRRaster {
    private static let context = CIContext(options: [.cacheIntermediates: false])
    private static let cache: NSCache<NSString, CGImage> = {
        let cache = NSCache<NSString, CGImage>()
        cache.countLimit = 16
        cache.totalCostLimit = 4 * 1024 * 1024
        return cache
    }()

    static func cacheKey(_ text: String, long: Bool) -> String {
        (long ? "L|" : "M|") + text
    }

    static func cached(_ text: String, long: Bool = false) -> CGImage? {
        cache.object(forKey: cacheKey(text, long: long) as NSString)
    }

    static func generate(_ text: String, long: Bool = false) -> CGImage? {
        let key = cacheKey(text, long: long) as NSString
        if let hit = cache.object(forKey: key) { return hit }
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(text.utf8)
        filter.correctionLevel = long ? "L" : "M"
        guard let qr = filter.outputImage else { return nil }
        // Four light modules on each edge give cameras a quiet zone even on a dark screen.
        let bounds = qr.extent.insetBy(dx: -4, dy: -4)
        let white = CIImage(color: .white).cropped(to: bounds)
        let image = qr.composited(over: white).transformed(by: CGAffineTransform(scaleX: 8, y: 8))
        guard let cgImage = context.createCGImage(image, from: image.extent) else { return nil }
        cache.setObject(cgImage, forKey: key, cost: cgImage.bytesPerRow * cgImage.height)
        return cgImage
    }
}

struct MarketQRCode: View {
    let text: String
    let label: String
    var size: CGFloat = 240
    /// A long code leaves out spare marks, so its squares stay large enough to read from a screen.
    var long = false
    /// Longer payment codes make a picture too fine to read from a screen. The web uses the same limit.
    static let scannable = 1500
    @State private var renderedKey = ""
    @State private var renderedImage: CGImage?

    nonisolated static func raster(_ text: String, long: Bool = false) -> CGImage? {
        MarketQRRaster.generate(text, long: long)
    }

    var body: some View {
        let key = MarketQRRaster.cacheKey(text, long: long)
        let current = (renderedKey == key ? renderedImage : nil) ?? MarketQRRaster.cached(text, long: long)
        Group {
            if let current {
                Image(decorative: current, scale: 1).interpolation(.none).resizable().scaledToFit()
                    .frame(maxWidth: size, maxHeight: size).padding(8).background(.white, in: RoundedRectangle(cornerRadius: 12))
                    .accessibilityElement().accessibilityLabel(label)
            } else if renderedKey != key {
                Color.white.aspectRatio(1, contentMode: .fit)
                    .frame(maxWidth: size, maxHeight: size).padding(8).background(.white, in: RoundedRectangle(cornerRadius: 12))
                    .accessibilityElement().accessibilityLabel(label)
            }
        }
        .task(id: key) {
            if let cached = MarketQRRaster.cached(text, long: long) {
                renderedImage = cached
                renderedKey = key
                return
            }
            let rawText = text, isLong = long
            let generated = await Task.detached(priority: .userInitiated) {
                MarketQRRaster.generate(rawText, long: isLong)
            }.value
            guard !Task.isCancelled else { return }
            renderedImage = generated
            renderedKey = key
        }
    }
}

enum MarketQRImage {
    enum ReadError: Error { case unreadable, noSingleCode }

    static func read(_ url: URL) throws -> String {
        let access = url.startAccessingSecurityScopedResource()
        defer { if access { url.stopAccessingSecurityScopedResource() } }
        guard let source = CGImageSourceCreateWithURL(url as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary) else { throw ReadError.unreadable }
        return try read(source)
    }
    static func read(_ data: Data) throws -> String {
        guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary) else { throw ReadError.unreadable }
        return try read(source)
    }
    private static func read(_ source: CGImageSource) throws -> String {
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: 2048
              ] as CFDictionary) else { throw ReadError.unreadable }
        let context = CIContext(options: [.useSoftwareRenderer: true, .cacheIntermediates: false])
        guard let detector = CIDetector(ofType: CIDetectorTypeQRCode, context: context, options: [CIDetectorAccuracy: CIDetectorAccuracyHigh]) else { throw ReadError.unreadable }
        let codes = detector.features(in: CIImage(cgImage: image))
        guard codes.count == 1, let value = (codes[0] as? CIQRCodeFeature)?.messageString else { throw ReadError.noSingleCode }
        return value
    }
}
