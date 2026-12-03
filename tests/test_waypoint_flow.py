import unittest

import numpy as np

from sim_bridge.openarm_waypoints import Grip, Move
from sim_bridge.waypoint_flow import HORIZON, WaypointFlow


class WaypointFlowTest(unittest.TestCase):
    def test_same_state_different_targets_change_the_action_chunk(self):
        policy = WaypointFlow.fit()
        state = np.zeros(16)
        first = np.r_[np.full(14, .24), 1., 0.]
        second = np.r_[np.full(14, -.19), 0., 1.]
        a = policy.sample(state, first)
        b = policy.sample(state, second)
        self.assertEqual(a.shape, (50, 16))
        self.assertTrue(np.isfinite(a).all())
        self.assertGreater(np.linalg.norm(a[24] - b[24]), .5)
        np.testing.assert_allclose(a[-1], first, atol=1e-6)
        np.testing.assert_allclose(b[-1], second, atol=1e-6)

    def test_pi_prior_shapes_only_the_moving_arm_and_preserves_endpoint(self):
        policy = WaypointFlow.fit()
        state = np.zeros(16)
        target = state.copy()
        target[:7] = .2
        prior = np.tile(np.sin(np.linspace(0, np.pi, HORIZON))[:, None], (1, 16))
        anchored = policy.sample(state, target, prior=prior, moving_arm="left")
        base = policy.sample(state, target)
        self.assertGreater(np.max(np.abs(anchored[:30, :7] - base[:30, :7])), .001)
        np.testing.assert_allclose(anchored[-1], target, atol=1e-6)
        np.testing.assert_allclose(anchored[:, 7:], base[:, 7:], atol=1e-6)


class WaypointContractTest(unittest.TestCase):
    def test_gripper_accepts_only_integer_open_or_close(self):
        self.assertEqual(Grip(revision=1, arm="right", opening=0).opening, 0)
        for invalid in (True, 1.0, -1, 2):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                Grip(revision=1, arm="right", opening=invalid)

    def test_motion_rejects_nonfinite_or_extra_fields(self):
        valid = dict(revision=1, arm="left", x=.30, y=.12, z=.44, orientation="keep")
        with self.assertRaises(ValueError):
            Move(**{**valid, "z": float("nan")})
        with self.assertRaises(ValueError):
            Move(**valid, joints=[0.] * 7)
