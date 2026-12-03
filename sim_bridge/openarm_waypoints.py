"""Persistent simulated OpenArm scene with revision-bound Cartesian skills."""

from __future__ import annotations

import argparse
import asyncio
import base64
import io
import json
import os
import sys
import urllib.request
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal

import numpy as np
from fastapi import FastAPI, HTTPException
from PIL import Image
from pydantic import BaseModel, ConfigDict, Field, FiniteFloat

from openarm_tools.client import API

from .waypoint_flow import HORIZON, WaypointFlow

if sys.platform.startswith("linux"):
    os.environ.setdefault("MUJOCO_GL", "egl")

ARMS = ("left", "right")
COLORS = {"left": "blue", "right": "red"}
VIEWS = ("top", "wrist_left", "wrist_right")
GRASP_LIFT_M = .040
HOLD_STEPS = 15
POSE_TOLERANCE_M = .010
JOINT_DELTA_PER_CHUNK = .41
MIN_CLEAR_PIXELS = 1100  # 50 mm cube in the calibrated 384 px tabletop view


class Revision(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    revision: int = Field(ge=1)


class Move(Revision):
    arm: Literal["left", "right"]
    x: FiniteFloat
    y: FiniteFloat
    z: FiniteFloat
    orientation: Literal["keep", "down"]
    yaw_deg: FiniteFloat | None = Field(default=None, ge=-180, le=180)


class CleanMove(Move):
    gripper: int | None = Field(default=None, ge=0, le=1)


class Grip(Revision):
    arm: Literal["left", "right"]
    opening: int = Field(ge=0, le=1)


class Reset(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    seed: int = Field(ge=0, le=10_000_000)


def png(rgb) -> str:
    buffer = io.BytesIO()
    Image.fromarray(rgb).save(buffer, format="PNG")
    return base64.b64encode(buffer.getvalue()).decode("ascii")


def cube_pixels(rgb: np.ndarray, color: str) -> np.ndarray:
    r, g, b = rgb.astype(np.float32).transpose(2, 0, 1)
    mask = ((r > g * 1.7) & (r > b * 1.7) & (r > 62) if color == "red"
            else (b > r * 1.65) & (g > r * 1.5) & (b > 55))
    return np.argwhere(mask)


def select_clean_estimate(previous, candidate):
    """Keep the last usable RGB position when an arm covers the color mask."""
    if candidate is not None and candidate["visible_pixels"] >= MIN_CLEAR_PIXELS and (
        previous is None or candidate["visible_pixels"] >= .7 * previous["visible_pixels"]
    ):
        return candidate
    return None if previous is None else {**previous, "source": "last_clear_rgb"}


class Pi05Prior:
    """Read the existing simulator checkpoint through its original NPZ RPC."""

    def __init__(self, source: Path, port: int):
        sys.path.insert(0, str(source / "src"))
        from openarm_pi05_dual.contract import IMAGE_KEYS
        from openarm_pi05_dual import rpc

        self.rpc = rpc
        self.keys = IMAGE_KEYS
        self.url = f"http://127.0.0.1:{port}/infer"
        self.sequence = 0

    def sample(self, world, state):
        metadata = dict(episode_id=world.episode, request_id=self.sequence,
                        observation_time=float(world.env.data.time))
        self.sequence += 1
        observation = dict(zip(self.keys, (
            world.env.render(camera, width=320, height=240)
            for camera in ("chest", "wrist_left", "wrist_right")
        )))
        observation["observation.state"] = state
        request = urllib.request.Request(
            self.url, data=self.rpc.pack_observation(observation, metadata),
            headers={"Content-Type": "application/octet-stream"},
        )
        with urllib.request.urlopen(request, timeout=6) as response:
            result = self.rpc.unpack_result(response.read(self.rpc.MAX_PAYLOAD + 1), expected=metadata)
        return result["actions"]


def create_scene(source: Path):
    sys.path.insert(0, str(source / "src"))
    from bimanual_stack import environment
    from bimanual_stack.expert import ArmIK, yaw_matrix

    original = environment.build_scene

    def scene_with_wrist_cameras(config):
        root = ET.fromstring(original(config))
        for side in ARMS:
            hand = root.find(f".//body[@name='openarm_{side}_hand']")
            ET.SubElement(hand, "camera", name=f"wrist_{side}", pos=".038 0 .008",
                          quat="0 1 0 0", fovy="65")
        return ET.tostring(root, encoding="unicode")

    config = {
        "blue_xy": [.28, .095], "red_xy": [.28, -.095], "position_jitter": .008,
        "blue_yaw_deg": 0., "red_yaw_deg": 0., "yaw_jitter_deg": 0.,
        "chest": {"pos": [.34, 0., .95], "target": [.34, 0., .30], "fovy": 45.},
    }
    environment.build_scene = scene_with_wrist_cameras
    try:
        env = environment.BimanualStackEnv(config, render_images=False)
    finally:
        environment.build_scene = original
    return env, ArmIK, yaw_matrix


class World:
    def __init__(self, source: Path, seed: int, prior: Pi05Prior | None = None, audit: Path | None = None):
        self.env, self.ik, self.yaw_matrix = create_scene(source)
        self.flow = WaypointFlow.fit()
        self.prior = prior
        self.audit = audit
        self.episode = 0
        self.revision = 0
        self.reset(seed)

    def reset(self, seed: int):
        self.env.reset(seed=seed)
        self.seed = seed
        self.episode += 1
        self.revision += 1
        self.hold_steps = 0
        self.fault = None
        self.top_history = None
        self.previous_top = None
        self.goals = {}
        self.clean_estimates = {}
        self.clean_hold_revision = None
        self.command = self.measured()
        self.command[14:] = 1.
        self.initial_z = {side: self.env.object_position(color)[2] for side, color in COLORS.items()}
        return self.state()

    def measured(self) -> np.ndarray:
        state = self.env.policy_state()
        return np.r_[np.deg2rad(state[:7]), np.deg2rad(state[8:15]), -state[[7, 15]] / 65.]

    def evidence(self) -> dict:
        fingers = {side: set() for side in ARMS}
        for contact in self.env.data.contact[:self.env.data.ncon]:
            a, b = int(contact.geom1), int(contact.geom2)
            for side, color in COLORS.items():
                cube = self.env.objects[color]["geom"]
                if a == cube or b == cube:
                    body = int(self.env.model.geom_bodyid[b if a == cube else a])
                    if body in self.env.arms[side]["finger_bodies"]:
                        fingers[side].add(body)
        return {
            side: {
                "bilateral_contact": len(fingers[side]) == 2,
                "lifted": bool(self.env.object_position(COLORS[side])[2] - self.initial_z[side] >= GRASP_LIFT_M),
            } for side in ARMS
        }

    def state(self) -> dict:
        values = self.measured()
        contacts = self.evidence()
        return {
            "revision": self.revision, "seed": self.seed, "table_z": self.env.config["table_height"],
            "step": self.env.steps, "sim_time_sec": float(self.env.data.time),
            "policy": "flow_with_pi05_prior" if self.prior else "waypoint_flow",
            "fault": self.fault, "hold_steps": self.hold_steps,
            "arms": {
                side: {"tcp_m": self.env.tcp_pose(side)[0].round(5).tolist(),
                       "joint_rad": values[index * 7:(index + 1) * 7].round(5).tolist(),
                       "opening": round(float(values[14 + index]), 4), **contacts[side]}
                for index, side in enumerate(ARMS)
            },
        }

    def from_rgb(self, top: np.ndarray, color: str):
        pixels = cube_pixels(top, color)
        if len(pixels) < 20:
            return None
        v, u = np.median(pixels, axis=0)
        height, width = top.shape[:2]
        camera = self.env.model.camera("chest").id
        focal = height / (2 * np.tan(np.deg2rad(self.env.model.cam_fovy[camera] / 2)))
        orientation = self.env.data.cam_xmat[camera].reshape(3, 3)
        ray = orientation @ np.array([(u + .5 - width / 2) / focal,
                                      -(v + .5 - height / 2) / focal, -1])
        origin = self.env.data.cam_xpos[camera]
        top_surface = self.env.config["table_height"] + .05
        xy = (origin + ray * ((top_surface - origin[2]) / ray[2]))[:2]
        return {"xy_m": xy.round(4).tolist(), "pixel_uv": [round(u, 1), round(v, 1)],
                "visible_pixels": len(pixels)}

    def observe(self, *, clean=False, arm=None) -> dict:
        top = self.env.render("chest", width=384, height=384)
        current = {"view": "top", "revision": self.revision, "png_base64": png(top)}
        if self.top_history is not None and self.top_history["revision"] != self.revision:
            self.previous_top = {**self.top_history, "view": "previous_top"}
        self.top_history = current
        wrist_views = VIEWS[1:] if arm is None else (f"wrist_{arm}",)
        views = [current, *(
            {"view": view, "revision": self.revision,
             "png_base64": png(self.env.render(view, width=384, height=384))}
            for view in wrist_views
        )]
        if self.previous_top and not clean:
            views.append(self.previous_top)
        state = self.state()
        estimates = {}
        for side, color in COLORS.items():
            if state["arms"][side]["lifted"]:
                self.clean_estimates.pop(color, None)
                continue
            candidate = self.from_rgb(top, color)
            if clean:
                if candidate is not None:
                    candidate = {**candidate, "anchor_revision": self.revision, "source": "current_rgb"}
                selected = select_clean_estimate(self.clean_estimates.get(color), candidate)
                if selected is not None:
                    self.clean_estimates[color] = selected
                    estimates[color] = selected
            elif candidate is not None:
                estimates[color] = {k: candidate[k] for k in ("xy_m", "pixel_uv")}
        return {"state": state, "rgb_targets": estimates, "frames": views}

    def capture_clean(self):
        return self.observe(clean=True)

    def clean_receipt(self, result, arm=None):
        return {**result, **self.observe(clean=True, arm=arm)}

    def result(self, success: bool, error_code=None, *, chunks=0, prior_calls=0, **metrics):
        return {"state": self.state(), "success": success, "error_code": error_code,
                "chunk_count": chunks, "frames_per_chunk": HORIZON, "pi05_calls": prior_calls, **metrics}

    def guard(self, revision: int):
        if revision != self.revision:
            return self.result(False, "STALE_OBSERVATION")
        if self.fault:
            return self.result(False, self.fault)
        if not self.top_history or self.top_history["revision"] != revision:
            return self.result(False, "OBSERVATION_REQUIRED")
        return None

    def execute(self, target, arm=None, *, apply_prior=False):
        start = self.command.copy()
        count = max(1, int(np.ceil(np.max(np.abs(target[:14] - start[:14])) / JOINT_DELTA_PER_CHUNK)))
        prior_calls = 0
        for index in range(count):
            next_target = start + (target - start) * ((index + 1) / count)
            try:
                guide = self.prior.sample(self, self.measured()) if self.prior and apply_prior else None
            except (OSError, ValueError):
                return "PI05_UNAVAILABLE", index, prior_calls
            prior_calls += int(guide is not None)
            current = self.command.copy()
            actions = self.flow.sample(current, next_target, prior=guide, moving_arm=arm, seed=self.env.steps)
            start_step = self.env.steps
            for action in actions:
                _, _, _, info = self.env.step_position(self.env.command_from_targets(
                    action[:7], action[14], action[7:14], action[15],
                ))
                self.command = action
                contacts = self.evidence()
                held = all(c["bilateral_contact"] and c["lifted"] for c in contacts.values())
                self.hold_steps = self.hold_steps + 1 if held else 0
                if info["robot_table_contacts"] or info["inter_arm_contacts"]:
                    self.fault = "COLLISION"
                    break
            if self.audit:
                prior_change = 0.
                if guide is not None:
                    nominal = self.flow.sample(current, next_target, seed=start_step)
                    prior_change = float(np.max(np.abs(actions[:, :14] - nominal[:, :14])))
                with self.audit.open("a", encoding="utf-8") as log:
                    row = {"seed": self.seed, "revision": self.revision, "arm": arm, "step": self.env.steps,
                           "chunk_shape": list(actions.shape), "pi05_prior": guide is not None,
                           "prior_residual_max_rad": prior_change, "frames_executed": self.env.steps - start_step,
                           "goal": next_target.tolist(), "endpoint": actions[-1].tolist(),
                           "collision": self.fault is not None}
                    log.write(json.dumps(row, allow_nan=False) + "\n")
            if self.fault:
                return self.fault, index + 1, prior_calls
        return None, count, prior_calls

    def move(self, request: Move):
        blocked = self.guard(request.revision)
        if blocked:
            return blocked
        target = np.array([request.x, request.y, request.z])
        lateral = request.y if request.arm == "left" else -request.y
        if not (.12 <= request.x <= .50 and -.04 <= lateral <= .32 and
                self.env.config["table_height"] + .034 <= request.z <= .62):
            return self.result(False, "OUTSIDE_WORKSPACE")
        if (request.orientation == "down") != (request.yaw_deg is not None):
            return self.result(False, "INVALID_ORIENTATION")
        _, rotation = self.env.tcp_pose(request.arm)
        if request.orientation == "down":
            rotation = self.yaw_matrix(np.deg2rad(request.yaw_deg)) @ np.diag([1., -1., -1.])
        solver = self.ik(self.env, request.arm)
        try:
            q = solver.solve(target, rotation)
        except RuntimeError:
            return self.result(False, "UNREACHABLE_WAYPOINT")
        command = self.command.copy()
        index = ARMS.index(request.arm)
        command[index * 7:(index + 1) * 7] = q
        self.revision += 1
        error, chunks, calls = self.execute(command, request.arm, apply_prior=True)
        distance = np.linalg.norm(self.env.tcp_pose(request.arm)[0] - target)
        if not error and distance > POSE_TOLERANCE_M:
            error, settling, more = self.execute(command)
            chunks += settling
            calls += more
            distance = np.linalg.norm(self.env.tcp_pose(request.arm)[0] - target)
        if not error and distance > POSE_TOLERANCE_M:
            error = "WAYPOINT_NOT_REACHED"
        if not error:
            self.goals[request.arm] = target
        return self.result(not error, error, chunks=chunks, prior_calls=calls, position_error_m=round(float(distance), 5))

    def grip(self, request: Grip):
        blocked = self.guard(request.revision)
        if blocked:
            return blocked
        return self.set_opening(request.arm, request.opening)

    def set_opening(self, arm, opening):
        if opening == 0:
            goal = self.goals.get(arm)
            xyz = self.env.tcp_pose(arm)[0]
            if (goal is None or np.linalg.norm(xyz - goal) > POSE_TOLERANCE_M
                    or xyz[2] > self.env.config["table_height"] + .060):
                return self.result(False, "GRASP_POSE_NOT_REACHED")
        command = self.command.copy()
        command[14 + ARMS.index(arm)] = opening
        self.revision += 1
        error, chunks, calls = self.execute(command)
        if not error and opening == 0 and not self.evidence()[arm]["bilateral_contact"]:
            error = "NO_GRASP_CONTACT"
        return self.result(not error, error, chunks=chunks, prior_calls=calls)

    def clean_move(self, request: CleanMove):
        blocked = self.guard(request.revision)
        if blocked:
            return self.clean_receipt({**blocked, "pose_reached": False, "gripper_attempted": False}, request.arm)
        if request.gripper == 0 and request.z > self.env.config["table_height"] + .060:
            result = self.result(False, "GRASP_POSE_NOT_REACHED")
        else:
            result = self.move(request)
        pose_reached = result["success"]
        gripper_attempted = pose_reached and request.gripper is not None
        if gripper_attempted:
            grip = self.set_opening(request.arm, request.gripper)
            result = {**result, **grip, "chunk_count": result["chunk_count"] + grip["chunk_count"],
                      "pi05_calls": result["pi05_calls"] + grip["pi05_calls"]}
        return self.clean_receipt({**result, "pose_reached": pose_reached,
                                   "gripper_attempted": gripper_attempted}, request.arm)

    def verify(self, request: Revision):
        blocked = self.guard(request.revision)
        if blocked:
            return blocked
        self.revision += 1
        self.hold_steps = 0
        error, chunks, calls = self.execute(self.command.copy())
        if not error and self.hold_steps < HOLD_STEPS:
            error = "BOTH_CUBES_NOT_HELD"
        return self.result(not error, error, chunks=chunks, prior_calls=calls)

    def clean_hold(self, request: Revision):
        result = self.verify(request)
        if result["success"]:
            self.clean_hold_revision = self.revision
        return self.clean_receipt({**result, "hold_verified": result["success"]})

    def finish_clean(self, request: Revision):
        blocked = self.guard(request.revision)
        if blocked:
            return {**blocked, "verified": False}
        verified = self.clean_hold_revision == self.revision and self.hold_steps >= HOLD_STEPS
        return {**self.result(verified, None if verified else "BOTH_CUBES_NOT_HELD"), "verified": verified}

    def close(self):
        self.env.close()


def create_app(factory):
    @asynccontextmanager
    async def lifespan(app):
        with ThreadPoolExecutor(max_workers=1) as executor:
            app.state.executor = executor
            loop = asyncio.get_running_loop()
            app.state.world = await loop.run_in_executor(executor, factory)
            try:
                yield
            finally:
                await loop.run_in_executor(executor, app.state.world.close)

    app = FastAPI(title="OpenArm waypoint skills", lifespan=lifespan)

    async def call(name, *args):
        method = getattr(app.state.world, name)
        try:
            return await asyncio.get_running_loop().run_in_executor(app.state.executor, method, *args)
        except (RuntimeError, ValueError):
            raise HTTPException(503, "SIMULATION_ERROR") from None

    @app.get("/waypoint/obs")
    async def observe():
        return await call("observe")

    @app.post(API + "/reset")
    @app.post("/waypoint/reset")
    async def reset(request: Reset):
        return await call("reset", request.seed)

    @app.post("/waypoint/move")
    async def move(request: Move):
        return await call("move", request)

    @app.post("/waypoint/gripper")
    async def grip(request: Grip):
        return await call("grip", request)

    @app.post("/waypoint/verify")
    async def verify(request: Revision):
        return await call("verify", request)

    @app.get(API + "/tools/capture_scene")
    @app.get("/waypoint/clean/capture")
    async def capture_clean():
        return await call("capture_clean")

    @app.post(API + "/tools/move")
    @app.post("/waypoint/clean/move")
    async def move_clean(request: CleanMove):
        return await call("clean_move", request)

    @app.post(API + "/tools/hold")
    @app.post("/waypoint/clean/hold")
    async def hold_clean(request: Revision):
        return await call("clean_hold", request)

    @app.post(API + "/tools/finish")
    @app.post("/waypoint/clean/finish")
    async def finish_clean(request: Revision):
        return await call("finish_clean", request)

    return app


def main(argv=None, *, prog=None):
    import uvicorn

    parser = argparse.ArgumentParser(prog=prog, description=__doc__)
    parser.add_argument("--source", type=Path, required=True, help="path to openarm_bimanual_stack")
    parser.add_argument("--pi05-source", type=Path, help="path to openarm_pi05_dual for optional π0.5 prior")
    parser.add_argument("--pi05-port", type=int, default=8125)
    parser.add_argument("--port", type=int, default=8022)
    parser.add_argument("--seed", type=int, default=3)
    parser.add_argument("--audit", type=Path)
    args = parser.parse_args(argv)
    if args.audit:
        args.audit.parent.mkdir(parents=True, exist_ok=True)
    prior = Pi05Prior(args.pi05_source, args.pi05_port) if args.pi05_source else None
    uvicorn.run(create_app(lambda: World(args.source, args.seed, prior, args.audit)),
                host="127.0.0.1", port=args.port)


if __name__ == "__main__":
    main()
