import base64
import io
import json
import tempfile
import threading
import unittest
from contextlib import redirect_stdout
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from openarm_tools import OpenArmTools
from openarm_tools.cli import main


class OpenArmToolsTest(unittest.TestCase):
    def setUp(self):
        self.requests = []
        requests = self.requests

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def respond(self, payload):
                data = json.dumps(payload).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                requests.append((self.path, None))
                self.respond({"state": {"revision": 4}, "frames": [{"revision": 4, "view": "top",
                             "png_base64": base64.b64encode(b"test image").decode()}]})

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                requests.append((self.path, body))
                self.respond({"state": {"revision": 6}, "success": False, "error_code": "STALE_OBSERVATION"})

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.thread.join)
        self.addCleanup(self.server.shutdown)

    def test_calls_versioned_tool_routes_and_preserves_rejected_receipts(self):
        tools = OpenArmTools(self.url)
        self.assertEqual(tools.capture_scene()["state"]["revision"], 4)
        failed = tools.move(revision=4, arm="right", x=.28, y=-.09, z=.34,
                            orientation="down", yaw_deg=90, gripper=0)
        self.assertEqual(failed["error_code"], "STALE_OBSERVATION")
        tools.hold(revision=6)
        tools.finish(revision=6)
        tools.reset(seed=17)
        self.assertEqual(self.requests, [
            ("/api/openarm/v1/tools/capture_scene", None),
            ("/api/openarm/v1/tools/move", {"revision": 4, "arm": "right", "x": .28, "y": -.09,
                                           "z": .34, "orientation": "down", "yaw_deg": 90, "gripper": 0}),
            ("/api/openarm/v1/tools/hold", {"revision": 6}),
            ("/api/openarm/v1/tools/finish", {"revision": 6}),
            ("/api/openarm/v1/reset", {"seed": 17}),
        ])

    def test_cli_can_save_photos_and_keeps_base64_out_of_stdout(self):
        with tempfile.TemporaryDirectory() as directory, redirect_stdout(io.StringIO()) as stdout:
            self.assertEqual(main(["--url", self.url, "capture_scene", "--images-dir", directory]), 0)
            frame = json.loads(stdout.getvalue())["frames"][0]
            self.assertNotIn("png_base64", frame)
            self.assertEqual(Path(frame["path"]).read_bytes(), b"test image")
