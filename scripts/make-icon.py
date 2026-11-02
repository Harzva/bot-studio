"""Compatibility entry point; the shared vector is rendered by Electron."""
import pathlib
import subprocess

root = pathlib.Path(__file__).resolve().parent.parent
raise SystemExit(subprocess.call(["node", str(root / "scripts" / "make-icon.cjs")], cwd=root))
