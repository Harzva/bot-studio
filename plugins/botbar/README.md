# BotBar

BotBar is an optional multi-BOT desktop status bar for Bot Studio Host API **1.1.0 or
later in the 1.x series**. Legacy OpenBot 1.0.0 does not contain the required native
window broker and correctly refuses this package.

Install from an admitted signed publisher catalog in Settings → App Connections
→ Desktop Plugins, then enable BotBar. In its actions, select a local BOT and
choose **Show BotBar**. Installation or enablement alone does not open a window.
The selected BOT authorizes the action; the bar displays the host's approved
summary of all local-profile BOT identities and their activity. No transcript,
file content, task arguments, credentials or workspace paths cross to this plugin.

Click a BOT to open its existing conversation. Drag the bar's title to move along
any screen edge; release to save, Escape to cancel. The More button contains the
display name, animation setting, keyboard-accessible docking and Hide. These
preferences persist in the host profile. Hiding the bar never stops BOT tasks.

Disable, uninstall, update, cancellation or worker failure closes the native
window and releases its renderer. After a plugin restart, use Show BotBar again;
saved name and placement are restored, but no previous command is replayed.

The host renders the interface and owns native windows. This package contains
only independently versioned actions and configuration, not arbitrary renderer
code or Electron bindings. Its runtime is trusted publisher JavaScript in a
separate Node process; it is not an OS security sandbox.

The host reuses existing Bot Studio avatars and status aggregation. Its four-edge
drag design was informed by jazzenchen/agent-hud-open at
fc6f0e976e041dc64a7d75c53fd01419231f0391. This package does not redistribute that
project's code, artwork, or provider marks.
