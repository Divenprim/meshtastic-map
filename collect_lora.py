"""Append direct LoRa receptions from a USB Meshtastic node to a JSONL file."""

import argparse
import json
import math
import threading
from datetime import datetime, timezone
from pathlib import Path


LORA_TRANSPORTS = {1, 2, 3, 4}


def load_positions(file):
    rows = json.loads(file.read_text(encoding="utf-8-sig"))
    if not isinstance(rows, list) or not rows:
        raise ValueError("Positions must be a non-empty JSON array")
    positions = {}
    for row in rows:
        if not isinstance(row, dict):
            raise ValueError("Each position must be an object")
        identifier, latitude, longitude = row.get("id"), row.get("latitude"), row.get("longitude")
        if isinstance(identifier, str) and identifier.startswith("!") and len(identifier) == 9:
            identifier = int(identifier[1:], 16)
        if type(identifier) is not int or not 1 <= identifier < 0xFFFFFFFF or identifier in positions:
            raise ValueError("Use unique node IDs as integers or !hex strings")
        if type(latitude) not in (int, float) or type(longitude) not in (int, float) or not -90 <= latitude <= 90 or not -180 <= longitude <= 180:
            raise ValueError("Invalid latitude or longitude")
        positions[identifier] = {"id": identifier, "latitude": latitude, "longitude": longitude}
        altitude = row.get("altitudeMsl")
        if altitude is not None:
            if type(altitude) not in (int, float) or not -500 <= altitude <= 9000:
                raise ValueError("Invalid altitudeMsl in node positions")
            positions[identifier]["altitudeMsl"] = altitude
        if isinstance(row.get("name"), str):
            positions[identifier]["name"] = row["name"][:80]
    return positions


def direct_reception(packet, receiver, positions, observed_at):
    sender = packet.get("from")
    raw = packet.get("raw")
    if raw is None or sender == receiver or sender not in positions or receiver not in positions:
        return None
    transport = raw.transport_mechanism
    rssi = packet.get("rxRssi")
    hop_start, hop_limit = raw.hop_start, raw.hop_limit
    if (transport not in LORA_TRANSPORTS or raw.via_mqtt or raw.delayed or not 1 <= hop_start <= 7
            or hop_start != hop_limit or type(rssi) not in (int, float) or not math.isfinite(rssi)):
        return None
    if packet.get("decoded", {}).get("portnum") == "STORE_FORWARD_APP":
        return None
    snr = packet.get("rxSnr")
    return {
        "from": positions[sender], "to": positions[receiver], "observedAt": observed_at,
        "transportMechanism": transport, "viaMqtt": False, "hopStart": hop_start, "hopLimit": hop_limit,
        "rxRssi": rssi, "rxSnr": snr if type(snr) in (int, float) and math.isfinite(snr) else None,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", help="Serial port, e.g. COM5")
    parser.add_argument("--positions", required=True, type=Path, help="JSON inventory of fixed node positions")
    parser.add_argument("--output", required=True, type=Path, help="JSONL file to append to")
    args = parser.parse_args()
    try:
        from meshtastic.protobuf.mesh_pb2 import MeshPacket
        from meshtastic.serial_interface import SerialInterface
        from pubsub import pub
    except ImportError:
        parser.exit(1, "Install the Meshtastic Python client: python -m pip install -U meshtastic\n")
    if "transport_mechanism" not in MeshPacket.DESCRIPTOR.fields_by_name:
        parser.exit(1, "Update the Meshtastic Python client to a version with transport_mechanism.\n")

    try:
        positions = load_positions(args.positions)
    except (OSError, ValueError) as error:
        parser.error(str(error))

    radio = SerialInterface(devPath=args.port)
    try:
        receiver = radio.myInfo.my_node_num
        if receiver not in positions:
            parser.error(f"Add the receiver !{receiver:08x} to the positions file")

        with args.output.open("a", encoding="utf-8") as output:
            lock = threading.Lock()

            def receive(packet, interface):
                if interface is not radio:
                    return
                record = direct_reception(packet, receiver, positions, datetime.now(timezone.utc).isoformat())
                if record:
                    with lock:
                        if not output.closed:
                            output.write(json.dumps(record, ensure_ascii=False, allow_nan=False) + "\n")
                            output.flush()

            pub.subscribe(receive, "meshtastic.receive")
            print(f"Listening on !{receiver:08x}. Press Ctrl+C to stop.", flush=True)
            try:
                threading.Event().wait()
            except KeyboardInterrupt:
                pass
            finally:
                pub.unsubscribe(receive, "meshtastic.receive")
                with lock:
                    output.close()
    finally:
        radio.close()


if __name__ == "__main__":
    main()
