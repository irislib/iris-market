import SwiftUI

/// One photo to look at closely: what is at hand already, and the large one.
struct PhotoItem: Identifiable {
    let id: String
    let preview: CGImage?
    let load: () async -> CGImage?
    static let maxPixelSize = 2560
}

/// Photos that fill the screen. Swipe for the next one, pinch or tap twice for details.
struct PhotoPages: View {
    @Environment(\.dismiss) private var dismiss
    let title: String
    let photos: [PhotoItem]
    /// The page behind shows the photo that was looked at last.
    @Binding var page: Int
    var body: some View {
        Group {
            #if os(iOS)
            TabView(selection: $page) { ForEach(Array(photos.enumerated()), id: \.element.id) { index, item in PhotoPage(item: item, label: label(index)).ignoresSafeArea().tag(index) } }
                .tabViewStyle(.page(indexDisplayMode: .never)).ignoresSafeArea()
            #else
            if photos.indices.contains(page) { PhotoPage(item: photos[page], label: label(page)).id(photos[page].id) }
            #endif
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color.black.ignoresSafeArea())
        .overlay(alignment: .topTrailing) { round("xmark", "Close photo") { dismiss() }.keyboardShortcut(.cancelAction).padding(14) }
        #if os(macOS)
        .overlay {
            if photos.count > 1 {
                HStack {
                    round("chevron.left", "Previous photo") { page -= 1 }.keyboardShortcut(.leftArrow, modifiers: []).disabled(page == 0).opacity(page == 0 ? 0 : 1)
                    Spacer()
                    round("chevron.right", "Next photo") { page += 1 }.keyboardShortcut(.rightArrow, modifiers: []).disabled(page == photos.count - 1).opacity(page == photos.count - 1 ? 0 : 1)
                }.padding(14)
            }
        }
        .frame(width: MarketPlatform.photoWindow.width, height: MarketPlatform.photoWindow.height)
        #endif
        .overlay(alignment: .bottom) {
            if photos.count > 1 {
                Text("\(page + 1) / \(photos.count)").marketFont(size: 13, weight: .semibold).monospacedDigit().foregroundStyle(.white).padding(.horizontal, 12).padding(.vertical, 6)
                    .background(.black.opacity(0.55), in: Capsule()).padding(14).accessibilityLabel("Photo \(page + 1) of \(photos.count)")
            }
        }
        .accessibilityIdentifier("photoPages")
    }
    private func label(_ index: Int) -> String { photos.count > 1 ? "\(title), photo \(index + 1) of \(photos.count)" : title }
    private func round(_ symbol: String, _ label: String, _ action: @escaping () -> Void) -> some View {
        Button(action: action) { Image(systemName: symbol).marketFont(size: 15, weight: .bold).foregroundStyle(.white).frame(width: 44, height: 44).background(.black.opacity(0.55), in: Circle()).contentShape(Circle()) }
            .buttonStyle(.plain).accessibilityLabel(label)
    }
}

private struct PhotoPage: View {
    let item: PhotoItem
    let label: String
    @State private var full: CGImage?
    @State private var tried = false
    var body: some View {
        ZStack {
            if let image = full ?? item.preview { ZoomablePhoto(image: image).accessibilityElement().accessibilityLabel(label).accessibilityAddTraits(.isImage) }
            else if tried { Text("Photo not available").foregroundStyle(.white) }
            else { ProgressView().tint(.white) }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .task(id: item.id) { let image = await item.load(); guard !Task.isCancelled else { return }; full = image; tried = true }
    }
}

extension View {
    /// Opens over everything on a phone, and as a large window on a Mac.
    @ViewBuilder func photoPages(isPresented: Binding<Bool>, title: String, page: Binding<Int>, photos: @escaping () -> [PhotoItem]) -> some View {
        #if os(iOS)
        fullScreenCover(isPresented: isPresented) { PhotoPages(title: title, photos: photos(), page: page) }
        #else
        sheet(isPresented: isPresented) { PhotoPages(title: title, photos: photos(), page: page) }
        #endif
    }
}

/// How large a photo is drawn when all of it is visible.
func fittedPhoto(_ photo: CGSize, in space: CGSize) -> CGSize {
    guard photo.width > 0, photo.height > 0, space.width > 0, space.height > 0 else { return space }
    let scale = min(space.width / photo.width, space.height / photo.height)
    return CGSize(width: photo.width * scale, height: photo.height * scale)
}

private let closeUp: CGFloat = 2.5, closest: CGFloat = 6

#if os(iOS)
private struct ZoomablePhoto: UIViewRepresentable {
    let image: CGImage
    func makeUIView(context: Context) -> PhotoScroll { PhotoScroll() }
    func updateUIView(_ view: PhotoScroll, context: Context) { view.show(image) }
}

private final class PhotoScroll: UIScrollView, UIScrollViewDelegate {
    private let photo = UIImageView()
    private var laidOut = CGSize.zero
    init() {
        super.init(frame: .zero)
        delegate = self
        minimumZoomScale = 1; maximumZoomScale = closest
        showsHorizontalScrollIndicator = false; showsVerticalScrollIndicator = false
        contentInsetAdjustmentBehavior = .never; backgroundColor = .clear
        photo.contentMode = .scaleAspectFit
        addSubview(photo)
        let twice = UITapGestureRecognizer(target: self, action: #selector(tappedTwice))
        twice.numberOfTapsRequired = 2
        addGestureRecognizer(twice)
    }
    required init?(coder: NSCoder) { nil }
    /// The large photo takes the place of the small one without losing the zoom.
    func show(_ image: CGImage) {
        guard photo.image?.cgImage !== image else { return }
        photo.image = UIImage(cgImage: image)
        setNeedsLayout()
    }
    override func layoutSubviews() {
        super.layoutSubviews()
        if bounds.size != laidOut, let image = photo.image {
            laidOut = bounds.size
            zoomScale = 1
            photo.frame = CGRect(origin: .zero, size: fittedPhoto(image.size, in: bounds.size))
            contentSize = photo.frame.size
        }
        let x = max(0, (bounds.width - contentSize.width) / 2), y = max(0, (bounds.height - contentSize.height) / 2)
        contentInset = UIEdgeInsets(top: y, left: x, bottom: y, right: x)
    }
    func viewForZooming(in scrollView: UIScrollView) -> UIView? { photo }
    @objc private func tappedTwice(_ tap: UITapGestureRecognizer) {
        if zoomScale > 1 { setZoomScale(1, animated: !UIAccessibility.isReduceMotionEnabled); return }
        let at = tap.location(in: photo), size = CGSize(width: bounds.width / closeUp, height: bounds.height / closeUp)
        zoom(to: CGRect(x: at.x - size.width / 2, y: at.y - size.height / 2, width: size.width, height: size.height), animated: !UIAccessibility.isReduceMotionEnabled)
    }
}
#else
private struct ZoomablePhoto: NSViewRepresentable {
    let image: CGImage
    func makeNSView(context: Context) -> PhotoScroll { PhotoScroll() }
    func updateNSView(_ view: PhotoScroll, context: Context) { view.show(image) }
}

private final class PhotoScroll: NSScrollView {
    private let photo = DraggedPhoto()
    private var shown: CGImage?
    init() {
        super.init(frame: .zero)
        allowsMagnification = true; minMagnification = 1; maxMagnification = closest
        hasHorizontalScroller = false; hasVerticalScroller = false; drawsBackground = false; automaticallyAdjustsContentInsets = false
        photo.imageScaling = .scaleProportionallyUpOrDown
        documentView = photo
    }
    required init?(coder: NSCoder) { nil }
    func show(_ image: CGImage) {
        guard shown !== image else { return }
        shown = image
        photo.image = NSImage(cgImage: image, size: NSSize(width: image.width, height: image.height))
    }
    override func layout() {
        super.layout()
        if photo.frame.size != frame.size { magnification = 1; photo.frame = CGRect(origin: .zero, size: frame.size) }
    }
}

/// A trackpad pinches and scrolls by itself. With a mouse, a double click zooms and dragging moves.
private final class DraggedPhoto: NSImageView {
    private var held = CGPoint.zero
    override func mouseDown(with event: NSEvent) {
        held = event.locationInWindow
        guard event.clickCount == 2, let scroll = enclosingScrollView else { return }
        let at = convert(held, from: nil), target = scroll.magnification > 1 ? 1 : closeUp
        if NSWorkspace.shared.accessibilityDisplayShouldReduceMotion { scroll.setMagnification(target, centeredAt: at) }
        else { scroll.animator().setMagnification(target, centeredAt: at) }
    }
    override func mouseDragged(with event: NSEvent) {
        guard let scroll = enclosingScrollView, scroll.magnification > 1 else { return }
        let clip = scroll.contentView, now = event.locationInWindow, scale = scroll.magnification
        let next = CGRect(x: clip.bounds.minX - (now.x - held.x) / scale, y: clip.bounds.minY - (now.y - held.y) / scale, width: clip.bounds.width, height: clip.bounds.height)
        held = now
        clip.scroll(to: clip.constrainBoundsRect(next).origin)
        scroll.reflectScrolledClipView(clip)
    }
}
#endif
