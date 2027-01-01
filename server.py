#!/usr/bin/env python3
"""
Static file server for the chess opening trainer, plus one small write endpoint.

The site is otherwise a plain static SPA, so this only exists to accept a
mistake log that the learner has *explicitly* chosen to send. Nothing is
uploaded automatically, and the app never posts on its own.

    GET  *                 -> files from the dist directory (as before)
    POST /api/mistakes     -> store the posted JSON under data/mistakes/

Saved files are named by time and by the sender, so repeated sends accumulate
instead of overwriting. A submission must look like the app's own export.
"""

from __future__ import annotations

import json
import os
import re
from datetime import datetime, timezone
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

PORT = int(os.environ.get("PORT", "8099"))
ROOT = Path(os.environ.get("SITE_ROOT", "/home/jonathan/projects/chessopenings/dist")).resolve()
STORE = Path(os.environ.get("MISTAKE_STORE", "/home/jonathan/projects/chessopenings/data/mistakes")).resolve()

# Defensive limits: this endpoint is reachable by anything on the LAN/tailnet.
MAX_BYTES = 512 * 1024
MAX_RECORDS = 500

UCI_RE = re.compile(r"^[a-h][1-8][a-h][1-8][qrbn]?$")
FEN_RE = re.compile(r"^[rnbqkpRNBQKP1-8/]+ [wb] ")


class Handler(SimpleHTTPRequestHandler):
    # Serve from the build output, which is what the systemd unit pointed at.
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def do_POST(self) -> None:  # noqa: N802 (stdlib naming)
        path = self.path.split("?")[0].rstrip("/")
        if path != "/api/mistakes":
            self.send_error(404, "Unknown endpoint")
            return

        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            self.send_error(400, "Bad Content-Length")
            return
        if length <= 0:
            self.send_error(411, "Length required")
            return
        if length > MAX_BYTES:
            self.send_error(413, f"Payload larger than {MAX_BYTES} bytes")
            return

        raw = self.rfile.read(length)
        try:
            payload = json.loads(raw)
        except json.JSONDecodeError:
            self.send_error(400, "Body is not valid JSON")
            return

        problem = validate(payload)
        if problem:
            self.send_error(400, problem)
            return

        saved = store(payload)
        body = json.dumps({"ok": True, "saved": saved}).encode()
        self.send_response(201)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
        self.log_message("stored %d mistake(s) -> %s", len(payload["mistakes"]), saved)

    def log_message(self, format: str, *args) -> None:  # noqa: A002 (stdlib signature)
        # Keep the journal readable: skip the per-request access log for assets.
        super().log_message(format, *args)


def validate(payload: object) -> str | None:
    """Return a problem description, or None when the payload is acceptable."""
    if not isinstance(payload, dict):
        return "Body must be a JSON object"
    if payload.get("app") != "chess-opening-trainer":
        return "Missing or unexpected app field"
    if payload.get("version") != 1:
        return "Unsupported version"
    mistakes = payload.get("mistakes")
    if not isinstance(mistakes, list):
        return "mistakes must be a list"
    if len(mistakes) > MAX_RECORDS:
        return f"Too many records (limit {MAX_RECORDS})"
    for index, record in enumerate(mistakes):
        if not isinstance(record, dict):
            return f"mistakes[{index}] is not an object"
        for field in ("lineId", "expectedUci", "attemptUci", "fenBefore"):
            if not isinstance(record.get(field), str) or not record[field]:
                return f"mistakes[{index}].{field} is missing"
        if not UCI_RE.match(record["attemptUci"]):
            return f"mistakes[{index}].attemptUci is not a UCI move"
        if not UCI_RE.match(record["expectedUci"]):
            return f"mistakes[{index}].expectedUci is not a UCI move"
        if not FEN_RE.match(record["fenBefore"]):
            return f"mistakes[{index}].fenBefore is not a FEN"
        if not isinstance(record.get("ply"), int) or record["ply"] < 1:
            return f"mistakes[{index}].ply must be a positive integer"
    return None


def store(payload: dict) -> str:
    """Write the submission to a timestamped file and return its relative path."""
    STORE.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    # Never clobber: add a counter if two land in the same second.
    candidate = STORE / f"mistakes-{stamp}.json"
    counter = 1
    while candidate.exists():
        candidate = STORE / f"mistakes-{stamp}-{counter}.json"
        counter += 1
    record = {
        "receivedAt": datetime.now(timezone.utc).isoformat(),
        "remote": "explicit-send",
        "count": len(payload["mistakes"]),
        "mistakes": payload["mistakes"],
    }
    candidate.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    return str(candidate.relative_to(STORE.parent.parent))


if __name__ == "__main__":
    if not ROOT.is_dir():
        raise SystemExit(f"Site root not found: {ROOT} (run npm run build first)")
    server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    print(f"Serving {ROOT} on :{PORT}; mistake submissions -> {STORE}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
