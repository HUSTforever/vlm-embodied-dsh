import unittest

from eval.token_accounting import account_usage

P, V = "planning", "embodied-verification"


def end(rid, outcome, purpose=P):
    return {"request_id": rid, "phase": "end", "purpose": purpose,
            "outcome": outcome, "elapsed_sec": 1.0}


def usage(rid, purpose, input_tokens, output_tokens):
    return {"request_id": rid, "phase": "usage", "purpose": purpose,
            "input_tokens": input_tokens, "output_tokens": output_tokens,
            "tokens": input_tokens + output_tokens}


class TokenAccountingTests(unittest.TestCase):
    def check(self, result, totals, responses, interrupted, missing):
        total_keys = ("total_tokens", "input_tokens", "output_tokens")
        count_keys = ("reported_usage_responses", "expected_usage_responses")
        self.assertEqual(tuple(result[k] for k in total_keys), totals)
        self.assertEqual(tuple(result[k] for k in count_keys), responses)
        self.assertEqual(result["interrupted_without_usage"], interrupted)
        self.assertEqual(result["missing_completed_responses"], missing)

    def test_duplicate_usage_is_last_snapshot_and_requests_are_independent(self):
        rows = [
            {"request_id": "r1", "phase": "start", "purpose": P},
            usage("r1", P, 100, 20),
            usage("r1", P, 150, 30),  # Last cumulative snapshot, not 120 + 150.
            end("r1", "stop"),
            usage("r2", P, 40, 10),  # Same purpose, still a separate response.
            end("r2", "stop"),
        ]
        result = account_usage(rows)
        self.check(result, (230, 190, 40), (2, 2), 0, 0)

    def test_interrupted_without_usage_does_not_discard_finished_tokens(self):
        rows = [
            usage("done", V, 100, 20),
            end("done", "stop", V),
            end("req-abort", "aborted", V),
            end("req-incomplete", "incomplete", P),
        ]
        result = account_usage(rows)
        self.check(result, (120, 100, 20), (1, 1), 2, 0)

    def test_completed_response_without_usage_nulls_totals_and_is_missing(self):
        rows = [
            usage("metered", P, 80, 20),
            end("metered", "stop"),
            end("missing", "stop"),
        ]
        result = account_usage(rows)
        self.check(result, (None, None, None), (1, 2), 0, 1)

    def test_usage_without_end_retains_provider_tokens(self):
        rows = [
            {"request_id": "cut-off", "phase": "start", "purpose": V},
            usage("cut-off", V, 70, 30),
            # No end row: the vendor usage is still billable.
        ]
        result = account_usage(rows)
        self.check(result, (100, 70, 30), (1, 1), 0, 0)


if __name__ == "__main__":
    unittest.main()
