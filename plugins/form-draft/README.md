# Form Draft

Optional app-only text tools adapted from the simple-start and optional-import branches. Prepare a two-message drafting request from a brief, or preview pasted JSON for one form. The plugin has no broker capabilities. It never calls a model, reads profiles, writes settings or submits work.

| Kind | Required strings and maximum UTF-16 lengths |
| --- | --- |
| bot | name (20), persona (1800) |
| project | name (100), description (1600) |
| task | goal (1000), acceptanceCriteria (1600) |
| delegation | title (60), instruction (2400) |

Plain JSON and a single JSON code fence are accepted. Extra keys and overlong values are rejected. Treat previews as untrusted text. First-run history selection and form autofill remain separate.
