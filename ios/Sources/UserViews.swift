import SwiftUI

extension MarketPerson {
    var displayName: String {
        let value = name.trimmingCharacters(in: .whitespacesAndNewlines)
        return value.isEmpty || value == "Unnamed user" ? NativeProfileNames.name(seed: author) : value
    }
    static func unnamed(_ author: String) -> MarketPerson {
        MarketPerson(author: author, name: NativeProfileNames.name(seed: author), pictureUrl: nil, connection: MarketConnection(badge: nil, followDistance: nil, followedByFriends: 0, description: ""))
    }
}

struct UserAvatar: View {
    let person: MarketPerson
    var size: CGFloat = 40
    private var identicon: some View {
        Canvas { context, bounds in
            let picture = NativeDefaultPicture(seed: person.author), cell = bounds.width / 8
            // The same colour as on the web: 65 % saturation, 55 % lightness.
            let color = Color(hue: Double(picture.hue) / 360, saturation: 0.6944, brightness: 0.8425)
            // One shape, so no thin lines show between neighbours.
            var shape = Path()
            for at in picture.cells { shape.addRect(CGRect(x: (CGFloat(at.x) + 1.5) * cell, y: (CGFloat(at.y) + 1.5) * cell, width: cell, height: cell)) }
            context.fill(shape, with: .color(color))
        }
    }
    var body: some View {
        Group {
            if let raw = person.pictureUrl, let url = URL(string: raw) {
                CachedAsyncImage(url: url, targetSize: CGSize(width: size, height: size)) { image in
                    image.resizable().scaledToFill()
                } placeholder: {
                    identicon
                }
            } else { identicon }
        }.frame(width: size, height: size).background(MarketTheme.mint).clipShape(Circle()).accessibilityHidden(true)
    }
}

struct UserName: View {
    let person: MarketPerson
    var body: some View {
        HStack(spacing: 5) { Text(person.displayName).lineLimit(1); ConnectionBadge(connection: person.connection) }
    }
}

struct UserRow: View {
    let person: MarketPerson
    var subtitle: String? = nil
    var size: CGFloat = 40
    var body: some View {
        HStack(spacing: 12) {
            UserAvatar(person: person, size: size)
            VStack(alignment: .leading, spacing: 4) {
                UserName(person: person).font(.subheadline.weight(.medium))
                if let subtitle, !subtitle.isEmpty { Text(subtitle).font(.caption).foregroundStyle(MarketTheme.muted).lineLimit(2) }
            }
            Spacer(minLength: 0)
        }.foregroundStyle(MarketTheme.ink)
    }
}
