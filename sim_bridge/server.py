"""Local HTTP and WebSocket interfaces for one tabletop simulator."""

from __future__ import annotations

import asyncio
import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from io import BytesIO
import json
import os
from secrets import compare_digest
from time import monotonic
from typing import Annotated, Callable, Literal, TypeVar

from fastapi import FastAPI, Header, HTTPException, WebSocket, WebSocketDisconnect
from PIL import Image
from pydantic import BaseModel, ConfigDict, Field, model_validator

from .env_manager import CUBES, VIEWS, EnvManager
from .trial_recording import TrialRecording
from .fault_injector import FaultConfig, FaultInjector, FaultKind
from .primitives import ARM_JOINTS, FINGER_JOINTS, Primitives, SkillResult

CubeName = Literal["red_cube", "green_cube", "blue_cube"]
TaskName = Literal["sequence", "place", "stack", "drawer_open", "drawer_closed"]
SkillName = Literal["open_drawer", "close_drawer", "pick", "place", "pick_and_place", "stack", "reset_home"]
SKILL_ARGS: dict[SkillName, frozenset[str]] = {
    "open_drawer": frozenset(),
    "close_drawer": frozenset(),
    "reset_home": frozenset(),
    "pick": frozenset(("obj_name",)),
    "place": frozenset(("obj_name", "target_zone")),
    "pick_and_place": frozenset(("obj_name", "target_zone")),
    "stack": frozenset(("top_obj", "base_obj")),
}
T = TypeVar("T")


class FaultSettings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    enabled: bool = False
    probability: float = Field(default=0.25, ge=0, le=1)
    kind: FaultKind | None = None


class ResetRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    layout: Literal["default", "shuffled", "drawer_pick", "occluded_pick"] | dict[CubeName, tuple[float, float]] = "default"
    seed: int | None = Field(default=None, ge=0)
    task: TaskName = "sequence"
    faults: FaultSettings | None = None


class SkillRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    skill: SkillName
    args: dict[str, str] = Field(default_factory=dict)
    timeout_sec: float = Field(default=30.0, gt=0, allow_inf_nan=False)

    @model_validator(mode="after")
    def check_args(self) -> SkillRequest:
        if self.args.keys() != SKILL_ARGS[self.skill]:
            raise ValueError(f"{self.skill} requires args {sorted(SKILL_ARGS[self.skill])}")
        return self


def _timeout_result(start: float) -> SkillResult:
    return {"success": False, "duration_sec": monotonic() - start, "error_code": "TIMEOUT"}


class _Scene:
    def __init__(self, default_faults: FaultConfig) -> None:
        self.env = EnvManager()
        self.default_faults = default_faults
        self.skills = Primitives(self.env, FaultInjector(default_faults))
        self.revision = 0
        self.task: TaskName = "sequence"
        self.drawer_opened = False
        self._sequence_placed: set[str] = set()
        self._sequence_stacks: set[tuple[str, str]] = set()
        self._sequence_closed = False
        self._observation: dict | None = None
        trace_dir = os.environ.get("MUJOCO_TRIAL_DIR")
        self.recording = TrialRecording(trace_dir, self.env, os.environ.get("MUJOCO_RECORD_VIDEO") == "1") if trace_dir else None

    def reset(self, request: ResetRequest) -> dict:
        config = self.default_faults if request.faults is None else FaultConfig(**request.faults.model_dump())
        self.env.reset(request.layout, seed=request.seed)
        self.skills.fault_injector = FaultInjector(config, seed=request.seed)
        self.drawer_opened = False
        self._sequence_placed.clear()
        self._sequence_stacks.clear()
        self._sequence_closed = False
        self.task = request.task
        self._change()
        if self.recording:
            self.recording.capture(self.revision, "initial")
        return {"success": True, "revision": self.revision}

    def execute(self, request: SkillRequest, started: float) -> SkillResult:
        remaining = request.timeout_sec - (monotonic() - started)
        if remaining <= 0:
            return _timeout_result(started)
        skill = getattr(self.skills, request.skill)
        previous_time = self.env.time
        drawer_was_open = self.skills.drawer_position >= 0.115
        if self.recording:
            self.recording.begin_skill(request.skill, request.args, self.revision)
            self.skills.on_advance = lambda: self.recording.sample(self.skills.applied_fault)
        try:
            result: SkillResult = skill(**request.args, timeout_sec=remaining)
            if result["success"]:
                self._record_sequence(request, drawer_was_open)
            if self.recording:
                objective, achieved = self._skill_objective(request)
                self.recording.finish_skill(objective, achieved, self.skills.applied_fault, result)
            return {**result, "duration_sec": monotonic() - started}
        finally:
            self.skills.on_advance = None
            if self.env.time != previous_time:
                self._change()

    def _skill_objective(self, request: SkillRequest) -> tuple[str, bool]:
        skill, args = request.skill, request.args
        if skill == "open_drawer":
            return "drawer:open", self.skills.drawer_position >= 0.115
        if skill == "close_drawer":
            return "drawer:closed", abs(self.skills.drawer_position) <= 0.009
        if skill == "reset_home":
            return "robot:home", self.skills.is_home()
        if skill == "stack":
            top, base = args["top_obj"], args["base_obj"]
            return f"{top}:on_{base}", top in CUBES and base in CUBES and self.skills.is_stacked(top, base)
        obj = args["obj_name"]
        if skill == "pick":
            return f"{obj}:held", obj in CUBES and self.skills.is_held(obj)
        zone = args["target_zone"]
        return f"{obj}:{zone}", (obj in CUBES and zone in ("target_zone", "parking_zone")
                                  and self.skills.is_placed(obj, zone))

    def _record_sequence(self, request: SkillRequest, drawer_was_open: bool) -> None:
        if request.skill == "open_drawer":
            self.drawer_opened = True
            if not drawer_was_open:
                self._sequence_placed.clear()
                self._sequence_stacks.clear()
                self._sequence_closed = False
        elif request.skill == "close_drawer":
            self._sequence_closed = self._has_sequence_stack()
        elif drawer_was_open and self.drawer_opened:
            if request.skill in ("pick_and_place", "place") and request.args["target_zone"] == "target_zone":
                self._sequence_placed.add(request.args["obj_name"])
            elif request.skill == "stack":
                base = request.args["base_obj"]
                if base in self._sequence_placed and self.skills.is_placed(base):
                    self._sequence_stacks.add((request.args["top_obj"], base))

    def _has_sequence_stack(self) -> bool:
        return any(self.skills.is_placed(base) and self.skills.is_stacked(top, base)
                   for top, base in self._sequence_stacks)

    def _change(self) -> None:
        self.revision += 1
        self._observation = None

    def observe(self) -> dict:
        if self._observation is not None:
            return self._observation
        images = {}
        for name, frame in self.env.render_views(VIEWS).items():
            with BytesIO() as buffer:
                Image.fromarray(frame).save(buffer, format="PNG")
                images[name] = {"mime_type": "image/png", "data": base64.b64encode(buffer.getvalue()).decode("ascii")}
        data = self.env._data
        joints = {name: float(data.joint(name).qpos[0]) for name in ARM_JOINTS}
        left, right = (float(data.joint(name).qpos[0]) for name in FINGER_JOINTS)
        self._observation = {
            "revision": self.revision,
            "simulation_time": self.env.time,
            "images": images,
            "joint_positions": joints,
            "gripper": {"left_slide_m": left, "right_slide_m": right, "opening_m": max(0.0, 0.084 - left - right)},
        }
        return self._observation

    def evaluate(self) -> dict:
        objects = {
            name: {key: array.tolist() for key, array in self.env.get_ground_truth_pose(name).items()}
            for name in (*CUBES, "drawer")
        }
        placed = [cube for cube in CUBES if self.skills.is_placed(cube)]
        stacks = [
            {"top_obj": top, "base_obj": base}
            for top in CUBES for base in CUBES
            if top != base and self.skills.is_stacked(top, base)
        ]
        drawer = self.skills.drawer_position
        closed = abs(drawer) <= 0.009
        sequence_stack = self._has_sequence_stack()
        checks = {
            "drawer_opened": self.drawer_opened,
            "drawer_open": drawer >= 0.115,
            "drawer_closed": closed,
            "drawer_reclosed": self._sequence_closed and sequence_stack and closed,
            "home": self.skills.is_home(),
            "placed": bool(placed),
            "stacked": bool(stacks),
            "placed_after_open": any(cube in self._sequence_placed for cube in placed),
            "stacked_on_placed_cube": sequence_stack,
        }
        objectives = {
            "sequence": ("drawer_opened", "placed_after_open", "stacked_on_placed_cube", "drawer_reclosed"),
            "place": ("placed",),
            "stack": ("stacked",),
            "drawer_open": ("drawer_open",),
            "drawer_closed": ("drawer_closed",),
        }[self.task]
        return {
            "revision": self.revision,
            "simulation_time": self.env.time,
            "task": self.task,
            "checks": checks,
            "completed": all(checks[key] for key in objectives),
            "progress": sum(checks[key] for key in objectives) / len(objectives),
            "objects": objects,
            "placed_objects": placed,
            "parked_objects": [cube for cube in CUBES if self.skills.is_placed(cube, "parking_zone")],
            "stacks": stacks,
        }


class _Runtime:
    """Keep MuJoCo state and EGL context on the same worker thread."""

    def __init__(self) -> None:
        self.executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="tabletop")
        self.lock = asyncio.Lock()
        self.scene: _Scene | None = None
        self._revision = 0
        self._change = asyncio.Event()

    def _publish(self, revision: int) -> None:
        if revision > self._revision:
            self._revision = revision
            self._change.set()
            self._change = asyncio.Event()

    async def submit(self, action: Callable[..., T], *args) -> T:
        loop = asyncio.get_running_loop()

        def run() -> T:
            try:
                return action(*args)
            finally:
                if self.scene is not None:
                    loop.call_soon_threadsafe(self._publish, self.scene.revision)

        future = loop.run_in_executor(self.executor, run)
        try:
            return await asyncio.shield(future)
        except asyncio.CancelledError:
            await asyncio.gather(future, return_exceptions=True)
            raise

    async def call(self, action: Callable[..., T], *args) -> T:
        async with self.lock:
            return await self.submit(action, *args)

    async def wait_for_update(self, revision: int) -> None:
        while self._revision <= revision:
            await self._change.wait()

    async def execute(self, request: SkillRequest) -> SkillResult:
        assert self.scene is not None
        started = monotonic()
        try:
            await asyncio.wait_for(self.lock.acquire(), request.timeout_sec)
        except TimeoutError:
            return _timeout_result(started)
        try:
            return await self.submit(self.scene.execute, request, started)
        finally:
            self.lock.release()


async def _stream_observations(websocket: WebSocket, runtime: _Runtime, scene: _Scene) -> None:
    await websocket.accept()
    try:
        while True:
            observation = await runtime.call(scene.observe)
            await websocket.send_json({"type": "observation", **observation})
            while True:
                changed = asyncio.create_task(runtime.wait_for_update(observation["revision"]))
                received = asyncio.create_task(websocket.receive())
                try:
                    done, _ = await asyncio.wait((changed, received), return_when=asyncio.FIRST_COMPLETED)
                finally:
                    for task in (changed, received):
                        if not task.done():
                            task.cancel()
                    await asyncio.gather(changed, received, return_exceptions=True)
                if received not in done:
                    break
                message = received.result()
                if message["type"] == "websocket.disconnect":
                    return
                try:
                    refresh = json.loads(message.get("text") or "") == {"type": "obs"}
                except json.JSONDecodeError:
                    refresh = False
                if refresh or changed in done:
                    break
                await websocket.send_json({"type": "error", "error_code": "INVALID_MESSAGE"})
    except WebSocketDisconnect:
        return


def create_app(*, eval_token: str | None = None, fault_config: FaultConfig | None = None) -> FastAPI:
    """Create the service with an optional evaluation token and fault defaults."""
    runtime: _Runtime
    scene: _Scene
    token = eval_token if eval_token is not None else os.environ.get("SIM_EVAL_TOKEN")
    faults = fault_config if fault_config is not None else FaultConfig()

    @asynccontextmanager
    async def lifespan(_application: FastAPI):
        nonlocal runtime, scene
        runtime = _Runtime()
        try:
            scene = await runtime.submit(_Scene, faults)
            runtime.scene = scene
            yield
        finally:
            if runtime.scene is not None:
                await runtime.call(runtime.scene.env.close)
            runtime.executor.shutdown()

    application = FastAPI(title="Tabletop simulation bridge", lifespan=lifespan)

    @application.post("/reset")
    async def reset(request: ResetRequest | None = None) -> dict:
        try:
            return await runtime.call(scene.reset, request if request is not None else ResetRequest())
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    @application.get("/obs")
    async def observe() -> dict:
        return await runtime.call(scene.observe)

    @application.post("/exec_skill")
    async def execute(request: SkillRequest) -> SkillResult:
        return await runtime.execute(request)

    @application.get("/eval_state")
    async def evaluate(x_eval_token: Annotated[str | None, Header()] = None) -> dict:
        if not token or x_eval_token is None or not compare_digest(x_eval_token.encode(), token.encode()):
            raise HTTPException(status_code=403, detail="Evaluation access required")
        return await runtime.call(scene.evaluate)

    @application.websocket("/ws")
    async def observations(websocket: WebSocket) -> None:
        await _stream_observations(websocket, runtime, scene)

    return application


app = create_app()
