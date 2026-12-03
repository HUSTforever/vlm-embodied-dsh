import unittest

from eval.metrics import count_recovery, summarize


SUMMARY_FIELDS = [
    "mode",
    "task_id",
    "trials",
    "task_successes",
    "task_success_rate_pct",
    "faults_injected",
    "faults_recovered",
    "anomaly_recovery_rate_pct",
    "mean_total_tokens",
    "token_complete_trials",
    "mean_decision_latency_sec",
    "decision_count",
]


def trial(
    mode,
    task_id,
    *,
    success=False,
    faults_injected=0,
    faults_recovered=0,
    total_tokens=None,
    decision_elapsed_sec=0.0,
    decision_count=0,
):
    return {
        "mode": mode,
        "task_id": task_id,
        "success": success,
        "faults_injected": faults_injected,
        "faults_recovered": faults_recovered,
        "total_tokens": total_tokens,
        "decision_elapsed_sec": decision_elapsed_sec,
        "decision_count": decision_count,
    }


class CountRecoveryTest(unittest.TestCase):
    def test_other_objective_and_underlying_success_do_not_recover(self):
        events = [
            {
                "objective": "place_red",
                "fault": "grip_slip",
                "achieved": False,
                "success": True,
            },
            {
                "objective": "place_red",
                "fault": None,
                "achieved": False,
                "success": True,
            },
            {
                "objective": "open_drawer",
                "fault": None,
                "achieved": True,
                "success": True,
            },
        ]

        self.assertEqual(count_recovery(events), (1, 0))

    def test_faults_are_paired_only_with_the_same_objective(self):
        events = [
            {"objective": "place_red", "fault": "grip_slip", "achieved": False},
            {"objective": "open_drawer", "fault": "drawer_jam", "achieved": False},
            {"objective": "place_red", "fault": "place_offset", "achieved": False},
            {"objective": "place_red", "fault": None, "achieved": True},
            {"objective": "open_drawer", "fault": None, "achieved": False},
            {"objective": "place_red", "fault": None, "achieved": True},
            {"objective": "open_drawer", "fault": None, "achieved": True},
            {"objective": "open_drawer", "fault": None, "achieved": True},
        ]

        self.assertEqual(count_recovery(events), (3, 3))

    def test_fault_and_achievement_on_one_event_recover_immediately(self):
        events = [
            {"objective": "place_red", "fault": "grip_slip", "achieved": False},
            {"objective": "place_red", "fault": "place_offset", "achieved": True},
            {"objective": "place_red", "fault": None, "achieved": True},
        ]

        self.assertEqual(count_recovery(events), (2, 2))

    def test_empty_events(self):
        self.assertEqual(count_recovery([]), (0, 0))


class SummarizeTest(unittest.TestCase):
    def test_groups_follow_input_order_with_fixed_field_order(self):
        trials = [
            trial(
                "baseline",
                "place",
                success=True,
                total_tokens=100,
                decision_elapsed_sec=2.0,
                decision_count=2,
            ),
            trial(
                "recovery",
                "place",
                faults_injected=4,
                faults_recovered=3,
                total_tokens=300,
                decision_elapsed_sec=9.0,
                decision_count=3,
            ),
            trial(
                "baseline",
                "place",
                faults_injected=2,
                faults_recovered=1,
                decision_elapsed_sec=4.0,
                decision_count=1,
            ),
            trial(
                "recovery",
                "place",
                success=True,
                total_tokens=500,
                decision_elapsed_sec=3.0,
                decision_count=4,
            ),
            trial(
                "baseline",
                "drawer",
                success=True,
                decision_elapsed_sec=1.0,
                decision_count=0,
            ),
        ]

        result = summarize(trials)

        self.assertEqual(
            [(row["mode"], row["task_id"]) for row in result],
            [
                ("baseline", "place"),
                ("recovery", "place"),
                ("baseline", "drawer"),
            ],
        )
        for row in result:
            self.assertEqual(list(row), SUMMARY_FIELDS)

        baseline_place, recovery_place, baseline_drawer = result

        self.assertEqual(baseline_place["trials"], 2)
        self.assertEqual(baseline_place["task_successes"], 1)
        self.assertEqual(baseline_place["task_success_rate_pct"], 50.0)
        self.assertEqual(baseline_place["faults_injected"], 2)
        self.assertEqual(baseline_place["faults_recovered"], 1)
        self.assertEqual(baseline_place["anomaly_recovery_rate_pct"], 50.0)
        self.assertEqual(baseline_place["mean_total_tokens"], 100.0)
        self.assertEqual(baseline_place["token_complete_trials"], 1)
        self.assertEqual(baseline_place["mean_decision_latency_sec"], 2.0)
        self.assertEqual(baseline_place["decision_count"], 3)

        self.assertEqual(recovery_place["trials"], 2)
        self.assertEqual(recovery_place["task_successes"], 1)
        self.assertEqual(recovery_place["task_success_rate_pct"], 50.0)
        self.assertEqual(recovery_place["faults_injected"], 4)
        self.assertEqual(recovery_place["faults_recovered"], 3)
        self.assertEqual(recovery_place["anomaly_recovery_rate_pct"], 75.0)
        self.assertEqual(recovery_place["mean_total_tokens"], 400.0)
        self.assertEqual(recovery_place["token_complete_trials"], 2)
        self.assertAlmostEqual(
            recovery_place["mean_decision_latency_sec"], 12.0 / 7.0
        )
        self.assertEqual(recovery_place["decision_count"], 7)

        self.assertEqual(baseline_drawer["trials"], 1)
        self.assertEqual(baseline_drawer["task_successes"], 1)
        self.assertEqual(baseline_drawer["task_success_rate_pct"], 100.0)
        self.assertEqual(baseline_drawer["faults_injected"], 0)
        self.assertEqual(baseline_drawer["faults_recovered"], 0)
        self.assertIsNone(baseline_drawer["anomaly_recovery_rate_pct"])
        self.assertIsNone(baseline_drawer["mean_total_tokens"])
        self.assertEqual(baseline_drawer["token_complete_trials"], 0)
        self.assertIsNone(baseline_drawer["mean_decision_latency_sec"])
        self.assertEqual(baseline_drawer["decision_count"], 0)

    def test_missing_tokens_are_excluded_and_zero_tokens_are_complete(self):
        trials = [
            trial("m", "t", total_tokens=None),
            trial("m", "t", total_tokens=0),
            trial("m", "t", total_tokens=100),
        ]

        result = summarize(trials)

        self.assertEqual(result[0]["mean_total_tokens"], 50.0)
        self.assertEqual(result[0]["token_complete_trials"], 2)

    def test_all_missing_tokens_return_none(self):
        result = summarize([trial("m", "t"), trial("m", "t")])

        self.assertIsNone(result[0]["mean_total_tokens"])
        self.assertEqual(result[0]["token_complete_trials"], 0)

    def test_latency_uses_decision_weighted_average(self):
        trials = [
            trial("m", "t", decision_elapsed_sec=10.0, decision_count=1),
            trial("m", "t", decision_elapsed_sec=1.0, decision_count=9),
        ]

        result = summarize(trials)

        self.assertEqual(result[0]["decision_count"], 10)
        self.assertEqual(result[0]["mean_decision_latency_sec"], 1.1)

    def test_zero_denominators_return_none(self):
        result = summarize([trial("m", "t")])

        self.assertIsNone(result[0]["anomaly_recovery_rate_pct"])
        self.assertIsNone(result[0]["mean_total_tokens"])
        self.assertIsNone(result[0]["mean_decision_latency_sec"])

    def test_empty_trials_return_empty_summary(self):
        self.assertEqual(summarize([]), [])


if __name__ == "__main__":
    unittest.main()
