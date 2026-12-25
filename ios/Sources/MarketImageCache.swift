import SwiftUI
import ImageIO
#if os(iOS)
import UIKit
#endif

/// Memory-bounded, off-main-thread downsampling image cache with in-flight request deduplication
/// and a dedicated HTTP cache so scrolling cards, avatars, and galleries never re-decode full-res images.
final class MarketImageCache: @unchecked Sendable {
    static let shared = MarketImageCache()

    private let memoryCache: NSCache<NSString, CGImage>
    private let session: URLSession
    private let loader: Loader
    #if os(iOS)
    private var memoryWarningObserver: NSObjectProtocol?
    #endif

    private actor Loader {
        private var inFlightData: [URL: Task<Data?, Never>] = [:]
        private var inFlightDecode: [String: Task<CGImage?, Never>] = [:]

        func load(url: URL, cacheKey: String, maxPixelSize: Int, session: URLSession, memoryCache: NSCache<NSString, CGImage>) async -> CGImage? {
            if let existing = memoryCache.object(forKey: cacheKey as NSString) {
                return existing
            }
            if let task = inFlightDecode[cacheKey] {
                return await task.value
            }
            let decodeTask = Task<CGImage?, Never> {
                let data = await fetchData(url: url, session: session)
                guard let data, !data.isEmpty else { return nil }
                let image = await Task.detached(priority: .utility) {
                    MarketImageCache.downsample(data: data, maxPixelSize: maxPixelSize)
                }.value
                if let image {
                    memoryCache.setObject(image, forKey: cacheKey as NSString, cost: image.bytesPerRow * image.height)
                }
                return image
            }
            inFlightDecode[cacheKey] = decodeTask
            let result = await decodeTask.value
            inFlightDecode.removeValue(forKey: cacheKey)
            return result
        }

        private func fetchData(url: URL, session: URLSession) async -> Data? {
            if let existing = inFlightData[url] {
                return await existing.value
            }
            let dataTask = Task<Data?, Never> {
                do {
                    let (data, response) = try await session.data(from: url)
                    if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
                        return nil
                    }
                    return data
                } catch {
                    return nil
                }
            }
            inFlightData[url] = dataTask
            let result = await dataTask.value
            inFlightData.removeValue(forKey: url)
            return result
        }
    }

    private init() {
        let cache = NSCache<NSString, CGImage>()
        #if os(iOS)
        cache.totalCostLimit = 40 * 1024 * 1024
        #else
        cache.totalCostLimit = 80 * 1024 * 1024
        #endif
        cache.countLimit = 400
        memoryCache = cache

        let config = URLSessionConfiguration.default
        config.urlCache = URLCache(memoryCapacity: 16 * 1024 * 1024, diskCapacity: 150 * 1024 * 1024, directory: nil)
        config.requestCachePolicy = .useProtocolCachePolicy
        config.httpMaximumConnectionsPerHost = 6
        config.timeoutIntervalForRequest = 20
        session = URLSession(configuration: config)
        loader = Loader()

        #if os(iOS)
        memoryWarningObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.didReceiveMemoryWarningNotification,
            object: nil,
            queue: nil
        ) { [weak cache] _ in
            cache?.removeAllObjects()
        }
        #endif
    }

    static func quantizedPixels(points: CGFloat, scale: CGFloat) -> Int {
        let raw = Int(ceil(max(points, 1) * max(scale, 1)))
        let bucket = ((raw + 63) / 64) * 64
        return min(max(bucket, 64), 2048)
    }

    private static func key(for url: URL, maxPixelSize: Int) -> String {
        "\(url.absoluteString)|\(maxPixelSize)"
    }

    func cachedImage(for url: URL, maxPixelSize: Int) -> CGImage? {
        memoryCache.object(forKey: Self.key(for: url, maxPixelSize: maxPixelSize) as NSString)
    }

    func image(for url: URL, maxPixelSize: Int) async -> CGImage? {
        let cacheKey = Self.key(for: url, maxPixelSize: maxPixelSize)
        if let hit = memoryCache.object(forKey: cacheKey as NSString) {
            return hit
        }
        return await loader.load(url: url, cacheKey: cacheKey, maxPixelSize: maxPixelSize, session: session, memoryCache: memoryCache)
    }

    func clearMemory() {
        memoryCache.removeAllObjects()
    }

    nonisolated static func downsample(data: Data, maxPixelSize: Int) -> CGImage? {
        let sourceOptions = [kCGImageSourceShouldCache: false] as CFDictionary
        guard let source = CGImageSourceCreateWithData(data as CFData, sourceOptions) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixelSize
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
    }
}

/// Drop-in replacement for AsyncImage backed by `MarketImageCache` with target-size downsampling.
struct CachedAsyncImage<Content: View, Placeholder: View>: View {
    let url: URL?
    let targetSize: CGSize
    @ViewBuilder let content: (Image) -> Content
    @ViewBuilder let placeholder: () -> Placeholder

    @Environment(\.displayScale) private var displayScale
    @State private var loadedURL: URL?
    @State private var loadedPixels = 0
    @State private var loadedImage: CGImage?

    private struct RequestID: Equatable {
        let url: URL?
        let pixels: Int
    }

    var body: some View {
        let pixels = MarketImageCache.quantizedPixels(points: max(targetSize.width, targetSize.height), scale: displayScale)
        let current: CGImage? = {
            guard let url else { return nil }
            if loadedURL == url, loadedPixels == pixels, let loadedImage { return loadedImage }
            return MarketImageCache.shared.cachedImage(for: url, maxPixelSize: pixels)
        }()
        Group {
            if let current {
                content(Image(decorative: current, scale: 1))
            } else {
                placeholder()
            }
        }
        .task(id: RequestID(url: url, pixels: pixels)) {
            guard let url else {
                loadedURL = nil; loadedPixels = 0; loadedImage = nil
                return
            }
            if let cached = MarketImageCache.shared.cachedImage(for: url, maxPixelSize: pixels) {
                loadedURL = url; loadedPixels = pixels; loadedImage = cached
                return
            }
            let fetched = await MarketImageCache.shared.image(for: url, maxPixelSize: pixels)
            guard !Task.isCancelled else { return }
            loadedURL = url
            loadedPixels = pixels
            loadedImage = fetched
        }
    }
}
