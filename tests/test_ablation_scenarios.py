from pathlib import Path
from time import monotonic
import unittest

import yaml

from eval.run_ablation import plan_steps, task_succeeded
from sim_bridge.fault_injector import FaultConfig
from sim_bridge.server import _Scene, ResetRequest, SkillRequest


class ScenarioTest(unittest.TestCase):
    def test_target_marker_matches_exact_physical_radius(self):
        scene = _Scene(FaultConfig())
        self.addCleanup(scene.env.close)
        model = scene.env._model
        pad = model.geom("target_zone")
        ring = model.geom("target_tolerance_ring")
        self.assertEqual(float(ring.size[0]), 0.025)
        for name in ("target_tolerance_ring", "target_center_cross_x", "target_center_cross_y"):
            marker = model.geom(name)
            self.assertEqual(marker.pos[:2].tolist(), pad.pos[:2].tolist())
            self.assertEqual((int(marker.contype[0]), int(marker.conaffinity[0])), (0, 0))
            self.assertGreater(marker.pos[2] - marker.size[2], pad.pos[2] + pad.size[2])

    def test_fixed_task_layouts_and_physical_objectives(self):
        spec = yaml.safe_load((Path(__file__).resolve().parents[1] / "eval/tasks.yaml").read_text())
        plans = {
            "T1": [
                ("open_drawer", {}), ("pick", {"obj_name": "red_cube"}),
                ("place", {"obj_name": "red_cube", "target_zone": "target_zone"}), ("close_drawer", {}),
            ],
            "T2": [
                ("pick_and_place", {"obj_name": "red_cube", "target_zone": "target_zone"}),
                ("stack", {"top_obj": "green_cube", "base_obj": "red_cube"}),
                ("stack", {"top_obj": "blue_cube", "base_obj": "green_cube"}),
            ],
            "T3": [
                ("pick_and_place", {"obj_name": "blue_cube", "target_zone": "parking_zone"}),
                ("pick", {"obj_name": "green_cube"}),
                ("place", {"obj_name": "green_cube", "target_zone": "target_zone"}),
                ("reset_home", {}),
            ],
        }
        scene = _Scene(FaultConfig())
        self.addCleanup(scene.env.close)
        for task in spec["tasks"]:
            with self.subTest(task=task["id"]):
                scene.reset(ResetRequest(layout=task["layout"], seed=3))
                if task["id"] == "T1":
                    self.assertGreater(scene.env.get_ground_truth_pose("red_cube")["position"][2], 0.78)
                if task["id"] == "T3":
                    scene.env.step(steps=100)
                    self.assertTrue(scene.skills.is_stacked("blue_cube", "green_cube"))
                events = []
                for skill, args in plans[task["id"]]:
                    request = SkillRequest(skill=skill, args=args, timeout_sec=15)
                    result = scene.execute(request, monotonic())
                    self.assertTrue(result["success"], result)
                    if skill in ("place", "pick_and_place") and args["target_zone"] == "target_zone":
                        center = scene.env._model.geom("target_zone").pos[0]
                        self.assertLess(scene.skills._tcp_position()[0], center - 0.05)
                    objective, achieved = scene._skill_objective(request)
                    events.append({"objective": objective, "achieved": achieved})
                self.assertTrue(task_succeeded(task, events, scene.evaluate()))
                self.assertFalse(task_succeeded(task, list(reversed(events)), scene.evaluate()))

    def test_baseline_plan_rejects_unbounded_commands(self):
        steps = [{"skill_name": skill, "args": {}, "timeout_sec": timeout}
                 for skill, timeout in (("open_drawer", 20), ("close_drawer", 15), ("reset_home", 10))]
        with self.assertRaisesRegex(ValueError, "Invalid skill timeout"):
            plan_steps(json.dumps({"plan": steps}))
import json
