"""Dependency-free statistics for fault-recovery ablation runs."""


def count_recovery(events):
    """Return ``(injected, recovered)`` for a time-ordered event list.

    Each event has ``objective``, ``fault`` and ``achieved`` fields.  A
    non-null fault adds one injected fault for its objective.  An achieved
    event consumes every still-pending fault for the *same* objective;
    achievements of other objectives are irrelevant.  A fault and an
    achievement on the same event therefore count as an immediate recovery.
    """
    injected = 0
    recovered = 0
    pending = {}

    for event in events:
        objective = event["objective"]

        if event["fault"] is not None:
            injected += 1
            pending[objective] = pending.get(objective, 0) + 1

        if event["achieved"]:
            recovered += pending.get(objective, 0)
            pending[objective] = 0

    return injected, recovered


def _percentage(numerator, denominator):
    """Return a percentage, or ``None`` when the denominator is zero."""
    if not denominator:
        return None
    return numerator / denominator * 100.0


def summarize(trials):
    """Aggregate trials by ``(mode, task_id)`` in first-seen order.

    The output dictionaries always use the following field order::

        mode, task_id, trials, task_successes, task_success_rate_pct,
        faults_injected, faults_recovered, anomaly_recovery_rate_pct,
        mean_total_tokens, token_complete_trials,
        mean_decision_latency_sec, decision_count

    Percentages are in percent units.  A metric with no denominator, no
    complete token sample, or no recorded decision returns ``None``.
    Missing token counts are excluded rather than treated as zero.
    """
    groups = {}
    for trial in trials:
        key = (trial["mode"], trial["task_id"])
        groups.setdefault(key, []).append(trial)

    summary = []
    for (mode, task_id), group in groups.items():
        trial_count = len(group)
        task_successes = sum(1 for trial in group if trial["success"])
        faults_injected = sum(trial["faults_injected"] for trial in group)
        faults_recovered = sum(trial["faults_recovered"] for trial in group)

        token_values = [
            trial["total_tokens"]
            for trial in group
            if trial["total_tokens"] is not None
        ]
        mean_total_tokens = (
            sum(token_values) / len(token_values) if token_values else None
        )

        total_elapsed = sum(trial["decision_elapsed_sec"] for trial in group)
        decision_count = sum(trial["decision_count"] for trial in group)
        mean_decision_latency_sec = (
            total_elapsed / decision_count if decision_count else None
        )

        summary.append({
            "mode": mode,
            "task_id": task_id,
            "trials": trial_count,
            "task_successes": task_successes,
            "task_success_rate_pct": _percentage(task_successes, trial_count),
            "faults_injected": faults_injected,
            "faults_recovered": faults_recovered,
            "anomaly_recovery_rate_pct": _percentage(
                faults_recovered, faults_injected
            ),
            "mean_total_tokens": mean_total_tokens,
            "token_complete_trials": len(token_values),
            "mean_decision_latency_sec": mean_decision_latency_sec,
            "decision_count": decision_count,
        })

    return summary
