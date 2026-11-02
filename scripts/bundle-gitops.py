#!/usr/bin/env python3
"""Bundle the dependency-free custom Feishu webhook runtime; never include configuration."""
import hashlib
import io
import json
from pathlib import Path
import sys
import tarfile

ROOT = Path(__file__).resolve().parents[1]
FILES = (
    "integrations/gitops/run.cjs", "integrations/gitops/server.cjs",
    "integrations/gitops/events.cjs", "integrations/gitops/feishu-webhook.cjs",
    "integrations/channels/delivery-store.mjs", "src/persistence.js",
)


def bundle(destination):
    destination = Path(destination)
    if not destination.is_absolute() or destination.exists():
        raise ValueError("An unused absolute destination is required")
    contents = {name: (ROOT / name).read_bytes() for name in FILES}
    contents["package.json"] = (json.dumps({"name": "openbot-gitops", "version": "0.1.0",
        "private": True, "type": "commonjs", "engines": {"node": ">=22.19.0"}}, indent=2) + "\n").encode()
    manifest = {"schema": 1, "mode": "feishu-custom-webhook", "files": {
        name: {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}
        for name, data in sorted(contents.items())}}
    contents["manifest.json"] = (json.dumps(manifest, indent=2) + "\n").encode()
    with tarfile.open(destination, "w:gz") as archive:
        for name, data in sorted(contents.items()):
            info = tarfile.TarInfo(name)
            info.size, info.mode, info.mtime = len(data), 0o644, 0
            archive.addfile(info, io.BytesIO(data))
    digest = hashlib.sha256(destination.read_bytes()).hexdigest()
    print(json.dumps({"ok": True, "artifact": str(destination), "sha256": digest,
                      "files": len(contents), "credentialsIncluded": False}))


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Usage: python3 scripts/bundle-gitops.py /absolute/new-artifact.tar.gz")
    bundle(sys.argv[1])
