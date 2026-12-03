import unittest

import numpy as np

from sim_bridge.env_manager import EnvManager
from sim_bridge.fault_injector import FaultConfig, FaultInjector
from sim_bridge.primitives import Primitives


class PrimitivesTest(unittest.TestCase):
    def setUp(self):
        self.env = EnvManager()
        self.addCleanup(self.env.close)

    def assert_succeeded(self, result):
        self.assertEqual(set(result), {"success", "duration_sec", "error_code"})
        self.assertTrue(result["success"], result)
        self.assertIsNone(result["error_code"])
        self.assertGreater(result["duration_sec"], 0.0)

    def position(self, body):
        return self.env.get_ground_truth_pose(body)["position"]

    def test_open_place_stack_close(self):
        skills = Primitives(self.env)
        initial_drawer = self.position("drawer")
        self.assert_succeeded(skills.open_drawer())
        self.assertLess(self.position("drawer")[1], initial_drawer[1] - 0.10)

        initial_red = self.position("red_cube")
        self.assert_succeeded(skills.pick_and_place("red_cube", "target_zone"))
        self.assertGreater(np.linalg.norm(self.position("red_cube") - initial_red), 0.07)
        np.testing.assert_allclose(self.position("red_cube")[:2], [0.015, -0.254], atol=0.025)

        self.assert_succeeded(skills.stack("blue_cube", "red_cube"))
        self.env.step(steps=250)
        separation = self.position("blue_cube") - self.position("red_cube")
        self.assertLess(np.linalg.norm(separation[:2]), 0.02)
        self.assertAlmostEqual(separation[2], 0.05, delta=0.005)

        self.assert_succeeded(skills.close_drawer())
        np.testing.assert_allclose(self.position("drawer"), initial_drawer, atol=0.005)
        self.assert_succeeded(skills.reset_home())
        self.assertAlmostEqual(self.position("blue_cube")[2] - self.position("red_cube")[2], 0.05, delta=0.005)

    def test_full_probability_grip_slip_drops_the_cube(self):
        injector = FaultInjector(FaultConfig(enabled=True, probability=1, kind="grip_slip"), seed=42)
        skills = Primitives(self.env, injector)
        for _ in range(2):
            self.env.reset()
            start = self.position("red_cube")
            result = skills.pick_and_place("red_cube", "target_zone")
            self.assertFalse(result["success"], result)
            self.assertEqual(result["error_code"], "GRIP_SLIP")
            self.assertAlmostEqual(self.position("red_cube")[2], start[2], delta=0.008)
            self.assertGreater(np.linalg.norm(self.position("red_cube")[:2] - [0.015, -0.254]), 0.04)

    def test_stack_from_extended_arm_pose(self):
        skills = Primitives(self.env)
        self.assert_succeeded(skills.open_drawer())
        self.assert_succeeded(skills.pick_and_place("red_cube", "target_zone"))
        self.assert_succeeded(skills.stack("green_cube", "red_cube"))
        self.assertTrue(skills.is_stacked("green_cube", "red_cube"))

    def test_stack_blue_after_drawer_moves_it(self):
        skills = Primitives(self.env)
        self.assert_succeeded(skills.open_drawer())
        self.assert_succeeded(skills.stack("blue_cube", "green_cube"))
        self.assertTrue(skills.is_stacked("blue_cube", "green_cube"))

    def test_stack_on_an_existing_stack(self):
        skills = Primitives(self.env)
        for base, middle, top in (
            ("red_cube", "blue_cube", "green_cube"),
            ("green_cube", "blue_cube", "red_cube"),
        ):
            with self.subTest(top=top):
                self.env.reset()
                self.assert_succeeded(skills.open_drawer())
                self.assert_succeeded(skills.pick_and_place(base, "target_zone"))
                self.assert_succeeded(skills.stack(middle, base))
                self.assert_succeeded(skills.stack(top, middle))
                self.assertTrue(skills.is_stacked(middle, base))
                self.assertTrue(skills.is_stacked(top, middle))

    def test_full_probability_place_offset_misses_the_center(self):
        injector = FaultInjector(FaultConfig(enabled=True, probability=1, kind="place_offset"), seed=16)
        skills = Primitives(self.env, injector)
        positions = []
        for _ in range(2):
            self.env.reset()
            injector.reseed(16)
            result = skills.pick_and_place("red_cube", "target_zone")
            self.assertFalse(result["success"], result)
            self.assertEqual(result["error_code"], "PLACE_OFFSET")
            positions.append(self.position("red_cube"))
        self.assertGreater(np.linalg.norm(positions[0][:2] - [0.015, -0.254]), 0.03)
        np.testing.assert_allclose(positions[0], positions[1], atol=0.0001)

    def test_expired_motion_does_not_step_the_scene(self):
        skills = Primitives(self.env)
        result = skills.open_drawer(timeout_sec=1e-9)
        self.assertFalse(result["success"])
        self.assertEqual(result["error_code"], "TIMEOUT")
        self.assertEqual(self.env.time, 0.0)

    def test_place_offset_next_to_drawer(self):
        injector = FaultInjector(FaultConfig(enabled=True, probability=1, kind="place_offset"), seed=11)
        skills = Primitives(self.env, injector)
        result = skills.stack("red_cube", "blue_cube")
        self.assertEqual(result["error_code"], "PLACE_OFFSET")
        self.assertFalse(skills.is_stacked("red_cube", "blue_cube"))
