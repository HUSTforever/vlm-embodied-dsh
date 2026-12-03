"""Fold provider-reported usage snapshots without charging unreported tokens."""


def account_usage(rows: list[dict]) -> dict:
    requests: dict[str, dict] = {}
    for index, row in enumerate(rows):
        # Pre-journal runs emitted one complete row per request.
        request = requests.setdefault(row.get("request_id", f"legacy-{index}"), {})
        request.update({key: value for key, value in row.items() if value is not None})

    completed = {"stop", "tool-calls", "max-tokens"}
    metered = []
    missing = interrupted = failed = 0
    for request in requests.values():
        outcomes = request.get("outcome", "incomplete")
        fields = ("tokens", "input_tokens", "output_tokens")
        if all(type(request.get(key)) is int and request[key] >= 0 for key in fields):
            metered.append(request)
        elif outcomes in completed:
            missing += 1
        elif outcomes == "error":
            failed += 1
        else:
            interrupted += 1

    known = bool(metered) and missing == 0
    return {
        "model_calls": len(requests),
        "decision_count": sum(r.get("purpose") == "planning" for r in requests.values()),
        "visual_checks": sum(r.get("purpose") == "embodied-verification" for r in requests.values()),
        "decision_elapsed_sec": sum(r.get("elapsed_sec", 0) for r in requests.values()),
        "verification_elapsed_sec": sum(r.get("elapsed_sec", 0) for r in requests.values()
                                        if r.get("purpose") == "embodied-verification"),
        "total_tokens": sum(r["tokens"] for r in metered) if known else None,
        "input_tokens": sum(r["input_tokens"] for r in metered) if known else None,
        "output_tokens": sum(r["output_tokens"] for r in metered) if known else None,
        "reported_usage_responses": len(metered),
        "expected_usage_responses": len(metered) + missing,
        "missing_completed_responses": missing,
        "interrupted_without_usage": interrupted,
        "failed_without_usage": failed,
    }
