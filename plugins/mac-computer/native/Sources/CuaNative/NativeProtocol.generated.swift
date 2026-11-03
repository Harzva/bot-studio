// Generated upstream; OpenBot host-only expectedWindowId patch is recorded in patches/.
enum NativeProtocol {
    static let modelMethods: [String] = ["activate", "click", "drag", "findApps", "getApp", "getCapabilities", "getState", "hover", "listApps", "listWindows", "paste", "performSecondaryAction", "pressKey", "screenshot", "scroll", "selectText", "setValue", "show", "typeText"]
    static let fields: [String: Set<String>] = [
        "activate": ["appHandle", "windowId"],
        "click": ["appHandle", "clickCount", "elementIndex", "modifiers", "mouseButton", "snapshotId", "windowId", "x", "y"],
        "drag": ["appHandle", "durationMs", "fromX", "fromY", "modifiers", "mouseButton", "snapshotId", "steps", "toX", "toY", "windowId"],
        "findApps": ["maxAppMatches", "query"],
        "getApp": ["selector"],
        "getCapabilities": [],
        "getContinuousClock": [],
        "getState": ["appHandle", "details", "includeMenus", "includeStructuredEvidence", "maxDepth", "maxElements", "windowId"],
        "hover": ["appHandle", "elementIndex", "snapshotId", "windowId", "x", "y"],
        "launchApp": ["appHandle"],
        "listApps": [],
        "listWindows": ["appHandle"],
        "paste": ["appHandle", "format", "maxClipboardBytes", "maxDepth", "maxElements", "pasteReadTimeoutMs", "text"],
        "passiveScreenshot": ["appHandle", "includeOCR", "observationNonce", "windowId"],
        "passiveReadiness": ["appHandle", "observationNonce", "windowId"],
        "performSecondaryAction": ["action", "appHandle", "elementIndex", "snapshotId"],
        "pressKey": ["appHandle", "expectedWindowId", "key", "modifiers", "semanticText"],
        "screenshot": ["appHandle", "includeOCR", "observationNonce", "snapshotId", "windowId"],
        "scroll": ["appHandle", "deltaLinesX", "deltaLinesY", "snapshotId", "windowId", "x", "y"],
        "selectText": ["appHandle", "elementIndex", "prefix", "selectionType", "snapshotId", "suffix", "text"],
        "setSemanticText": ["appHandle", "composerNodeId", "dispatchBudgetMs", "expectedWindowId", "identityAnchors", "snapshotId", "text"],
        "setValue": ["appHandle", "elementIndex", "snapshotId", "value"],
        "show": ["appHandle", "windowId"],
        "typeText": ["appHandle", "expectedWindowId", "semanticText", "text"],
    ]
    static let stringEnums: [String: [String: Set<String>]] = [
        "click": ["modifiers": ["command", "control", "fn", "option", "shift"], "mouseButton": ["left", "middle", "right"]],
        "drag": ["modifiers": ["command", "control", "fn", "option", "shift"], "mouseButton": ["left", "middle", "right"]],
        "paste": ["format": ["html", "text"]],
        "pressKey": ["modifiers": ["command", "control", "fn", "option", "shift"]],
        "selectText": ["selectionType": ["cursor_after", "cursor_before", "text"]],
    ]
}
