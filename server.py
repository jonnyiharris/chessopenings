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

import hmac
import json
import os
import re
import shutil
import subprocess
from datetime import datetime, timezone
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

PORT = int(os.environ.get("PORT", "8099"))
PROJECT = Path(os.environ.get("PROJECT_ROOT", "/home/jonathan/projects/chessopenings")).resolve()
ROOT = Path(os.environ.get("SITE_ROOT", str(PROJECT / "dist"))).resolve()
STORE = Path(os.environ.get("MISTAKE_STORE", str(PROJECT / "data" / "mistakes"))).resolve()
WORKER = PROJECT / "scripts" / "process-submissions.mjs"

# Shared secret for the upload endpoint. Generated at install time and kept out
# of the repo; the browser bundle carries the same value at build time.
UPLOAD_TOKEN = os.environ.get("UPLOAD_TOKEN", "")

# systemd's PATH does not include ~/.local/bin, where this box's node lives.
NODE_BIN = (
    os.environ.get("NODE_BIN")
    or shutil.which("node")
    or next(
        (p for p in (str(Path.home() / ".local/bin/node"), "/usr/local/bin/node", "/usr/bin/node") if Path(p).exists()),
        "node",
    )
)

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

        if not authorised(self.headers):
            # Deliberately vague: do not reveal whether a token exists at all.
            self.send_json(401, {"ok": False, "error": "unauthorised"})
            self.log_message("rejected upload: bad or missing token")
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
        started = start_analysis()
        body = json.dumps(
            {
                "ok": True,
                "saved": saved,
                "count": len(payload["mistakes"]),
                "analysis": "started" if started else "already-running",
            }
        ).encode()
        self.send_response(201)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
        self.log_message("stored %d mistake(s) -> %s", len(payload["mistakes"]), saved)

    def do_GET(self) -> None:  # noqa: N802 (stdlib naming)
        path = self.path.split("?")[0].rstrip("/")
        if path == "/api/mistakes/status":
            self.send_json(200, analysis_status())
            return
        super().do_GET()

    def send_json(self, code: int, payload: dict) -> None:
        body = json.dumps(payload).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format: str, *args) -> None:  # noqa: A002 (stdlib signature)
        # Keep the journal readable: skip the per-request access log for assets.
        super().log_message(format, *args)


def authorised(headers) -> bool:
    """
    Check the shared token on an upload.

    Fails closed: with no token configured on the server, uploads are refused
    rather than silently open. The token may be sent as `X-Upload-Token` or as
    `Authorization: Bearer …`. Comparison is constant-time to avoid leaking it
    a character at a time.
    """
    if not UPLOAD_TOKEN:
        return False
    supplied = headers.get("X-Upload-Token") or ""
    if not supplied:
        auth = headers.get("Authorization") or ""
        if auth.lower().startswith("bearer "):
            supplied = auth[7:].strip()
    return hmac.compare_digest(supplied, UPLOAD_TOKEN)


def start_analysis() -> bool:
    """
    Kick off the note-writing rebuild in the background.

    Returns False when a run is already in flight: the worker writes the same
    submissions, so a second trigger would only duplicate the engine work.
    Detached on purpose — the POST must answer immediately rather than hold the
    connection open for a build.
    """
    lock = STORE / ".processing"
    if lock.exists():
        return False
    try:
        subprocess.Popen(
            [NODE_BIN, str(WORKER)],
            cwd=str(PROJECT),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
            env={**os.environ, "PATH": f"{Path(NODE_BIN).parent}:/usr/local/bin:/usr/bin:/bin"},
        )
        return True
    except OSError as error:
        print(f"could not start analysis worker: {error}", flush=True)
        return False


def analysis_status() -> dict:
    """Latest worker result, for the app to poll after a send."""
    try:
        status = json.loads((STORE / "last-run.json").read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {"state": "idle"}
    running = (STORE / ".processing").exists()
    # The worker writes 'running' itself, but a crashed worker leaves it behind.
    if status.get("state") == "running" and not running:
        return {**status, "state": "failed", "error": status.get("error") or "analysis stopped unexpectedly"}
    return status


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
