import unittest
from unittest.mock import Mock

from sim_bridge.openarm_waypoints import CleanMove, World, select_clean_estimate


def estimate(pixels, revision, xy):
    return {"visible_pixels": pixels, "anchor_revision": revision,
            "xy_m": xy, "pixel_uv": [268, 236], "source": "current_rgb"}


class CleanWaypointTest(unittest.TestCase):
    def test_red_estimate_keeps_last_clear_xy_when_its_mask_is_half_occluded(self):
        clear = estimate(1741, 2, [.2824, -.099])
        occluded = estimate(853, 4, [.2915, -.0848])
        result = select_clean_estimate(clear, occluded)
        self.assertEqual(result["xy_m"], clear["xy_m"])
        self.assertEqual(result["anchor_revision"], 2)
        self.assertEqual(result["source"], "last_clear_rgb")
        recovered = estimate(1700, 6, [.288, -.102])
        self.assertEqual(select_clean_estimate(result, recovered), recovered)
        self.assertIsNone(select_clean_estimate(None, occluded))

    def test_combined_move_closes_only_after_arrival(self):
        action = CleanMove(revision=2, arm="right", x=.28, y=-.095, z=.34,
                           orientation="down", yaw_deg=90., gripper=0)
        world = World.__new__(World)
        world.env = Mock(config={"table_height": .30})
        world.guard = Mock(return_value=None)
        world.move = Mock(return_value={"success": False, "chunk_count": 2,
                                        "pi05_calls": 2, "error_code": "WAYPOINT_NOT_REACHED"})
        world.set_opening = Mock(return_value={"success": True, "chunk_count": 1, "pi05_calls": 0})
        world.clean_receipt = Mock(side_effect=lambda result, arm: result)

        rejected = world.clean_move(action)
        self.assertFalse(rejected["success"])
        self.assertFalse(rejected["gripper_attempted"])
        world.set_opening.assert_not_called()

        world.move.return_value = {"success": True, "chunk_count": 2, "pi05_calls": 2,
                                   "position_error_m": .003}
        accepted = world.clean_move(action)
        world.set_opening.assert_called_once_with("right", 0)
        self.assertTrue(accepted["pose_reached"])
        self.assertTrue(accepted["gripper_attempted"])
        self.assertEqual(accepted["chunk_count"], 3)
        self.assertEqual(accepted["pi05_calls"], 2)
