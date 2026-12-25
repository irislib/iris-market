import Foundation

/// The picture of somebody without one. The web app draws the same, so a person looks the same everywhere.
struct NativeDefaultPicture: Equatable {
    struct Cell: Hashable { let x: Int, y: Int }
    let hue: Int
    let cells: Set<Cell>
    init(seed: String) {
        var hash: Int64 = 5
        for code in seed.utf16 { hash = Int64(Int32(truncatingIfNeeded: hash) ^ Int32(code)) * -5 }
        let value = UInt32(truncatingIfNeeded: hash) >> 2
        hue = Int(value % 9) * 40
        cells = seed.isEmpty ? [] : Set((0..<25).filter { value >> UInt32($0 % 15) & 1 == 1 }.map { Cell(x: $0 > 14 ? 7 - $0 / 5 : $0 / 5, y: $0 % 5) })
    }
}
