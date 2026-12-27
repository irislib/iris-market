import Foundation

/// Whoever pastes a whole key or link wants what it opens, not another button. What is typed or cut off stays in its field.
enum PastedText {
    static func isKey(_ text: String) -> Bool {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return text.lowercased().hasPrefix("nsec1") && (try? publicKeyForSecret(secret: text)) != nil
    }
    /// Twelve words that fit together, pasted at once. Somebody who types them presses Return.
    static func isWords(_ before: String, _ after: String) -> Bool { after.count - before.count > 20 && looksLikeRecoveryWords(text: after) && (try? readRecoveryWords(text: after)) != nil }
    static func isSignerLink(_ before: String, _ after: String) -> Bool { whole(before, after, "bunker://[0-9a-f]{64}\\?\\S*\\brelay=\\S+") }
    static func isInvitation(_ before: String, _ after: String) -> Bool { whole(before, after, "[a-z][a-z0-9+.-]*://\\S+") }
    private static func whole(_ before: String, _ after: String, _ form: String) -> Bool {
        after.count - before.count > 8 && after.trimmingCharacters(in: .whitespacesAndNewlines).range(of: "^\(form)$", options: [.regularExpression, .caseInsensitive]) != nil
    }
}
