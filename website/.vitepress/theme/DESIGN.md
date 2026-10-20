# Documentation theme decision

The site adopts the VitePress default documentation theme. Its existing sidebar, page outline, responsive navigation, code groups, copy button, local search and appearance controls remain the source of behavior.

The user's reference is DeepSeek's API documentation: reading comes first, with a left navigation column, an article column and an in-page outline. OpenBot uses the original OB ligature from `renderer/assets`, brand blue `#075BFF`, a white document background, neutral separators and the project's Chinese system-font stack. No landing-page hero, invented dashboard, marketing cards or decorative animation was added.

Only brand color and font variables extend the default CSS. This is an adoption of a maintained documentation layout, not a pixel-for-pixel recreation. The reference screenshots are retained outside the repository as research evidence and are not distributed with the site.

CX Luna was requested three times for a visual refinement/audit; each turn was rejected by model capacity before inspecting or editing. The parent completed content, semantic configuration and behavior checks. Exported screenshots are available for review; no pixel-level visual acceptance is claimed.


## 2026-10-20 public-site composition

The existing product home, tools page, isolated screenshot assets and product-only CSS are adopted from the already-public main commit e1690852703762ae68927c66466b64c5b05bdce7. Their layout and asset pixels are retained; this change updates capability copy and places the refreshed documentation overview at /guide/overview. Product, tools and documentation share the same VitePress source, navigation and project base. No new visual design or fresh pixel acceptance is claimed by this text-and-routing integration.


Bounded CX Luna review accepted the desktop product, documentation, API and dark views. The first mobile communication screenshot captured an in-progress sidebar transition; it was rejected as final evidence. The behavior fixture now waits for finite CSS animations to finish and verifies the sidebar is visually closed. Luna then accepted the final 390px communication page, network page and fully open navigation drawer; no product CSS or new layout was introduced to resolve that evidence issue. This acceptance covers the captured 1440px/390px states, not every viewport or the desktop App.
