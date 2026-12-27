import SwiftUI

struct MarketReview: Decodable, Identifiable {
    let id: String, author: String, body: String
    let rating: Double, ratingMax: Int, updatedAt: UInt64
    let person: MarketPerson
    /// “★ 4.8 · 12 reviews” about somebody.
    static func summary(_ reviews: [MarketReview]) -> String {
        let stars = reviews.filter { $0.ratingMax == 5 }
        guard !stars.isEmpty else { return "No reviews yet" }
        return String(format: "★ %.1f · ", stars.map(\.rating).reduce(0, +) / Double(stars.count)) + (stars.count == 1 ? "1 review" : "\(stars.count) reviews")
    }
}
/// What others say about somebody, in one line. For a choice between people.
struct PersonRating: View {
    @EnvironmentObject private var store: MarketStore
    let target: String
    @State private var line: String?
    var body: some View {
        Text(line ?? "Looking for reviews…").font(.caption).foregroundStyle(MarketTheme.muted)
            .task(id: target) {
                for refresh in [false, true] {
                    let found = try? await store.loadReviews(target: target, product: false, refresh: refresh)
                    guard !Task.isCancelled else { return }
                    if let found, refresh || !found.isEmpty { line = MarketReview.summary(found) }
                }
                if line == nil { line = "Reviews unavailable" }
            }
    }
}
struct ReviewsView: View {
    @EnvironmentObject private var store: MarketStore
    let target: String
    var product = false
    @State private var reviews: [MarketReview] = []
    @State private var expanded = false
    @State private var writing = false
    /// 0 until the writer has chosen: nobody gives five stars by accident.
    @State private var rating = 0
    @State private var bodyText = ""
    @State private var publishing = false
    @State private var failure: String?
    private var own: MarketReview? { reviews.first { $0.author == store.snapshot.publicKey && $0.ratingMax == 5 } }
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Button { expanded.toggle() } label: {
                    HStack { Text(!product ? MarketReview.summary(reviews) : reviews.isEmpty ? "No reviews of this item yet" : reviews.count == 1 ? "1 review" : "\(reviews.count) reviews"); if !reviews.isEmpty { Image(systemName: expanded ? "chevron.up" : "chevron.down") } }
                }.buttonStyle(.plain).font(.headline)
                Spacer()
                if !product && target != store.snapshot.publicKey && store.snapshot.canSign && !store.demo {
                    Button(writing ? "Cancel" : own == nil ? "Write a review" : "Change your review") {
                        writing.toggle(); expanded = true; failure = nil
                        if writing { rating = own.map { Int($0.rating) } ?? 0; bodyText = own?.body ?? "" }
                    }.font(.subheadline)
                }
            }
            if writing {
                Text("How was it with \((store.snapshot.people[target] ?? .unnamed(target)).displayName)?").font(.headline)
                HStack { ForEach(1...5, id: \.self) { value in Button { rating = value } label: { Image(systemName: value <= rating ? "star.fill" : "star").font(.title2) }.buttonStyle(.plain).accessibilityLabel(value == 1 ? "1 star" : "\(value) stars").accessibilityAddTraits(value == rating ? .isSelected : []) } }
                if rating == 0 { Text("Tap the stars to rate.").font(.caption).foregroundStyle(MarketTheme.muted) }
                TextField("Your experience (optional)", text: $bodyText, axis: .vertical).lineLimit(3...6).marketField()
                Text("Your review will be public.").font(.caption).foregroundStyle(MarketTheme.muted)
                if let failure { Text(failure).font(.caption).foregroundStyle(.red) }
                Button(publishing ? "Publishing…" : own == nil ? "Publish review" : "Update review") {
                    publishing = true; failure = nil
                    let owner = store.snapshot.publicKey
                    Task { do { let next = try await store.publishReview(target: target, rating: UInt8(rating), body: bodyText, expectedOwner: owner); guard store.snapshot.publicKey == owner else { return }; reviews = next; writing = false; bodyText = ""; rating = 0 } catch is CancellationError { } catch { failure = marketErrorMessage(error) }; publishing = false }
                }.buttonStyle(PrimaryButton()).disabled(publishing || rating == 0 || bodyText.count > 3000 || store.demo || !store.snapshot.canSign)
            }
            if expanded {
                LazyVStack(alignment: .leading, spacing: 12) {
                    ForEach(reviews) { review in
                        VStack(alignment: .leading, spacing: 6) {
                            UserRow(person: review.person)
                            if review.ratingMax == 5 { Text(String(repeating: "★", count: Int(review.rating)) + String(repeating: "☆", count: 5 - Int(review.rating))).accessibilityLabel("\(Int(review.rating)) of 5 stars") }
                            else { Text("\(Int((review.rating * 100).rounded()))% positive").font(.caption).foregroundStyle(MarketTheme.muted) }
                            if !review.body.isEmpty { MarketTranslation(fields: [AttributedString(review.body)]) { Text($0[0]).font(.body).textSelection(.enabled) } }
                        }.padding(.vertical, 6)
                    }
                }
            }
        }
        .task(id: target + store.snapshot.publicKey) {
            reviews = []; writing = false; bodyText = ""; rating = 0; failure = nil; publishing = false
            if let cached = try? await store.loadReviews(target: target, product: product, refresh: false), !Task.isCancelled { reviews = cached }
            guard !Task.isCancelled else { return }
            if let fetched = try? await store.loadReviews(target: target, product: product, refresh: true), !Task.isCancelled { reviews = fetched }
        }
    }
}
