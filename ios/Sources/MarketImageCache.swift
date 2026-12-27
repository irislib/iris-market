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

    private final class ReleaseFlag: @unchecked Sendable {
        private let lock = NSLock()
        private var released = false
        func claim() -> Bool {
            lock.lock(); defer { lock.unlock() }
            if released { return false }
            released = true
            return true
        }
    }

    private actor DecodeLimiter {
        private let limit: Int
        private var running = 0
        private var waiters: [(id: UUID, continuation: CheckedContinuation<Bool, Never>)] = []

        init(limit: Int) { self.limit = max(1, limit) }

        func acquire() async -> Bool {
            if Task.isCancelled { return false }
            if running < limit {
                running += 1
                return true
            }
            let id = UUID()
            return await withTaskCancellationHandler {
                await withCheckedContinuation { continuation in
                    if Task.isCancelled {
                        continuation.resume(returning: false)
                    } else if running < limit {
                        running += 1
                        continuation.resume(returning: true)
                    } else {
                        waiters.append((id: id, continuation: continuation))
                    }
                }
            } onCancel: {
                Task { await self.cancelWaiter(id: id) }
            }
        }

        private func cancelWaiter(id: UUID) {
            if let index = waiters.firstIndex(where: { $0.id == id }) {
                let waiter = waiters.remove(at: index)
                waiter.continuation.resume(returning: false)
            }
        }

        func release() {
            if !waiters.isEmpty {
                let next = waiters.removeFirst()
                next.continuation.resume(returning: true)
            } else {
                running = max(0, running - 1)
            }
        }
    }

    private actor Loader {
        private struct Entry<Value> {
            let id: UUID
            let task: Task<Value?, Never>
            var waiters: Int
        }

        private var inFlightData: [URL: Entry<Data>] = [:]
        private var inFlightDecode: [String: Entry<CGImage>] = [:]
        #if os(iOS)
        private let decodeLimiter = DecodeLimiter(limit: 4)
        #else
        private let decodeLimiter = DecodeLimiter(limit: 6)
        #endif

        func load(url: URL, cacheKey: String, maxPixelSize: Int, session: URLSession, memoryCache: NSCache<NSString, CGImage>) async -> CGImage? {
            if let existing = memoryCache.object(forKey: cacheKey as NSString) {
                return existing
            }
            guard !Task.isCancelled else { return nil }
            let (id, task) = acquireDecode(url: url, cacheKey: cacheKey, maxPixelSize: maxPixelSize, session: session, memoryCache: memoryCache)
            let flag = ReleaseFlag()
            return await withTaskCancellationHandler {
                let result = await task.value
                if flag.claim() {
                    releaseDecode(cacheKey: cacheKey, id: id)
                }
                return Task.isCancelled ? nil : result
            } onCancel: {
                if flag.claim() {
                    Task { await self.releaseDecode(cacheKey: cacheKey, id: id) }
                }
            }
        }

        private func acquireDecode(url: URL, cacheKey: String, maxPixelSize: Int, session: URLSession, memoryCache: NSCache<NSString, CGImage>) -> (UUID, Task<CGImage?, Never>) {
            if var entry = inFlightDecode[cacheKey] {
                entry.waiters += 1
                inFlightDecode[cacheKey] = entry
                return (entry.id, entry.task)
            }
            let id = UUID()
            let limiter = decodeLimiter
            let decodeTask = Task<CGImage?, Never> {
                defer { Task { await self.finishDecode(cacheKey: cacheKey, id: id) } }
                guard !Task.isCancelled else { return nil }
                let data = await fetchData(url: url, session: session)
                guard !Task.isCancelled, let data, !data.isEmpty else { return nil }
                guard await limiter.acquire() else { return nil }
                let image: CGImage?
                if !Task.isCancelled {
                    image = await Task.detached(priority: .utility) {
                        guard !Task.isCancelled else { return nil }
                        return MarketImageCache.downsample(data: data, maxPixelSize: maxPixelSize)
                    }.value
                } else {
                    image = nil
                }
                await limiter.release()
                if let image {
                    memoryCache.setObject(image, forKey: cacheKey as NSString, cost: image.bytesPerRow * image.height)
                }
                return image
            }
            inFlightDecode[cacheKey] = Entry(id: id, task: decodeTask, waiters: 1)
            return (id, decodeTask)
        }

        private func releaseDecode(cacheKey: String, id: UUID) {
            guard var entry = inFlightDecode[cacheKey], entry.id == id else { return }
            entry.waiters -= 1
            if entry.waiters <= 0 {
                inFlightDecode.removeValue(forKey: cacheKey)
                entry.task.cancel()
            } else {
                inFlightDecode[cacheKey] = entry
            }
        }

        private func finishDecode(cacheKey: String, id: UUID) {
            if inFlightDecode[cacheKey]?.id == id {
                inFlightDecode.removeValue(forKey: cacheKey)
            }
        }

        private func fetchData(url: URL, session: URLSession) async -> Data? {
            guard !Task.isCancelled else { return nil }
            let (id, task) = acquireData(url: url, session: session)
            let flag = ReleaseFlag()
            return await withTaskCancellationHandler {
                let result = await task.value
                if flag.claim() {
                    releaseData(url: url, id: id)
                }
                return Task.isCancelled ? nil : result
            } onCancel: {
                if flag.claim() {
                    Task { await self.releaseData(url: url, id: id) }
                }
            }
        }

        private func acquireData(url: URL, session: URLSession) -> (UUID, Task<Data?, Never>) {
            if var entry = inFlightData[url] {
                entry.waiters += 1
                inFlightData[url] = entry
                return (entry.id, entry.task)
            }
            let id = UUID()
            let dataTask = Task<Data?, Never> {
                defer { Task { await self.finishData(url: url, id: id) } }
                do {
                    try Task.checkCancellation()
                    let (data, response) = try await session.data(from: url)
                    try Task.checkCancellation()
                    if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
                        return nil
                    }
                    return data
                } catch {
                    return nil
                }
            }
            inFlightData[url] = Entry(id: id, task: dataTask, waiters: 1)
            return (id, dataTask)
        }

        private func releaseData(url: URL, id: UUID) {
            guard var entry = inFlightData[url], entry.id == id else { return }
            entry.waiters -= 1
            if entry.waiters <= 0 {
                inFlightData.removeValue(forKey: url)
                entry.task.cancel()
            } else {
                inFlightData[url] = entry
            }
        }

        private func finishData(url: URL, id: UUID) {
            if inFlightData[url]?.id == id {
                inFlightData.removeValue(forKey: url)
            }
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
        guard !Task.isCancelled else { return nil }
        let sourceOptions = [kCGImageSourceShouldCache: false] as CFDictionary
        guard let source = CGImageSourceCreateWithData(data as CFData, sourceOptions) else { return nil }
        guard !Task.isCancelled else { return nil }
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
