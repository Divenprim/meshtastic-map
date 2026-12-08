"""Serve the map and its public ONEmesh node feed on the local computer."""

import argparse
import json
import threading
import time
import webbrowser
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import Request, urlopen


ROOT = Path(__file__).resolve().parent
SOURCE = "https://map.onemesh.ru/cache/nodes_optimized_v2.json"
CACHE_SECONDS = 300
MAX_RESPONSE = 16 * 1024 * 1024
STATIC_FILES = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/map.css": ("map.css", "text/css; charset=utf-8"),
    "/map.js": ("map.js", "text/javascript; charset=utf-8"),
    "/nodes.js": ("nodes.js", "text/javascript; charset=utf-8"),
    "/radio.js": ("radio.js", "text/javascript; charset=utf-8"),
    "/terrain.js": ("terrain.js", "text/javascript; charset=utf-8"),
    "/profile.js": ("profile.js", "text/javascript; charset=utf-8"),
    "/vendor/maplibre-gl.js": ("vendor/maplibre-gl.js", "text/javascript; charset=utf-8"),
    "/vendor/maplibre-gl.css": ("vendor/maplibre-gl.css", "text/css; charset=utf-8"),
}


def iso_date(value):
    if not isinstance(value, str):
        return None
    try:
        if "T" not in value and " " not in value:
            return None
        date = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return date.astimezone(timezone.utc).isoformat() if date.tzinfo else None
    except ValueError:
        return None


def normalize_nodes(rows):
    if not isinstance(rows, list) or not rows or not any(isinstance(row, list) and len(row) >= 34 for row in rows):
        raise ValueError("Unexpected ONEmesh export format")

    nodes = {}
    for row in rows:
        if not isinstance(row, list) or len(row) < 34:
            continue
        topic, node_id = row[33], str(row[1])
        if not isinstance(topic, str) or not (topic == "msh/RU" or topic.startswith("msh/RU/")):
            continue
        if not node_id.isascii() or not node_id.isdecimal() or not 1 <= int(node_id) <= 0xFFFFFFFF:
            continue
        node_id = str(int(node_id))

        latitude, longitude = row[12:14]
        if type(latitude) is not int or type(longitude) is not int:
            continue
        if not -900000000 <= latitude <= 900000000 or not -1800000000 <= longitude <= 1800000000:
            continue
        if latitude == longitude == 0:
            continue

        timestamp = iso_date(row[17])
        if node_id in nodes and (nodes[node_id]["positionTime"] or "") >= (timestamp or ""):
            continue
        # Keep the coarser position display documented by ONEmesh for legacy reports.
        precision = 5 if type(row[10]) is int and 0 < row[10] <= 32 else 2
        nodes[node_id] = {
            "id": node_id,
            "name": next((name.strip()[:80] for name in row[2:4] if isinstance(name, str) and name.strip()), ""),
            "role": row[5] if type(row[5]) is int else None,
            "latitude": round(latitude / 1e7, precision),
            "longitude": round(longitude / 1e7, precision),
            "positionTime": timestamp,
        }
    if not nodes:
        raise ValueError("No Russian node positions in ONEmesh export")
    return list(nodes.values())


class NodeCache:
    def __init__(self):
        self.lock = threading.Lock()
        self.payload = None
        self.refreshed_at = None

    def get(self):
        with self.lock:
            if self.refreshed_at is not None and time.monotonic() - self.refreshed_at < CACHE_SECONDS:
                return self.payload

            request = Request(SOURCE, headers={"User-Agent": "Meshtastic-map local viewer", "Accept": "application/json"})
            with urlopen(request, timeout=12) as response:
                if response.url != SOURCE:
                    raise ValueError("Unexpected ONEmesh redirect")
                data = response.read(MAX_RESPONSE + 1)
            if len(data) > MAX_RESPONSE:
                raise ValueError("ONEmesh export exceeds size limit")
            nodes = normalize_nodes(json.loads(data))
            self.payload = json.dumps({"nodes": nodes}, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            self.refreshed_at = time.monotonic()
            return self.payload


class MapHandler(BaseHTTPRequestHandler):
    nodes = NodeCache()

    def send_content(self, status, content_type, payload):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(payload)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_GET(self):
        path = urlsplit(self.path).path
        if path == "/api/nodes":
            try:
                payload = self.nodes.get()
            except (OSError, ValueError) as error:
                self.log_error("ONEmesh feed: %s", error)
                self.send_content(502, "application/json", b'{"error":"ONEmesh unavailable"}')
                return
            self.send_content(200, "application/json", payload)
            return

        if path in STATIC_FILES:
            file, content_type = STATIC_FILES[path]
            self.send_content(200, content_type, (ROOT / file).read_bytes())
            return
        self.send_error(404)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--open", action="store_true", help="Open the default browser")
    args = parser.parse_args()
    with ThreadingHTTPServer(("127.0.0.1", args.port), MapHandler) as server:
        address = f"http://127.0.0.1:{server.server_port}/"
        print(f"Meshtastic map: {address}", flush=True)
        if args.open:
            threading.Thread(target=webbrowser.open, args=(address,), daemon=True).start()
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
