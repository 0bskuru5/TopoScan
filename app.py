"""
TopoScan – Flask application.

Provides REST API endpoints for network scanning and topology visualization,
plus SocketIO for real-time scan progress updates.  Serves the frontend from
the ``static/`` directory.
"""

import logging
import os
import threading
from datetime import datetime, timezone

from flask import Flask, jsonify, request, send_from_directory
from flask_cors import CORS
from flask_socketio import SocketIO

from scanner.network_scanner import NetworkScanner
from scanner.topology import build_topology

# ---------------------------------------------------------------------------
# Logging
# ---------------------------------------------------------------------------
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Flask + SocketIO setup
# ---------------------------------------------------------------------------
app = Flask(__name__, static_folder="static", static_url_path="")
CORS(app)
socketio = SocketIO(app, cors_allowed_origins="*", async_mode="threading")

# ---------------------------------------------------------------------------
# Shared state
# ---------------------------------------------------------------------------
_scan_lock = threading.Lock()
_current_scanner: NetworkScanner | None = None
_scan_state: dict = {
    "phase": "idle",
    "percent": 0,
    "message": "No scan in progress",
    "hosts_found": 0,
}
_last_results: dict = {
    "scan_results": [],
    "topology": {"nodes": [], "edges": []},
    "timestamp": None,
    "subnet": None,
}


# ---------------------------------------------------------------------------
# SocketIO progress callback
# ---------------------------------------------------------------------------
def _emit_progress(progress: dict) -> None:
    """Push scan progress to all connected SocketIO clients."""
    global _scan_state
    _scan_state.update(progress)
    socketio.emit("scan_progress", progress)


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------

@app.route("/")
def index():
    """Serve the frontend entry point."""
    return send_from_directory(app.static_folder, "index.html")


@app.route("/api/interfaces", methods=["GET"])
def list_interfaces():
    """Return available network interfaces and their subnets."""
    try:
        interfaces = NetworkScanner.get_interfaces()
        return jsonify({"interfaces": interfaces})
    except Exception as exc:
        logger.exception("Failed to list interfaces")
        return jsonify({"error": str(exc)}), 500


@app.route("/api/scan", methods=["POST"])
def start_scan():
    """Start a network scan on the given subnet.

    Expects JSON: ``{"subnet": "192.168.1.0/24"}``
    """
    global _current_scanner, _last_results

    data = request.get_json(silent=True) or {}
    subnet = data.get("subnet", "").strip()
    if not subnet:
        return jsonify({"error": "Missing 'subnet' parameter"}), 400

    if not _scan_lock.acquire(blocking=False):
        return jsonify({"error": "A scan is already in progress"}), 409

    def _run_scan():
        global _current_scanner, _last_results
        try:
            scanner = NetworkScanner(progress_callback=_emit_progress)
            _current_scanner = scanner

            logger.info("Starting scan on %s", subnet)
            hosts = scanner.scan(subnet)

            topology = build_topology(hosts)

            _last_results = {
                "scan_results": hosts,
                "topology": topology,
                "timestamp": datetime.now(timezone.utc).isoformat(),
                "subnet": subnet,
            }

            _scan_state.update({"phase": "done", "percent": 100, "message": f"Scan complete: {len(hosts)} hosts"})
            socketio.emit("scan_complete", {
                "topology": topology,
                "hosts": hosts,
                "timestamp": _last_results["timestamp"],
            })
            logger.info("Scan complete: %d host(s)", len(hosts))
        except Exception as exc:
            logger.exception("Scan failed")
            _scan_state.update({"phase": "error", "message": str(exc)})
            socketio.emit("scan_error", {"error": str(exc)})
        finally:
            _current_scanner = None
            _scan_lock.release()

    thread = threading.Thread(target=_run_scan, daemon=True)
    thread.start()

    return jsonify({"status": "started", "subnet": subnet}), 202


@app.route("/api/scan/status", methods=["GET"])
def scan_status():
    """Return the current scan progress."""
    scanner = _current_scanner
    if scanner is not None:
        return jsonify(scanner.progress)
    return jsonify(_scan_state)


@app.route("/api/results", methods=["GET"])
def last_results():
    """Return the results of the last completed scan."""
    return jsonify(_last_results)


# ---------------------------------------------------------------------------
# Catch-all: serve static files
# ---------------------------------------------------------------------------
@app.route("/<path:path>")
def static_files(path):
    return send_from_directory(app.static_folder, path)


# ---------------------------------------------------------------------------
# SocketIO events
# ---------------------------------------------------------------------------
@socketio.on("connect")
def handle_connect():
    logger.info("Client connected")


@socketio.on("disconnect")
def handle_disconnect():
    logger.info("Client disconnected")


@socketio.on("cancel_scan")
def handle_cancel():
    scanner = _current_scanner
    if scanner:
        scanner.cancel()
        logger.info("Scan cancellation requested by client")


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------
if __name__ == "__main__":
    port = int(os.environ.get("TOPOSCAN_PORT", 8585))
    logger.info("Starting TopoScan on port %d", port)
    socketio.run(app, host="0.0.0.0", port=port, debug=False, allow_unsafe_werkzeug=True)
