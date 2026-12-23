"""Builds the test plugin `mtl-hello` in several versions and one index per mode.

<root>/pkgs/mtl-hello-<v>.zip, <root>/<mode>/plugins-index.json. The indexes are signed
afterwards (e2e/sign_test_index.mjs); `bad` is changed after signing and `unsigned` never is.
Usage: python3 make_index.py <root> <fake_port>
"""
import hashlib
import io
import json
import os
import sys
import zipfile

ROOT, FAKE_PORT = sys.argv[1], sys.argv[2]

# activate(): marks the page with its version; 0.3.0 throws an error and reloads the page before
# it finishes loading, every time (a plugin that keeps the app from starting).
SCRIPTS = {
    "0.1.0": "export function activate() { document.documentElement.dataset.hello = '0.1.0'; }",
    "0.2.0": "export function activate() { document.documentElement.dataset.hello = '0.2.0'; }",
    "0.3.0": "export function activate() { setTimeout(() => { throw new Error('broken plugin'); }, 0); setTimeout(() => location.reload(), 300); return new Promise(() => {}); }",
    "0.3.1": "export function activate() { document.documentElement.dataset.hello = '0.3.1'; }",
}
MODES = {"good": "0.2.0", "bad": "0.2.0", "unsigned": "0.2.0", "old": "0.1.0", "loop": "0.3.0", "fixed": "0.3.1"}


def package(version):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("manifest.json", json.dumps({
            "id": "mtl-hello",
            "name": {"ko": "안녕 플러그인", "en": "Hello plugin"},
            "version": version,
            "min_app_version": "",
            "kind": "web",
            "web": {"entry": "web/index.js"},
        }))
        z.writestr("web/index.js", SCRIPTS[version])
    return buf.getvalue()


os.makedirs(os.path.join(ROOT, "pkgs"), exist_ok=True)
entries = {}
for v in SCRIPTS:
    data = package(v)
    name = f"mtl-hello-{v}.zip"
    with open(os.path.join(ROOT, "pkgs", name), "wb") as f:
        f.write(data)
    entries[v] = {
        "id": "mtl-hello",
        "name": {"ko": "안녕 플러그인", "en": "Hello plugin"},
        "description": {"ko": "", "en": ""},
        "version": v,
        "min_app_version": "",
        "url": f"http://127.0.0.1:{FAKE_PORT}/pkgs/{name}",
        "size": len(data),
        "sha256": hashlib.sha256(data).hexdigest(),
    }
for mode, v in MODES.items():
    os.makedirs(os.path.join(ROOT, mode), exist_ok=True)
    with open(os.path.join(ROOT, mode, "plugins-index.json"), "w") as f:
        f.write(json.dumps({"plugins": [entries[v]]}, indent=2) + "\n")
