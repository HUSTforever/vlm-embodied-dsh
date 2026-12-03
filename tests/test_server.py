import base64
import io
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import time
import unittest
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from PIL import Image
from websockets.sync.client import connect


class ServerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        project = Path(__file__).resolve().parents[1]
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            listener.listen()
            cls.port = listener.getsockname()[1]
            cls.process = subprocess.Popen(
                [sys.executable, "-m", "uvicorn", "sim_bridge.server:app",
                 "--fd", str(listener.fileno()), "--log-level", "error"],
                cwd=project,
                pass_fds=(listener.fileno(),),
                env={**os.environ, "MUJOCO_GL": "egl", "SIM_EVAL_TOKEN": "local-test-token"},
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                text=True,
            )
        cls.addClassCleanup(cls.stop_server)
        deadline = time.monotonic() + 6
        while time.monotonic() < deadline:
            if cls.process.poll() is not None:
                raise RuntimeError(cls.process.stderr.read())
            try:
                if cls.call("/openapi.json")[0] == 200:
                    return
            except OSError:
                time.sleep(0.05)
        raise RuntimeError("Test server did not start")

    @classmethod
    def stop_server(cls):
        if cls.process.poll() is None:
            cls.process.terminate()
            try:
                cls.process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                cls.process.kill()
                cls.process.wait()
        cls.process.stderr.close()

    @classmethod
    def call(cls, path, payload=None, headers=None):
        data = None if payload is None else json.dumps(payload).encode()
        url = f"http://127.0.0.1:{cls.port}{path}"
        request = Request(url, data, {"Content-Type": "application/json", **(headers or {})})
        try:
            response = urlopen(request, timeout=3)
        except HTTPError as error:
            response = error
        with response:
            return response.status, json.load(response)

    def test_observation_stream_and_evaluation_guard(self):
        self.assertEqual(self.call("/reset", {"layout": "shuffled", "seed": 17})[0], 200)
        self.assertEqual(self.call("/eval_state")[0], 403)
        headers = {"X-Eval-Token": "local-test-token"}
        _, first = self.call("/eval_state", headers=headers)
        self.call("/reset", {"layout": "shuffled", "seed": 17})
        self.assertEqual(self.call("/eval_state", headers=headers)[1]["objects"], first["objects"])

        with connect(f"ws://127.0.0.1:{self.port}/ws", open_timeout=3) as ws:
            obs = json.loads(ws.recv(timeout=3))
            self.assertEqual(obs["type"], "observation")
            self.assertNotIn("objects", obs)
            self.assertEqual(set(obs["images"]), {"third_person", "wrist", "side_view"})
            for image in obs["images"].values():
                with Image.open(io.BytesIO(base64.b64decode(image["data"]))) as frame:
                    self.assertEqual((frame.mode, frame.size), ("RGB", (384, 384)))
            status, result = self.call("/exec_skill", {"skill": "open_drawer", "timeout_sec": 2})
            self.assertEqual(status, 200)
            self.assertTrue(result["success"], result)
            update = json.loads(ws.recv(timeout=3))
            self.assertGreater(update["revision"], obs["revision"])
            self.assertEqual(self.call("/obs")[1], {k: v for k, v in update.items() if k != "type"})
        self.assertTrue(self.call("/eval_state", headers=headers)[1]["checks"]["drawer_opened"])

    def test_completed_sequence_and_reset_layout(self):
        headers = {"X-Eval-Token": "local-test-token"}
        self.assertEqual(self.call("/reset", {"layout": {"red_cube": [-0.065, -0.173]}})[0], 200)
        self.assertEqual(self.call("/eval_state", headers=headers)[1]["objects"]["red_cube"]["position"][:2],
                         [-0.065, -0.173])
        for skill, args in (
            ("open_drawer", {}),
            ("pick_and_place", {"obj_name": "red_cube", "target_zone": "target_zone"}),
            ("stack", {"top_obj": "blue_cube", "base_obj": "red_cube"}),
            ("close_drawer", {}),
        ):
            status, result = self.call("/exec_skill", {"skill": skill, "args": args})
            self.assertEqual(status, 200)
            self.assertTrue(result["success"], result)
        _, state = self.call("/eval_state", headers=headers)
        self.assertTrue(state["completed"])
        self.assertEqual(state["progress"], 1.0)
        self.assertEqual(state["stacks"], [{"top_obj": "blue_cube", "base_obj": "red_cube"}])

    def test_reset_applies_fault_configuration(self):
        self.assertEqual(self.call("/reset", {
            "seed": 42,
            "faults": {"enabled": True, "probability": 1, "kind": "grip_slip"},
        })[0], 200)
        command = {"skill": "pick_and_place", "args": {"obj_name": "red_cube", "target_zone": "target_zone"}}
        self.assertEqual(self.call("/exec_skill", command)[1]["error_code"], "GRIP_SLIP")
        self.call("/reset", {})
        self.assertTrue(self.call("/exec_skill", command)[1]["success"])

    def test_intersecting_layout_keeps_the_current_scene(self):
        headers = {"X-Eval-Token": "local-test-token"}
        self.call("/reset", {"layout": "shuffled", "seed": 8})
        before = self.call("/eval_state", headers=headers)[1]
        status, _ = self.call("/reset", {"layout": {"red_cube": [0.125, 0.325]}})
        self.assertEqual(status, 422)
        self.assertEqual(self.call("/eval_state", headers=headers)[1], before)

    def test_sequence_requires_the_placed_cube_as_the_stack_base(self):
        headers = {"X-Eval-Token": "local-test-token"}
        self.call("/reset", {})
        for skill, args in (
            ("open_drawer", {}),
            ("close_drawer", {}),
            ("pick_and_place", {"obj_name": "red_cube", "target_zone": "target_zone"}),
            ("stack", {"top_obj": "blue_cube", "base_obj": "green_cube"}),
        ):
            self.assertTrue(self.call("/exec_skill", {"skill": skill, "args": args})[1]["success"])
        _, state = self.call("/eval_state", headers=headers)
        self.assertTrue(state["checks"]["placed"])
        self.assertTrue(state["checks"]["stacked"])
        self.assertFalse(state["completed"])

    def test_invalid_arguments_and_deadline(self):
        self.call("/reset", {})
        self.assertEqual(self.call("/exec_skill", {"skill": "stack", "args": {"top_obj": "red_cube"}})[0], 422)
        status, result = self.call("/exec_skill", {"skill": "open_drawer", "timeout_sec": 1e-9})
        self.assertEqual(status, 200)
        self.assertEqual(result["error_code"], "TIMEOUT")
        _, state = self.call("/eval_state", headers={"X-Eval-Token": "local-test-token"})
        self.assertFalse(state["checks"]["drawer_opened"])
        self.assertEqual(state["simulation_time"], 0.0)
