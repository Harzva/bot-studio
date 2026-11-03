# NAS desktop entry

This optional Mac desktop plugin exposes the host's existing personal NAS
connections, BOT desktops and remote desktop Workspace region. The host owns
identity checks, target resolution and navigation. `nas.entry.v1` is required.
Both desktop and Workspace actions require an available BOT desktop.

Version 0.1.0 contributes a read-only overview panel and explicit UI actions.
It contributes no autonomous model tools, SSH, shell, credentials, transport,
database or backend lifecycle operations. Closing or disabling the plugin does
not disconnect a shared NAS node or stop an existing desktop. Only pending
plugin navigation is cancelled through its invocation signal.
