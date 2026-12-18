"""Local HTTP mock server for verifying Mu(syr)ic's Windows NSIS in-app auto-updater.

Modes:
  normal     Valid latest.json + full signed NSIS installer (with Content-Length).
  tamper-sig Flips 1 byte in the decoded .sig signature payload; updater must reject without running NSIS.
  tamper-exe Flips 1 byte in the downloaded .exe body; updater must reject without running NSIS.
  drop-mid   Closes TCP connection mid-download on the 1st installer request, then succeeds on retry.
  chunked    Streams the valid installer using Transfer-Encoding: chunked (no Content-Length) to test
             indeterminate progress bar fallback.
"""
import argparse
import base64
import json
import sys
import time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Dict


def _tamper_minisign_sig(sig_text: str) -> str:
    """Flips 1 byte inside the Minisign signature block while keeping valid UTF-8/base64 framing."""
    raw = base64.b64decode(sig_text.encode("utf-8"))
    lines = raw.decode("utf-8").splitlines()
    if len(lines) < 2:
        raise ValueError("Unexpected Minisign signature format")
    sig_bytes = bytearray(base64.b64decode(lines[1].encode("ascii")))
    if not sig_bytes:
        raise ValueError("Empty Minisign signature bytes")
    sig_bytes[len(sig_bytes) // 2] ^= 0x01
    lines[1] = base64.b64encode(bytes(sig_bytes)).decode("ascii")
    # Preserve optional trusted comment/global signature lines unchanged.
    tampered_text = "\n".join(lines) + ("\n" if raw.endswith(b"\n") else "")
    return base64.b64encode(tampered_text.encode("utf-8")).decode("ascii")


def main() -> int:
    parser = argparse.ArgumentParser(description="Mock HTTP update server for Mu(syr)ic Windows NSIS tests")
    parser.add_argument("--port", type=int, default=8787)
    parser.add_argument("--version", required=True, help="Target update version (e.g. 0.1.4)")
    parser.add_argument("--installer", required=True, help="Path to signed *-setup.exe")
    parser.add_argument("--sig", required=True, help="Path to corresponding *-setup.exe.sig")
    parser.add_argument(
        "--mode",
        choices=("normal", "tamper-sig", "tamper-exe", "drop-mid", "chunked"),
        default="normal",
    )
    args = parser.parse_args()

    exe_path = Path(args.installer).resolve()
    sig_path = Path(args.sig).resolve()
    exe_bytes = exe_path.read_bytes()
    sig_text = sig_path.read_text(encoding="utf-8").strip()

    if args.mode == "tamper-sig":
        served_sig = _tamper_minisign_sig(sig_text)
    else:
        served_sig = sig_text

    if args.mode == "tamper-exe":
        buf = bytearray(exe_bytes)
        buf[len(buf) // 2] ^= 0x01
        served_exe = bytes(buf)
    else:
        served_exe = exe_bytes

    state: Dict[str, int] = {"installer_hits": 0}
    installer_url = f"http://127.0.0.1:{args.port}/{exe_path.name}"
    manifest = json.dumps(
        {
            "version": args.version,
            "notes": f"Mock updater test ({args.mode})",
            "pub_date": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "platforms": {
                "windows-x86_64": {
                    "signature": served_sig,
                    "url": installer_url,
                }
            },
        },
        indent=2,
    ).encode("utf-8")

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_GET(self) -> None:
            path = self.path.split("?", 1)[0]
            if path == "/latest.json":
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(manifest)))
                self.end_headers()
                self.wfile.write(manifest)
                return

            if path == f"/{exe_path.name}":
                state["installer_hits"] += 1
                hit = state["installer_hits"]

                if args.mode == "chunked":
                    self.send_response(200)
                    self.send_header("Content-Type", "application/octet-stream")
                    self.send_header("Transfer-Encoding", "chunked")
                    self.end_headers()
                    chunk_size = 256 * 1024
                    for off in range(0, len(served_exe), chunk_size):
                        chunk = served_exe[off : off + chunk_size]
                        self.wfile.write(f"{len(chunk):X}\r\n".encode("ascii"))
                        self.wfile.write(chunk)
                        self.wfile.write(b"\r\n")
                        self.wfile.flush()
                        time.sleep(0.02)
                    self.wfile.write(b"0\r\n\r\n")
                    self.wfile.flush()
                    return

                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Length", str(len(served_exe)))
                self.end_headers()

                if args.mode == "drop-mid" and hit == 1:
                    cut = max(1024, len(served_exe) // 3)
                    self.wfile.write(served_exe[:cut])
                    self.wfile.flush()
                    self.close_connection = True
                    return

                chunk_size = 512 * 1024
                for off in range(0, len(served_exe), chunk_size):
                    self.wfile.write(served_exe[off : off + chunk_size])
                    self.wfile.flush()
                    time.sleep(0.01)
                return

            self.send_response(404)
            self.send_header("Content-Length", "0")
            self.end_headers()

        def log_message(self, format: str, *msg_args) -> None:
            sys.stderr.write(f"[mock:{args.mode}] {format % msg_args}\n")

    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    print(f"Serving {exe_path.name} v{args.version} in mode={args.mode} at http://127.0.0.1:{args.port}/latest.json")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
