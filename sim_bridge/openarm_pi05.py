"""Run a task-matched π0.5 adapter in the existing OpenArm Isaac Lab scene."""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import math
import os
import re
import shutil
import signal
import subprocess
import tempfile
import threading
import time
from contextlib import asynccontextmanager, contextmanager
from pathlib import Path

import imageio_ffmpeg
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, ConfigDict, Field

CONTRACT = "pi05-openarm-dual-pick-v1"
MAX_SEED = 10_000_000
SIM_TIMEOUT = 106.3875
WALL_TIMEOUT = 480
READY = re.compile(r"^\[READY\] \('127\.0\.0\.1', (\d+)\) ", re.MULTILINE)
TCP_LINE = "                        request_tcps[request_id] = adapter.current_tcp()[0].copy()\n"
GUARDED_TCP_LINE = "                        if args.tcp_actions:\n    " + TCP_LINE


class PickRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    seed: int | None = Field(default=None, ge=0, le=MAX_SEED)


def matches_contract(contract: object) -> bool:
    return (isinstance(contract, dict) and contract.get("format") == CONTRACT
            and contract.get("state_dim") == 16 and contract.get("action_dim") == 16)


def read_result(path: Path, *, seed: int) -> dict:
    """Translate one complete, model-only simulation episode to public fields."""
    if (path / "error.json").exists():
        raise ValueError("the evaluator recorded an error")
    summary = json.loads((path / "summary.json").read_text())
    if (not isinstance(summary, dict) or summary.get("source") != "simulation"
            or summary.get("model_results") is not True or summary.get("expert_fallback") is not False
            or summary.get("seed") != seed or summary.get("requested_episodes") != 1
            or summary.get("attempts") != 1 or not matches_contract(summary.get("feature_contract"))):
        raise ValueError("incomplete or incompatible model evaluation")
    episodes = summary.get("episodes")
    if not isinstance(episodes, list) or len(episodes) != 1 or not isinstance(episodes[0], dict):
        raise ValueError("expected one evaluation episode")
    episode = episodes[0]
    steps, responses = episode.get("steps"), episode.get("responses")
    duration = episode.get("duration_sim_s")
    flags = ("success", "time_out", "terminated", "left_blue_lifted", "right_red_lifted")
    if (episode.get("seed") != seed or type(steps) is not int or steps <= 0
            or type(responses) is not int or responses <= 0 or responses > steps
            or type(duration) not in (int, float) or not math.isfinite(duration) or duration <= 0
            or any(type(episode.get(key)) is not bool for key in flags)):
        raise ValueError("evaluation episode has invalid metrics or no policy responses")
    success = episode["success"]
    if summary.get("successes") != int(success) or (
        success and not (episode["terminated"] and episode["left_blue_lifted"] and episode["right_red_lifted"])
    ):
        raise ValueError("inconsistent grasp outcome")
    return {
        "success": success,
        "reason": "success" if success else "sim_time_limit" if episode["time_out"] else "physics_terminated",
        "steps": steps,
        "duration_sim_s": float(duration),
        "policy_responses": responses,
        "left_blue_lifted": episode["left_blue_lifted"],
        "right_red_lifted": episode["right_red_lifted"],
    }


def file_sha256(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def joint_evaluator_source(source: str) -> str:
    """Guard TCP bookkeeping added after the joint-policy evaluations."""
    if GUARDED_TCP_LINE in source:
        return source
    if source.count(TCP_LINE) != 1:
        raise ValueError("unrecognized OpenArm evaluator; review joint-mode compatibility")
    return source.replace(TCP_LINE, GUARDED_TCP_LINE, 1)


def stop_process(process: subprocess.Popen) -> None:
    if process.poll() is None:
        os.killpg(process.pid, signal.SIGTERM)
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait()


@contextmanager
def logged_process(command: list[str], log: Path, env: dict[str, str]):
    with log.open("wb") as output:
        process = subprocess.Popen(
            command, cwd=tempfile.gettempdir(), env=env, start_new_session=True,
            stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.STDOUT,
        )
        try:
            yield process
        finally:
            stop_process(process)


def last_frame(movie: Path) -> str | None:
    if not movie.is_file():
        return None
    command = [imageio_ffmpeg.get_ffmpeg_exe(), "-v", "error", "-sseof", "-1",
               "-i", str(movie), "-vf", "reverse", "-frames:v", "1",
               "-c:v", "png", "-threads", "1", "-f", "image2pipe", "pipe:1"]
    try:
        result = subprocess.run(command, capture_output=True, timeout=10, check=True)
    except (OSError, subprocess.SubprocessError):
        return None
    if not result.stdout.startswith(b"\x89PNG\r\n\x1a\n") or len(result.stdout) > 1_500_000:
        return None
    return base64.b64encode(result.stdout).decode("ascii")


class Runtime:
    def __init__(self, args: argparse.Namespace):
        self.args = args
        self.root = args.source.absolute()
        self.adapter = args.adapter.absolute()
        self.initial_pose = self.root / "configs/initial_current_anchor_v1.json"
        self.scene_config = self.root / "configs/current_scene_v1.json"
        self.outputs = args.out.absolute()
        self.lock = threading.Lock()
        self.policy = None
        self.policy_port = None
        self.sim_env = None
        self.checkpoint_sha256 = file_sha256(self.adapter / "adapter.safetensors")
        metadata_path = self.adapter / "adapter.json"
        metadata = json.loads(metadata_path.read_text())
        if (metadata.get("base_repo") != "lerobot/pi05_base" or not matches_contract(metadata.get("contract"))
                or metadata.get("adapter_sha256") != self.checkpoint_sha256
                or metadata.get("simulation_only") is not True
                or metadata.get("source_simulation_only") is not True
                or (metadata.get("provenance") or {}).get("tcp_actions", False) is not False
                or metadata.get("action_representation") not in ("joint_delta", "absolute")):
            raise ValueError("expected a joint-space dual-arm π0.5 adapter trained in simulation")
        self.provenance = {
            "base_revision": metadata["base_revision"],
            "checkpoint_sha256": self.checkpoint_sha256,
            "adapter_metadata_sha256": file_sha256(metadata_path),
            "action_representation": metadata["action_representation"],
            "initial_pose_sha256": file_sha256(self.initial_pose),
            "scene_config_sha256": file_sha256(self.scene_config),
            "policy_seed": args.policy_seed,
        }
        self.env = {**os.environ, "PYTHONPATH": str(self.root / "src")}
        self.env.pop("DEEPSEEK_API_KEY", None)
        self.env.pop("SIM_EVAL_TOKEN", None)

    @contextmanager
    def serve_policy(self):
        self.outputs.mkdir(parents=True, exist_ok=True)
        directory = Path(tempfile.mkdtemp(prefix="policy-", dir=self.outputs))
        log = directory / "service.log"
        staged = directory / "sim_runtime"
        shutil.copytree(self.root / "src", staged / "src", ignore=shutil.ignore_patterns("__pycache__"))
        (staged / "scene_snapshot").symlink_to(self.root / "scene_snapshot", target_is_directory=True)
        evaluator = staged / "src/openarm_pi05_dual/evaluation.py"
        original = evaluator.read_text()
        evaluator.write_text(joint_evaluator_source(original))
        self.provenance["source_evaluator_sha256"] = hashlib.sha256(original.encode()).hexdigest()
        self.provenance["run_evaluator_sha256"] = file_sha256(evaluator)
        self.sim_env = {**self.env, "PYTHONPATH": str(staged / "src"), "OMP_NUM_THREADS": "1"}
        command = [str(self.args.policy_python.absolute()), "-u", "-m", "openarm_pi05_dual.service",
                   "--adapter", str(self.adapter), "--port", "0", "--seed", str(self.args.policy_seed)]
        env = {**self.env, "HF_HUB_OFFLINE": "1", "TRANSFORMERS_OFFLINE": "1"}
        with logged_process(command, log, env) as process:
            deadline = time.monotonic() + 150
            while time.monotonic() < deadline and process.poll() is None:
                match = READY.search(log.read_text(errors="replace"))
                if match:
                    self.policy_port = int(match[1])
                    break
                time.sleep(0.25)
            else:
                raise RuntimeError(f"π0.5 policy did not start. See {log}")
            self.policy = process
            try:
                yield
            finally:
                self.policy = None
                self.policy_port = None

    def status(self) -> dict:
        return {
            "backend": "pi05",
            "checkpoint_sha256": self.checkpoint_sha256,
            "ready": self.policy is not None and self.policy.poll() is None,
            "default_seed": self.args.default_seed,
        }

    def pick(self, seed: int | None) -> dict:
        if not self.lock.acquire(blocking=False):
            raise HTTPException(409, detail="ROLLOUT_IN_PROGRESS")
        try:
            if not self.status()["ready"]:
                raise HTTPException(503, detail="POLICY_UNAVAILABLE")
            return self.run_episode(self.args.default_seed if seed is None else seed)
        finally:
            self.lock.release()

    def run_episode(self, seed: int) -> dict:
        directory = Path(tempfile.mkdtemp(prefix=f"seed-{seed}-", dir=self.outputs))
        evaluation = directory / "evaluation"
        command = [
            str(self.args.sim_python.absolute()), "-u", "-m", "openarm_pi05_dual.evaluation",
            "--headless", "--episodes", "1", "--seed", str(seed), "--timeout", str(SIM_TIMEOUT),
            "--port", str(self.policy_port), "--out", str(evaluation),
            "--initial-pose", str(self.initial_pose), "--scene-config", str(self.scene_config),
            "--self-collisions", "--body-mesh-collisions",
        ]
        (directory / "manifest.json").write_text(json.dumps({
            **self.provenance, "seed": seed, "command": command,
        }, indent=2) + "\n")
        public = {"backend": "pi05", "checkpoint_sha256": self.checkpoint_sha256,
                  "attempt_id": directory.name, "seed": seed}
        try:
            with logged_process(command, directory / "evaluator.log", self.sim_env) as process:
                if process.wait(timeout=WALL_TIMEOUT) != 0:
                    raise ValueError("the evaluator exited with an error")
            public.update(read_result(evaluation, seed=seed))
        except (OSError, ValueError, subprocess.TimeoutExpired) as error:
            (directory / "bridge_error.txt").write_text(f"{type(error).__name__}: {error}\n")
            public.update({
                "success": False,
                "reason": "rollout_timeout" if isinstance(error, subprocess.TimeoutExpired) else "rollout_failed",
                "steps": 0, "duration_sim_s": 0, "policy_responses": 0,
                "left_blue_lifted": False, "right_red_lifted": False,
            })
        frame = last_frame(evaluation / "evaluation.mp4")
        (directory / "result.json").write_text(json.dumps(public, indent=2) + "\n")
        return {**public, "last_frame_png_base64": frame} if frame is not None else public


def create_app(runtime: Runtime) -> FastAPI:
    @asynccontextmanager
    async def lifespan(_app):
        with runtime.serve_policy():
            yield

    app = FastAPI(title="OpenArm dual-arm π0.5 bridge", lifespan=lifespan)

    @app.get("/policy/status")
    def status() -> dict:
        return runtime.status()

    @app.post("/policy/dual-pick")
    def pick(request: PickRequest) -> dict:
        return runtime.pick(request.seed)

    return app


def main() -> None:
    import uvicorn

    parser = argparse.ArgumentParser(description=__doc__)
    for path in ("source", "adapter", "policy-python", "sim-python"):
        parser.add_argument(f"--{path}", type=Path, required=True)
    parser.add_argument("--out", type=Path, default=Path("outputs/openarm_pi05"))
    parser.add_argument("--port", type=int, default=8021, choices=range(1, 65536), metavar="PORT")
    parser.add_argument("--default-seed", type=int, default=76000)
    parser.add_argument("--policy-seed", type=int, default=42)
    args = parser.parse_args()
    if not (0 <= args.default_seed <= MAX_SEED and args.policy_seed >= 0):
        parser.error("invalid simulation or policy seed")
    uvicorn.run(create_app(Runtime(args)), host="127.0.0.1", port=args.port)


if __name__ == "__main__":
    main()
