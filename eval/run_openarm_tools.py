"""Measure the same OpenArm tools through Python and an autonomous DSH agent."""

from __future__ import annotations

import argparse
import json
import os
import signal
import statistics
import subprocess
import time
from collections import Counter
from contextlib import suppress
from pathlib import Path

from openarm_tools import OpenArmTools, ToolTransportError
from openarm_tools.cli import report_payload
from openarm_tools.client import DEFAULT_URL

SEEDS = (3, 7, 8, 11, 17, 19, 23, 29, 31, 37)
TASK = "观察当前和历史照片，用右手夹起红块、左手夹起蓝块并同时保持。用物理保持核验确认完成。"
PROJECT = Path(__file__).resolve().parents[1]


class ToolRejected(Exception):
    pass


def write_json(path: Path, value) -> None:
    path.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def physical_hold(state) -> bool:
    return state["hold_steps"] >= 15 and all(
        state["arms"][arm]["lifted"] and state["arms"][arm]["bilateral_contact"]
        for arm in ("left", "right")
    )


def sdk_episode(tools: OpenArmTools, folder: Path) -> dict:
    counts = Counter()
    with (folder / "tool-calls.jsonl").open("w", encoding="utf-8") as log:
        def call(name, **args):
            counts[name] += 1
            reply = getattr(tools, name)(**args)
            log.write(json.dumps({"tool": name, "args": args, "receipt": report_payload(reply)}) + "\n")
            if reply.get("success") is False:
                raise ToolRejected(f"{name}: {reply['error_code']}")
            return reply

        try:
            reply = call("capture_scene")
            for arm, color, yaw in (("right", "red", 90), ("left", "blue", -90)):
                selected = reply["rgb_targets"].get(color)
                if selected is None:
                    raise ToolRejected(f"{color}: no tabletop RGB target")
                table = reply["state"]["table_z"]
                x, y, z = reply["state"]["arms"][arm]["tcp_m"]
                reply = call("move", revision=reply["state"]["revision"], arm=arm, x=x, y=y, z=z + .09)
                x, y = selected["xy_m"]
                target = dict(arm=arm, x=x, y=y, orientation="down", yaw_deg=yaw)
                reply = call("move", revision=reply["state"]["revision"], z=table + .14, **target)
                reply = call("move", revision=reply["state"]["revision"], z=table + .04, gripper=0, **target)
                reply = call("move", revision=reply["state"]["revision"], z=table + .14, **target)
            reply = call("hold", revision=reply["state"]["revision"])
            finish = call("finish", revision=reply["state"]["revision"])
        except (ToolRejected, ToolTransportError) as error:
            return {"tool_calls": dict(counts), "finish_verified": False, "error": str(error)}
    return {"tool_calls": dict(counts), "finish_verified": finish.get("verified") is True}


def read_events(path: Path) -> list[dict]:
    events = []
    for line in path.read_text(encoding="utf-8").splitlines():
        if line.startswith("{"):
            try:
                events.append(json.loads(line))
            except json.JSONDecodeError:
                continue
    return events


def terminate_agent(process: subprocess.Popen) -> int:
    with suppress(ProcessLookupError):
        os.killpg(process.pid, signal.SIGTERM)
    try:
        return process.wait(timeout=5)
    except subprocess.TimeoutExpired:
        with suppress(ProcessLookupError):
            os.killpg(process.pid, signal.SIGKILL)
        return process.wait()


def dsh_episode(tools: OpenArmTools, folder: Path, node: str, timeout_sec: float) -> dict:
    output = folder / "agent.jsonl"
    with output.open("w", encoding="utf-8") as stdout, (folder / "stderr.log").open("w", encoding="utf-8") as stderr:
        process = subprocess.Popen([node, "agent/run-biarm.mjs", "--json", TASK], cwd=PROJECT,
                                   env={**os.environ, "BIARM_BACKEND": "openarm-tools",
                                        "BIARM_BRIDGE_URL": tools.url, "BIARM_DSH_HOME": str(folder / "dsh-home")},
                                   stdout=stdout, stderr=stderr, start_new_session=True)
        timed_out = False
        try:
            exit_code = process.wait(timeout=timeout_sec)
        except subprocess.TimeoutExpired:
            timed_out = True
            exit_code = terminate_agent(process)
        except KeyboardInterrupt:
            terminate_agent(process)
            raise

    events = read_events(output)
    calls = {event["callId"]: event["tool"] for event in events if event["type"] == "tool_call"}
    finished = any(
        event["type"] == "tool_result" and event["status"] == "completed"
        and calls.get(event["callId"]) == "finish" and json.loads(event["result"]).get("verified") is True
        for event in events
    )
    terminal = next((event.get("reason") or {} for event in reversed(events) if event["type"] == "final"), {})
    steps = [event for event in events if event["type"] == "status" and event["phase"] == "step_end"]
    usage = [event["usage"]["totalTokens"] for event in steps if event.get("usage", {}).get("totalTokens") is not None]
    return {
        "tool_calls": dict(Counter(calls.values())), "decision_steps": len(steps),
        "model_tokens": sum(usage), "steps_with_usage": len(usage), "agent_exit": exit_code,
        "finish_verified": finished and exit_code == 0 and terminal.get("kind") == "completed",
        "termination": terminal.get("kind"), "timed_out": timed_out,
    }


def run_trial(tools: OpenArmTools, mode: str, seed: int, folder: Path, args) -> dict:
    folder.mkdir(parents=True)
    started = time.monotonic()
    row = {"mode": mode, "seed": seed, "physical_hold": False, "success": False, "finish_verified": False}
    phase = "reset"
    try:
        initial = tools.reset(seed=seed)
        write_json(folder / "reset.json", initial)
        row["policy"] = initial["policy"]
        started = time.monotonic()
        phase = "episode"
        row.update(sdk_episode(tools, folder) if mode == "sdk" else dsh_episode(tools, folder, args.node, args.timeout_sec))
        row["wall_sec"] = time.monotonic() - started
        phase = "final_capture"
        final = tools.capture_scene()
        write_json(folder / "final.json", report_payload(final, folder / "images"))
        state = final["state"]
        held = physical_hold(state)
        row.update(physical_hold=held, success=row["finish_verified"] and held, hold_steps=state["hold_steps"],
                   sim_steps=state["step"], collision=state["fault"] == "COLLISION")
    except (OSError, ToolTransportError) as error:
        row.update(error_phase=phase, error=str(error))
        row.setdefault("wall_sec", time.monotonic() - started)
    write_json(folder / "trial.json", row)
    return row


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mode", choices=("sdk", "dsh", "both"), default="sdk")
    parser.add_argument("--seeds", nargs="+", type=int, default=SEEDS)
    parser.add_argument("--url", default=DEFAULT_URL)
    parser.add_argument("--node", default="node", help="Node.js 24 executable for the DSH mode")
    parser.add_argument("--timeout-sec", type=float, default=240, help="wall-clock limit per DSH trial")
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args(argv)
    if len(set(args.seeds)) != len(args.seeds) or any(not 0 <= seed <= 10_000_000 for seed in args.seeds):
        parser.error("seeds must be distinct integers between 0 and 10000000")
    if not 0 < args.timeout_sec <= 3600:
        parser.error("timeout-sec must be greater than zero and at most 3600")
    if args.mode != "sdk" and not os.environ.get("DEEPSEEK_API_KEY", "").strip():
        parser.error("export DEEPSEEK_API_KEY for the DSH mode")
    tools = OpenArmTools(args.url)
    out = args.out.resolve()
    out.mkdir(parents=True, exist_ok=False)
    modes = ("sdk", "dsh") if args.mode == "both" else (args.mode,)
    summary = {}
    with (out / "trials.jsonl").open("w", encoding="utf-8") as log:
        for mode in modes:
            rows = []
            for seed in args.seeds:
                print(f"START {mode} seed={seed}", flush=True)
                row = run_trial(tools, mode, seed, out / mode / f"seed-{seed}", args)
                rows.append(row)
                log.write(json.dumps(row) + "\n")
                log.flush()
                print(json.dumps(row), flush=True)
            successes = sum(row["success"] for row in rows)
            summary[mode] = {
                "trials": len(rows), "successes": successes, "success_rate_pct": 100 * successes / len(rows),
                "physical_successes": sum(row["physical_hold"] for row in rows),
                "mean_wall_sec": statistics.mean(row["wall_sec"] for row in rows), "seeds": list(args.seeds),
            }
            write_json(out / "summary.json", summary)
    print(json.dumps(summary, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
