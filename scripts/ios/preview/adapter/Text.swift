// Preview only (#2553). The shadowed Foundation has no NFKC mapping, so work completion does not
// fold compatibility characters here.
import Foundation

extension String {
    var precomposedStringWithCompatibilityMapping: String { self }
}
