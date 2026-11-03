// AXWorker-owned, bounded immutable references. Read-only observations never replace an earlier grant.
import Foundation
import Dispatch

final class SemanticTextSnapshotCache {
    private var values: [String: NativeSnapshot] = [:]
    private var order: [String] = []
    private let now: () -> UInt64
    var count: Int { values.count }
    init(now: @escaping () -> UInt64 = { DispatchTime.now().uptimeNanoseconds }) { self.now = now }
    func record(_ snapshot: NativeSnapshot, truncated: Bool, structured: Bool = false) {
        // AppUse structured captures never mint or retain ComputerUse text grants.
        if structured { clear(); return }
        let eligible = snapshot.semanticText.filter { SemanticTextGuard.eligible($0.value) }
        guard !truncated, eligible.count == 1, snapshot.scope.windowID != nil, snapshot.windowBounds != nil, snapshot.executablePath != nil,
              eligible.keys.allSatisfy({ snapshot.elements[$0] != nil }) else { return }
        let refs = snapshot.elements.filter { eligible[$0.key] != nil }
        values[snapshot.id] = NativeSnapshot(id: snapshot.id, scope: snapshot.scope, elements: refs,
            semanticText: eligible, windowBounds: snapshot.windowBounds, capturedAtNanoseconds: snapshot.capturedAtNanoseconds,
            owner: snapshot.owner, executablePath: snapshot.executablePath)
        order.removeAll { $0 == snapshot.id }
        order.append(snapshot.id)
        while order.count > 32 { values.removeValue(forKey: order.removeFirst()) }
    }
    func consume(_ id: String, appHandle: String, windowID: UInt32, owner: ProcessIdentity) throws -> NativeSnapshot {
        guard let snapshot = values.removeValue(forKey: id) else { throw SemanticTextGuard.stale() }
        order.removeAll { $0 == id }
        let time = now()
        guard snapshot.owner == owner, snapshot.scope.appHandle == appHandle, snapshot.scope.windowID == windowID,
              time >= snapshot.capturedAtNanoseconds, time - snapshot.capturedAtNanoseconds <= 60_000_000_000 else { throw SemanticTextGuard.stale() }
        return snapshot
    }
    func forget(appHandle: String) {
        values = values.filter { $0.value.scope.appHandle != appHandle }
        order.removeAll { values[$0] == nil }
    }
    func forgetClosedWindows(appHandle: String, retaining windows: Set<UInt32>) {
        values = values.filter { $0.value.scope.appHandle != appHandle || ($0.value.scope.windowID.map(windows.contains) ?? false) }
        order.removeAll { values[$0] == nil }
    }
    func clear() { values.removeAll(); order.removeAll() }
}
