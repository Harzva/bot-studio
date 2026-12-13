# CodexHome Manager CLI

The bundled `darwin-arm64` CLI comes from the unmodified MIT source at
`https://github.com/Harzva/codexhome-manager`, commit
`17d3d2b960a82f523137d5f61d54a00d084176c1` (`v0.3.0-alpha.1`).
`PROVENANCE.json` records the exact binary hash and compiler. `Cargo.lock`
records dependencies; original notices are retained in this directory.

To reproduce the build, check out that exact clean source, use Rust 1.99.1
for `aarch64-apple-darwin`, and run:

```sh
CARGO_PROFILE_RELEASE_STRIP=false cargo build --locked --release -p codexhome-cli
```

Set `CARGO_HOME`, `CARGO_TARGET_DIR` and `TMPDIR` only for that command to an
approved build directory. The application build uses the checked-in binary and
does not install Rust, compile upstream source or access any Codex Home.
Release stripping is disabled because the isolated compiler used here does not
include the LLVM dynamic library needed by rust-objcopy.

After a deliberate rebuild, validate the CLI in isolated empty Homes, refresh
its provenance hash and run `node scripts/check-codexhome.js`. The macOS
packager keeps the executable outside ASAR. Other platforms do not have a
bundled binary in this release and report the feature unavailable unless an
explicit local CodexHome Manager executable is configured.
