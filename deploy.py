#!/usr/bin/env python3
"""
project_deploy_template.py

Copy this file into your project as `deploy.py` (or deploy_contabo.py).
Customize the constants at the top for your project.

Usage:
  1. Build your project:  npm run build   (or python build, etc.)
  2. python deploy.py

This script contacts https://storage.noahcohn.com (your Contabo storage manager)
to upload your entire build as a single zip archive.  The server extracts it and
pushes all files over one persistent SFTP connection — much faster than uploading
files individually.

Actual FTP/SFTP credentials never leave the VPS.

Requirements:
  pip install requests

Size equality is content equality only for content-hashed assets and the
pinned third-party binaries (FFmpeg cores, fonts, demo media). Everything else
(index.html, drive-auth.html, .htaccess, assets/utf16-boot.js, wasm/,
worklets/) is uploaded on every deploy, so a rebuilt file that keeps its byte
size still reaches the server. See ALWAYS_UPLOAD_PATHS / is_size_skippable.

This script does not delete remote files. The staging host once served a
stale UTF-16 index at the directory URL while /index.html was current;
public/.htaccess now maps the bare directory to index.html, and
e2e/live.spec.ts fails when the two differ (docs/delivery.md). If that ever
recurs, remove the extra index on the host (index.html.utf16, a type map,
MultiViews).
"""

import io
import os
import re
import sys
import time
import zipfile
from pathlib import Path
from typing import Optional

import requests

# ============================================================
# PER-PROJECT CONFIGURATION - EDIT THESE
# ============================================================
PROJECT_NAME: str = 'clip-stacker'
BUILD_DIR: str = 'dist'
CONTABO_BASE_URL: str = "https://storage.noahcohn.com"
DEPLOY_FOLDER: str = ""  # override remote target folder; empty = use PROJECT_NAME

# Optional deploy token (recommended for security).
# Set via environment: export DEPLOY_TOKEN="your_long_token_from_vps_env"
DEPLOY_TOKEN: Optional[str] = os.getenv("DEPLOY_TOKEN")

# Optional deploy target: "test" (default → test.1ink.us) or "go" (→ go.1ink.us)
# Set via environment: export DEPLOY_TARGET=go
DEPLOY_TARGET: str = os.getenv("DEPLOY_TARGET", "test")
# ============================================================



def fetch_remote_sizes(target_folder, target_site="test"):
    """Ask the VPS for {rel_path: bytes} already on the deploy target.

    An empty map means "upload everything", so a transient listing failure
    is retried before that fallback. A genuinely empty target still uploads
    everything after the retries.
    """
    base = CONTABO_BASE_URL.rstrip("/")
    url = f"{base}/api/deploy/{PROJECT_NAME}/sizes"
    headers = {}
    token = globals().get("DEPLOY_TOKEN")
    if token:
        headers["X-Deploy-Token"] = token
    params = {"target_site": target_site or "test"}
    if target_folder:
        params["target_folder"] = target_folder
    last_note = "Could not fetch remote sizes"
    for attempt in range(1, 4):
        try:
            response = requests.get(url, params=params, headers=headers, timeout=90)
        except Exception as exc:
            last_note = f"Could not fetch remote sizes ({exc})"
            print(f"  ! {last_note} (attempt {attempt}/3)")
        else:
            if response.status_code != 200:
                last_note = f"sizes HTTP {response.status_code}"
                print(f"  ! {last_note} (attempt {attempt}/3)")
            else:
                files = response.json().get("files") or {}
                sizes = {str(k).replace("\\", "/"): int(v) for k, v in files.items()}
                if sizes:
                    print(f"Remote size map: {len(sizes)} file(s)")
                    return sizes
                last_note = "sizes map empty"
                print(f"  ! {last_note} (attempt {attempt}/3)")
        if attempt < 3:
            time.sleep(2)
    print(f"  ! {last_note}; uploading all files")
    return {}


# Size equality is content equality only when the name carries a content hash
# or the file is a pinned third-party binary. Everything else is uploaded on
# every deploy, so a rebuilt file that happens to keep its byte size still
# reaches the server:
#   - index.html, drive-auth.html, .htaccess (unhashed documents),
#   - assets/utf16-boot.js (the unhashed module entry; its ENTRY_UTF8 /
#     ENTRY_UTF16 strings swap a fixed-width Vite hash),
#   - wasm/ (the glue and the module are a pair and are rebuilt in place),
#   - worklets/ (a plain script served from a stable URL).
# These are small (a few hundred kB together) and the host revalidates them on
# every use (public/.htaccess), so the extra bytes cost one upload.
ALWAYS_UPLOAD_PATHS = frozenset({
    "index.html",
    "assets/utf16-boot.js",
    ".htaccess",
})

# Vite's `<name>-<8 char hash>.<ext>` output. Matches the immutable-cache
# pattern in public/.htaccess (scripts/check-dist-cache.mjs ties the two).
HASHED_ASSET = re.compile(r"^assets/[^/]+-[A-Za-z0-9_-]{8}\.(?:js|css)$")

# Trees whose files never change in place: the FFmpeg cores are pinned by
# FFMPEG_CORE_VERSION (a bump changes their size by megabytes and they are
# 65 MB, which is why size-skipping them matters), fonts and demo media are
# committed binaries.
SIZE_SKIP_PREFIXES = ("ffmpeg-core/", "ffmpeg-core-mt/", "fonts/", "demo/")


def is_size_skippable(rel_posix: str) -> bool:
    """True for paths where an equal byte size means equal content."""
    rel = rel_posix.replace("\\", "/")
    if rel in ALWAYS_UPLOAD_PATHS:
        return False
    return bool(HASHED_ASSET.match(rel)) or rel.startswith(SIZE_SKIP_PREFIXES)


def should_skip_upload(rel_posix: str, local_size: int, remote_sizes: dict[str, int]) -> bool:
    """True when the remote copy can stay because its byte size matches.

    Only content-addressed and pinned paths are ever skipped (see
    is_size_skippable); every other path is uploaded even when the remote size
    equals local_size.
    """
    rel = rel_posix.replace("\\", "/")
    if not is_size_skippable(rel):
        return False
    return remote_sizes.get(rel) == local_size


def build_zip(build_path: Path, skip_sizes=None) -> bytes:
    """Zip the contents of build_path into an in-memory archive."""
    buf = io.BytesIO()
    sizes = skip_sizes or {}
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for file in sorted(build_path.rglob("*")):
            if file.is_dir():
                continue
            rel = file.relative_to(build_path)
            # Skip common junk
            parts = rel.parts
            if any(p in (".git", "node_modules", "__pycache__") for p in parts):
                continue
            rel_s = str(rel).replace("\\", "/")
            local_size = file.stat().st_size
            # See is_size_skippable: only hashed assets and pinned binaries
            # are ever left out of the archive.
            if should_skip_upload(rel_s, local_size, sizes):
                print(f"  = {rel_s} ({local_size} bytes, unchanged)")
                continue
            zf.write(file, rel_s)
            if not is_size_skippable(rel_s):
                print(f"  ! {rel_s} ({local_size} bytes, not content-addressed: always upload)")
            else:
                print(f"  + {rel_s}")
    return buf.getvalue()


def deploy_bundle(build_path: Path) -> bool:
    """Zip the build and upload it as a single bundle."""
    target_folder = DEPLOY_FOLDER or PROJECT_NAME
    url = f"{CONTABO_BASE_URL}/api/deploy/{PROJECT_NAME}/bundle"
    headers = {}
    if DEPLOY_TOKEN:
        headers["X-Deploy-Token"] = DEPLOY_TOKEN

    print("Building zip archive...")
    target_folder_for_sizes = globals().get("DEPLOY_FOLDER") or globals().get("TARGET_FOLDER") or PROJECT_NAME
    if "target_folder" in locals() and target_folder:
        target_folder_for_sizes = target_folder
    target_site_for_sizes = globals().get("DEPLOY_TARGET", "test")
    print("Checking remote file sizes...")
    skip_sizes = fetch_remote_sizes(target_folder_for_sizes, target_site_for_sizes)
    zip_bytes = build_zip(build_path, skip_sizes)
    print(f"Archive size: {len(zip_bytes) / 1024:.1f} KB\n")

    with zipfile.ZipFile(io.BytesIO(zip_bytes)) as _zf:
        if not _zf.namelist():
            print("All files identical in size on the target; nothing to upload.")
            return True

    print("Uploading bundle...")
    # The bundle endpoint size-skips each zip entry again. force writes the
    # entries we packed (always-upload files plus real size changes) and
    # does not re-send hashed assets left out of the zip. Skip force when
    # the size map was empty: that zip is the whole dist, and the server's
    # own size-skip is what keeps a listing failure from rewriting it.
    form = {"target_folder": target_folder, "target_site": DEPLOY_TARGET}
    if skip_sizes:
        form["force"] = "1"
    else:
        print("  ! No remote size map; not forcing (server will size-skip).")
    try:
        response = requests.post(
            url,
            files={"bundle": ("build.zip", zip_bytes, "application/zip")},
            data=form,
            headers=headers,
            timeout=300,
        )
    except Exception as exc:
        print(f"  \u2717 Upload exception: {exc}")
        return False

    if response.status_code == 200:
        data = response.json()
        print(f"  \u2713 {data.get('uploaded', 0)} files uploaded")
        if data.get("skipped"):
            print(f"  server skipped {data.get('skipped')} same-size file(s)")
        if data.get("failed"):
            print("  Failures:")
            for f in data["failed"]:
                print(f"    \u2717 {f['path']}: {f['error']}")
        return not data.get("failed")
    else:
        print(f"  \u2717 {response.status_code}: {response.text[:400]}")
        return False


def main():
    print(f"\n=== Deploying '{PROJECT_NAME}' via Contabo -> storage.1ink.us ===\n")

    build_path = Path(BUILD_DIR)
    if not build_path.exists() or not build_path.is_dir():
        print(f"ERROR: Build directory '{BUILD_DIR}/' does not exist.")
        print("Please run your build command first (e.g. `npm run build`).")
        sys.exit(1)

    try:
        health = requests.get(f"{CONTABO_BASE_URL}/api/deploy/health", timeout=10)
        if health.status_code == 200:
            print(f"Contabo deploy service: {health.json().get('status', 'unknown')}")
    except Exception:
        print("Warning: Could not contact storage.noahcohn.com (continuing anyway).")

    print()
    success = deploy_bundle(build_path)

    print(f"\n=== {'Deployment complete' if success else 'Deployment finished with errors'} ===")
    sys.exit(0 if success else 1)


if __name__ == "__main__":
    main()
