import os
from pathlib import Path
import unittest

import numpy as np
from PIL import Image

os.environ.setdefault("MUJOCO_GL", "egl")

from sim_bridge.env_manager import EnvManager


VIEWS = ("third_person", "wrist", "side_view")
OUTPUT_DIR = Path(__file__).resolve().parents[1] / "outputs" / "test_views"


class SimulationTest(unittest.TestCase):
    def test_three_offscreen_cameras(self):
        with EnvManager() as environment:
            frames = environment.render_views(VIEWS)

        self.assertEqual(tuple(frames), VIEWS)
        for view, frame in frames.items():
            with self.subTest(view=view):
                self.assertEqual(frame.shape, (384, 384, 3))
                self.assertEqual(frame.dtype, np.uint8)
                self.assertGreater(float(frame.std()), 5.0)
        self.assertEqual(len({frame.tobytes() for frame in frames.values()}), len(VIEWS))

        OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
        for view, frame in frames.items():
            Image.fromarray(frame).save(OUTPUT_DIR / f"{view}.png")

    def test_drawer_moves_and_reset_restores_ground_truth(self):
        with EnvManager() as environment:
            initial = environment.get_ground_truth_pose("drawer")
            for cube in ("red_cube", "green_cube", "blue_cube"):
                pose = environment.get_ground_truth_pose(cube)
                self.assertEqual(pose["position"].shape, (3,))
                self.assertAlmostEqual(float(np.linalg.norm(pose["quaternion_wxyz"])), 1.0)

            environment.step({"drawer_position": 0.12}, steps=400)
            moved = environment.get_ground_truth_pose("drawer")
            self.assertGreater(environment.time, 0.0)
            self.assertLess(moved["position"][1], initial["position"][1] - 0.08)

            environment.reset()
            self.assertEqual(environment.time, 0.0)
            restored = environment.get_ground_truth_pose("drawer")
            np.testing.assert_allclose(restored["position"], initial["position"])
