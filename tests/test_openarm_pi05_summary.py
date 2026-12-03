import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest

from sim_bridge.openarm_pi05 import TCP_LINE, joint_evaluator_source, read_result


EXPECTED_SEED = 76000
EXPECTED_STATE_DIM = 16
EXPECTED_ACTION_DIM = 16


def make_summary(
    *,
    seed=EXPECTED_SEED,
    state_dim=EXPECTED_STATE_DIM,
    action_dim=EXPECTED_ACTION_DIM,
    responses=2,
):
    return {
        "model_results": True,
        "expert_fallback": False,
        "source": "simulation",
        "requested_episodes": 1,
        "attempts": 1,
        "seed": seed,
        "successes": 1,
        "feature_contract": {
            "format": "pi05-openarm-dual-pick-v1",
            "state_dim": state_dim,
            "action_dim": action_dim,
        },
        "episodes": [
            {
                "seed": seed,
                "steps": 50,
                "duration_sim_s": 1.0,
                "success": True,
                "time_out": False,
                "terminated": True,
                "responses": responses,
                "left_blue_lifted": True,
                "right_red_lifted": True,
                "cube_xyz": [13, 13, 13],
            }
        ],
    }


def read_from_output_dir(summary, *, seed=EXPECTED_SEED, error_payload=None):
    with tempfile.TemporaryDirectory() as tmp:
        output_dir = Path(tmp)
        (output_dir / "summary.json").write_text(
            json.dumps(summary), encoding="utf-8"
        )
        if error_payload is not None:
            (output_dir / "error.json").write_text(
                json.dumps(error_payload), encoding="utf-8"
            )
        return read_result(output_dir, seed=seed)


def iter_keys(value):
    if isinstance(value, dict):
        for key, child in value.items():
            yield key
            yield from iter_keys(child)
    elif isinstance(value, (list, tuple)):
        for child in value:
            yield from iter_keys(child)


def contains_sequence(value, target):
    if isinstance(value, (list, tuple)):
        if list(value) == target:
            return True
        return any(contains_sequence(item, target) for item in value)
    if isinstance(value, dict):
        return any(contains_sequence(item, target) for item in value.values())
    return False


class ReadResultSuccessTest(unittest.TestCase):
    def test_successful_summary_is_reduced_to_scalar_result(self):
        result = read_from_output_dir(make_summary())

        self.assertIsInstance(result, dict)
        self.assertIs(result["success"], True)
        self.assertEqual(result["reason"], "success")
        self.assertEqual(result["steps"], 50)
        self.assertEqual(result["duration_sim_s"], 1.0)
        self.assertEqual(result["policy_responses"], 2)
        self.assertIs(result["left_blue_lifted"], True)
        self.assertIs(result["right_red_lifted"], True)

        self.assertNotIn("episodes", result)
        self.assertNotIn("cube_xyz", set(iter_keys(result)))
        self.assertFalse(
            contains_sequence(result, [13, 13, 13]),
            "raw cube coordinates must not leak into the result",
        )


class ReadResultErrorTest(unittest.TestCase):
    def test_simulator_error_json_raises_value_error(self):
        error_payload = {
            "success": False,
            "reason": "simulator_error",
            "error": "simulator_failure",
            "message": "physics backend crashed",
        }

        with self.assertRaises(ValueError):
            read_from_output_dir(make_summary(), error_payload=error_payload)

    def test_checkpoint_contract_dimension_mismatch_raises_value_error(self):
        for field, invalid_dim in (
            ("state_dim", EXPECTED_STATE_DIM + 1),
            ("action_dim", EXPECTED_ACTION_DIM + 1),
        ):
            with self.subTest(field=field):
                summary = make_summary(**{field: invalid_dim})
                with self.assertRaises(ValueError):
                    read_from_output_dir(summary)

    def test_missing_policy_responses_raises_value_error(self):
        summary = make_summary(responses=0)
        with self.assertRaises(ValueError):
            read_from_output_dir(summary)

    def test_seed_mismatch_raises_value_error(self):
        with self.assertRaises(ValueError):
            read_from_output_dir(make_summary(), seed=EXPECTED_SEED + 1)

    def test_completed_timeout_retains_observed_lift_flags(self):
        summary = make_summary()
        summary["successes"] = 0
        summary["episodes"][0].update(
            success=False, time_out=True, terminated=False, right_red_lifted=False,
        )
        result = read_from_output_dir(summary)
        self.assertEqual(result["reason"], "sim_time_limit")
        self.assertFalse(result["success"])
        self.assertTrue(result["left_blue_lifted"])
        self.assertFalse(result["right_red_lifted"])
        self.assertEqual(result["policy_responses"], 2)


class EvaluatorCompatibilityTest(unittest.TestCase):
    def test_tcp_bookkeeping_runs_only_in_tcp_mode(self):
        source = "if True:\n" + TCP_LINE
        fixed = joint_evaluator_source(source)
        self.assertEqual(joint_evaluator_source(fixed), fixed)
        exec(fixed, {"args": SimpleNamespace(tcp_actions=False)})

    def test_unrecognized_source_is_rejected(self):
        with self.assertRaises(ValueError):
            joint_evaluator_source("# no recognized TCP bookkeeping")


if __name__ == "__main__":
    unittest.main()
