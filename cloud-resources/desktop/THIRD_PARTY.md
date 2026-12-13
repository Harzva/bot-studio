# Linux desktop runtime dependencies

The runtime invokes distribution packages as separate programs. Their code is
not copied into Bot Studio's JavaScript. Preserve the package copyright files under
`/usr/share/doc/*/copyright` when redistributing the container, and provide the
matching source packages as required by each package's license. The built image
records exact installed package versions in
`/usr/share/openbot-desktop-packages.tsv`. Before publishing an image, archive its
SBOM, repository sources and the corresponding Ubuntu source packages; the
package list alone is not a complete source-distribution offer.

| Software | Upstream | License family |
| --- | --- | --- |
| X.Org Xvfb and X11 utilities | <https://www.x.org/> | MIT/X11 and component notices |
| xfwm4, xfdesktop, xfce4-panel, Thunar, Mousepad | <https://www.xfce.org/> | GPLv2 family; inspect each package copyright |
| xdotool | <https://github.com/jordansissel/xdotool> | BSD-3-Clause |
| xclip | <https://github.com/astrand/xclip> | GPL-2.0 |
| scrot | <https://github.com/resurrecting-open-source-projects/scrot> | MIT |
| D-Bus | <https://www.freedesktop.org/wiki/Software/dbus/> | AFL-2.1 or GPL-2.0-or-later |
| Noto fonts | <https://github.com/notofonts/noto-cjk> | SIL Open Font License |
| Playwright container / Chromium | <https://playwright.dev/docs/docker> | Apache-2.0 / Chromium BSD and third-party notices |

The base image is pinned by digest. Ubuntu Noble package versions are recorded
at build time rather than incorrectly claiming the rolling apt repository is
reproducible. Production promotion must pin the resulting image digest after
functional and security verification. noVNC, websockify and x11vnc are not
dependencies of this initial screenshot-based remote-control implementation.
