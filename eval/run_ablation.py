"""Run independent live-model tabletop trials and aggregate the ablation results."""

from __future__ import annotations

import argparse
import csv
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from contextlib import contextmanager
from urllib.error import URLError
from urllib.request import ProxyHandler, Request, build_opener

import yaml

PROJECT = Path(__file__).resolve().parents[1]
if not __package__:
    sys.path.insert(0, str(PROJECT))

from eval.metrics import count_recovery, summarize
from eval.token_accounting import account_usage
from eval.video import make_demo

MODES = ("baseline_open_loop", "verify_rollback", "full_system")


def read_jsonl(path: Path) -> list[dict]:
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def write_json(path: Path, data) -> None:
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


class Bridge:
    def __init__(self, port: int, token: str) -> None:
        self.origin = f"http://127.0.0.1:{port}"
        self.token = token
        self.opener = build_opener(ProxyHandler({}))

    def request(self, path: str, data: dict | None = None, *, timeout: float = 5) -> dict:
        headers = {"Accept": "application/json"}
        if path == "/eval_state":
            headers["X-Eval-Token"] = self.token
        payload = None if data is None else json.dumps(data).encode()
        if payload is not None:
            headers["Content-Type"] = "application/json"
        with self.opener.open(Request(self.origin + path, payload, headers), timeout=timeout) as response:
            return json.load(response)


def stop(process: subprocess.Popen) -> None:
    if process.poll() is not None:
        return
    try:
        os.killpg(process.pid, signal.SIGTERM)
    except ProcessLookupError:
        return
    try:
        process.wait(timeout=6)
    except subprocess.TimeoutExpired:
        os.killpg(process.pid, signal.SIGKILL)
        process.wait()


@contextmanager
def start_bridge(directory: Path, video: bool):
    token = secrets.token_hex(24)
    env = {**os.environ, "MUJOCO_GL": "egl", "SIM_EVAL_TOKEN": token,
           "MUJOCO_TRIAL_DIR": str(directory), "MUJOCO_RECORD_VIDEO": "1" if video else "0"}
    env.pop("DEEPSEEK_API_KEY", None)
    with (directory / "bridge.log").open("w", encoding="utf-8") as log:
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            listener.listen()
            port = listener.getsockname()[1]
            process = subprocess.Popen(
                [sys.executable, "-m", "uvicorn", "sim_bridge.server:app", "--fd", str(listener.fileno()),
                 "--log-level", "warning"],
                cwd=PROJECT, env=env, stdout=log, stderr=subprocess.STDOUT,
                pass_fds=(listener.fileno(),), start_new_session=True,
            )
        bridge = Bridge(port, token)
        try:
            deadline = time.monotonic() + 12
            while True:
                if process.poll() is not None or time.monotonic() >= deadline:
                    raise RuntimeError("Trial Bridge failed to start")
                try:
                    bridge.request("/eval_state", timeout=0.6)
                    break
                except (OSError, URLError):
                    time.sleep(0.08)
            yield bridge
        finally:
            stop(process)


def find_node(explicit: str | None) -> str:
    nvm = Path.home() / ".nvm" / "versions" / "node"
    candidates = [explicit] if explicit else [shutil.which("node"), *sorted(nvm.glob("v*/bin/node"), reverse=True)]
    for candidate in filter(None, candidates):
        try:
            version = subprocess.check_output([candidate, "--version"], text=True).strip()
            current = tuple(map(int, version.removeprefix("v").split(".")[:2]))
            if current >= (24, 9):
                return str(candidate)
        except (OSError, ValueError, subprocess.CalledProcessError):
            continue
    raise RuntimeError("Select Node.js 24.9+ with --node or the PATH")


def plan_steps(text: str) -> list[dict]:
    stripped = re.sub(r"^\s*\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60\s*$", "", text)
    value = json.loads(stripped)
    steps = value.get("plan") if isinstance(value, dict) else None
    if not isinstance(steps, list) or not 3 <= len(steps) <= 5:
        raise ValueError("Open-loop plan must contain 3 to 5 steps")
    from sim_bridge.server import SKILL_ARGS, CUBES

    checked = []
    for step in steps:
        if not isinstance(step, dict) or set(step) != {"skill_name", "args", "timeout_sec"}:
            raise ValueError("Invalid open-loop action")
        skill, args, timeout = step["skill_name"], step["args"], step["timeout_sec"]
        if not isinstance(skill, str) or skill not in SKILL_ARGS or not isinstance(args, dict) or args.keys() != SKILL_ARGS[skill]:
            raise ValueError("Unknown skill or incorrect arguments")
        if any(args[key] not in CUBES for key in ("obj_name", "top_obj", "base_obj") if key in args):
            raise ValueError("Unknown cube")
        if "target_zone" in args and args["target_zone"] not in ("target_zone", "parking_zone"):
            raise ValueError("Unknown zone")
        if type(timeout) not in (int, float) or not 0 < timeout <= 15:
            raise ValueError("Invalid skill timeout")
        checked.append({"skill": skill, "args": args, "timeout_sec": timeout})
    return checked


def submitted_plan(events: list[dict]) -> list[dict]:
    calls = [event["callId"] for event in events
             if event.get("type") == "tool_call" and event.get("tool") == "submit_plan"]
    if len(calls) != 1:
        raise ValueError("Expected one structured open-loop submission")
    result = next((event for event in events if event.get("type") == "tool_result"
                   and event.get("callId") == calls[0] and event.get("status") == "completed"), None)
    if result is None:
        raise ValueError("Structured open-loop submission was rejected")
    return plan_steps(result["result"])


def task_succeeded(task: dict, skills: list[dict], state: dict) -> bool:
    objectives = iter(task["objectives"])
    pending = next(objectives, None)
    for event in skills:
        if event["achieved"] and event["objective"] == pending:
            pending = next(objectives, None)
    final = task["final"]
    return (
        pending is None
        and all(obj in state["placed_objects"] for obj in final.get("placed", []))
        and all(obj in state["parked_objects"] for obj in final.get("parked", []))
        and all(pair in state["stacks"] for pair in final.get("stacks", []))
        and all(state["checks"].get(check) is True for check in final.get("checks", []))
    )


def run_agent(node: str, mode: str, bridge: Bridge, task: dict, directory: Path, timeout: float) -> tuple[list[dict], str | None]:
    env = {
        **os.environ, "EMBODIED_MODE": mode, "MUJOCO_BRIDGE_URL": bridge.origin,
        "EMBODIED_DSH_HOME": str(directory / "dsh"),
        "EMBODIED_METRICS_PATH": str(directory / "model_calls.jsonl"),
        "EMBODIED_TASK_OBJECTIVES": json.dumps(task["objectives"]),
    }
    with (directory / "events.jsonl").open("w", encoding="utf-8") as stdout, (
        directory / "agent.log"
    ).open("w", encoding="utf-8") as stderr:
        process = subprocess.Popen(
            [node, "agent/run.mjs", "--json", task["instruction"]], cwd=PROJECT, env=env,
            stdout=stdout, stderr=stderr, start_new_session=True,
        )
        try:
            code = process.wait(timeout=timeout)
            error = None if code == 0 else f"AGENT_EXIT_{code}"
        except subprocess.TimeoutExpired:
            stop(process)
            error = "AGENT_TIMEOUT"
        finally:
            stop(process)
    events = read_jsonl(directory / "events.jsonl")
    return events, error


def run_trial(node, mode, task, seed, probability, directory, timeout) -> dict:
    directory.mkdir(parents=True)
    success, error, terminal = False, None, None
    try:
        with start_bridge(directory, mode == "full_system") as bridge:
            bridge.request("/reset", {
                "layout": task["layout"], "seed": seed,
                "faults": {"enabled": True, "probability": probability},
            })
            events, error = run_agent(node, mode, bridge, task, directory, timeout)
            terminal = next((event.get("task_outcome") for event in reversed(events)
                             if event.get("type") == "final"), None)
            if mode == "baseline_open_loop" and error is None:
                try:
                    plan = submitted_plan(events)
                except (ValueError, TypeError):
                    error = "INVALID_OPEN_LOOP_PLAN"
                else:
                    write_json(directory / "plan.json", plan)
                    for step in plan:
                        bridge.request("/exec_skill", step, timeout=step["timeout_sec"] + 2)
            source = bridge.request("/eval_state")
            success = task_succeeded(task, read_jsonl(directory / "skills.jsonl"), source)
            write_json(directory / "final_state.json", source)
    except (OSError, ValueError, RuntimeError) as caught:
        error = error or ("INFRASTRUCTURE_ERROR: " + str(caught))
    skills = read_jsonl(directory / "skills.jsonl")
    usage = account_usage(read_jsonl(directory / "model_calls.jsonl"))
    injected, recovered = count_recovery(skills)
    return {
        "mode": mode, "task_id": task["id"], "seed": seed, "success": success, "error": error,
        "agent_task_outcome": terminal,
        "faults_injected": injected, "faults_recovered": recovered,
        **usage,
        "directory": str(directory),
    }


def write_report(path: Path, results: list[dict], seeds: list[int], probability: float, clips: list[str]) -> None:
    def rate(value):
        return f"{value:.1f}%" if value is not None else "—"

    def seconds(value):
        return f"{value:.2f}" if value is not None else "—"

    lines = [
        "# MuJoCo 正式消融评测报告", "",
        f"共 {len(results)} 次真实模型试验。每个任务、每组 {len(seeds)} 次。",
        f"固定种子为 {', '.join(map(str, seeds))}。故障概率为 {probability:.0%}。", "",
        "| 对照组 | 任务成功 | 故障恢复 | 平均总 Token | 平均决策秒数 | 平均独立校验秒数 | Token 完整试验 |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    for row in summarize([dict(trial, task_id="ALL") for trial in results]):
        matched = [trial for trial in results if trial["mode"] == row["mode"]]
        computed = sum(trial["visual_checks"] for trial in matched)
        verify_seconds = sum(trial["verification_elapsed_sec"] for trial in matched) / computed if computed else None
        tokens = row["mean_total_tokens"]
        tokens_text = f"{tokens:,.0f}" if tokens is not None else "—"
        lines.append(f"| `{row['mode']}` | {row['task_successes']}/{row['trials']}"
                     f"（{rate(row['task_success_rate_pct'])}） | {row['faults_recovered']}/{row['faults_injected']}"
                     f"（{rate(row['anomaly_recovery_rate_pct'])}） | {tokens_text} |"
                     f" {seconds(row['mean_decision_latency_sec'])} | {seconds(verify_seconds)} |"
                     f" {row['token_complete_trials']}/{row['trials']} |")
    reported = sum(trial["reported_usage_responses"] for trial in results)
    expected = sum(trial["expected_usage_responses"] for trial in results)
    interrupted = sum(trial["interrupted_without_usage"] for trial in results)
    failed = sum(trial["failed_without_usage"] for trial in results)
    timeouts = sum(trial["error"] == "AGENT_TIMEOUT" for trial in results)
    invalid = sum(trial["error"] == "INVALID_OPEN_LOOP_PLAN" for trial in results)
    agent_errors = [trial for trial in results if (trial["error"] or "").startswith("AGENT_EXIT_")]
    complete = [trial for trial in results if trial["total_tokens"] is not None]
    lines += [
        "", "## 数据完整性", "",
        f"- 已完成或已收到供应商用量的模型响应计量覆盖为 **{reported}/{expected}**"
        f"（{rate(reported / expected * 100 if expected else None)}）。",
        f"- 中止且未报告用量的调用 {interrupted} 次，无用量的错误响应 {failed} 次。"
        "已完成响应的 Prompt 与 Completion Token 按请求累加。",
        f"- Token 计量完整的 {len(complete)} 次试验，共记录 Prompt "
        f"{sum(trial['input_tokens'] for trial in complete):,} Token 和 Completion "
        f"{sum(trial['output_tokens'] for trial in complete):,} Token。",
        f"- 试验级超时 {timeouts} 次，非法开环计划 {invalid} 次。",
        f"- Agent 非正常退出 {len(agent_errors)} 次，其中 {sum(trial['success'] for trial in agent_errors)} 次已达成物理目标。"
        "任务成功率按顺序完成的物理子目标与最终场景计分。",
        "- 平均决策耗时计入独立校验。故障恢复率按各组实际施加的故障计算。",
        "", "## 产物", "",
        "- [分任务 CSV](ablation_summary.csv)",
    ]
    for clip in clips:
        relative = os.path.relpath(clip, path.parent)
        lines.append(f"- [恢复录像 {Path(clip).stem}]({relative})")
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--trials", type=int, default=10, help="Trials per task and mode")
    parser.add_argument("--jobs", type=int, default=4, help="Concurrent isolated Bridge and agent pairs")
    parser.add_argument("--timeout-sec", type=float, default=360, help="Wall-clock limit per live agent")
    parser.add_argument("--node", help="Path to Node.js 24.9+")
    parser.add_argument("--task", choices=("T1", "T2", "T3"), action="append")
    parser.add_argument("--mode", choices=MODES, action="append")
    args = parser.parse_args()
    manifest = yaml.safe_load((PROJECT / "eval" / "tasks.yaml").read_text(encoding="utf-8"))
    if not 1 <= args.trials <= len(manifest["seeds"]) or args.jobs < 1 or not 0 < args.timeout_sec < float("inf"):
        parser.error("Select a valid trial count, positive concurrency and positive finite timeout")
    if not os.environ.get("DEEPSEEK_API_KEY", "").strip():
        parser.error("Export DEEPSEEK_API_KEY for the live evaluation")
    node = find_node(args.node)
    outputs = PROJECT / "outputs"
    runs = outputs / "ablation_runs"
    runs.mkdir(parents=True, exist_ok=True)
    run = Path(tempfile.mkdtemp(prefix="run-", dir=runs))
    print(f"Trial artifacts: {run}", flush=True)
    tasks = [task for task in manifest["tasks"] if not args.task or task["id"] in args.task]
    modes = [mode for mode in MODES if not args.mode or mode in args.mode]
    seeds = manifest["seeds"][:args.trials]
    full_matrix = len(tasks) == 3 and len(modes) == len(MODES)
    results = []
    with ThreadPoolExecutor(max_workers=args.jobs) as pool:
        futures = [
            pool.submit(run_trial, node, mode, task, seed, manifest["fault_probability"],
                        run / f"{mode}-{task['id']}-{seed}", args.timeout_sec)
            for seed in seeds for task in tasks for mode in modes
        ]
        with (run / "trials.jsonl").open("w", encoding="utf-8") as log:
            for future in as_completed(futures):
                trial = future.result()
                results.append(trial)
                log.write(json.dumps(trial, ensure_ascii=False) + "\n")
                log.flush()
                print(f"{len(results)}/{len(futures)} {trial['mode']} {trial['task_id']} seed={trial['seed']} "
                      f"success={trial['success']} faults={trial['faults_recovered']}/{trial['faults_injected']}"
                      + (f" {trial['error']}" if trial["error"] else ""), flush=True)
    results.sort(key=lambda item: (MODES.index(item["mode"]), item["task_id"], seeds.index(item["seed"])))
    rows = summarize(results)
    snapshot = run / "ablation_summary.csv"
    with snapshot.open("w", newline="", encoding="utf-8") as output:
        writer = csv.DictWriter(output, fieldnames=list(rows[0]))
        writer.writeheader()
        writer.writerows(rows)
    if full_matrix:
        shutil.copyfile(snapshot, outputs / "ablation_summary.csv")
    clips = []
    for trial in results:
        if trial["mode"] != "full_system" or not trial["faults_recovered"]:
            continue
        destination = outputs / "demos" / f"{run.name}-{trial['task_id']}-seed{trial['seed']}.mp4"
        if make_demo(trial, destination):
            clips.append(str(destination))
            if len(clips) == 2:
                break
    write_json(run / "manifest.json", {
        "trials_per_cell": args.trials, "seeds": seeds, "fault_probability": manifest["fault_probability"],
        "tasks": [task["id"] for task in tasks], "modes": modes,
        "summary_csv": str(snapshot), "demos": clips,
    })
    report = run / "ablation_report.md"
    write_report(report, results, seeds, manifest["fault_probability"], clips)
    if full_matrix:
        write_report(outputs / report.name, results, seeds, manifest["fault_probability"], clips)
    print(f"Summary: {outputs / 'ablation_summary.csv' if full_matrix else snapshot}", flush=True)
    print(f"Report: {outputs / report.name if full_matrix else report}", flush=True)
    for clip in clips:
        print(f"Demo: {clip}", flush=True)
    if not clips:
        print("No full-system trial recorded a visually verified recovery for a demo.", file=sys.stderr)
    failed_infrastructure = any((trial["error"] or "").startswith("INFRASTRUCTURE_ERROR") for trial in results)
    incomplete_tokens = any(trial["total_tokens"] is None for trial in results)
    return int(failed_infrastructure or (full_matrix and not clips) or incomplete_tokens
               or any(trial["decision_count"] == 0 for trial in results))


if __name__ == "__main__":
    sys.exit(main())
