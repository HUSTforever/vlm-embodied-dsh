"""Local MuJoCo tabletop simulation, rendering, and evaluation state."""

from __future__ import annotations

import os
import sys
from collections.abc import Iterable, Mapping
from operator import index
from pathlib import Path
from typing import TypedDict

if sys.platform.startswith("linux"):
    os.environ.setdefault("MUJOCO_GL", "egl")

import mujoco
import numpy as np
from numpy.typing import NDArray

TABLETOP_XML = Path(__file__).resolve().parent / "assets" / "tabletop.xml"
CUBES = ("red_cube", "green_cube", "blue_cube")
VIEWS = ("third_person", "wrist", "side_view")
EVALUATION_LAYOUTS = {
    "drawer_pick": {"red_cube": (0.025, 0.252, 0.793), "blue_cube": (-0.12, 0.085, 0.745)},
    "occluded_pick": {"green_cube": (-0.02, 0.035, 0.745), "blue_cube": (-0.02, 0.035, 0.795)},
}


class GroundTruthPose(TypedDict):
    position: NDArray[np.float64]
    quaternion_wxyz: NDArray[np.float64]


class EnvManager:
    """Own a physics instance and its lazily allocated offscreen renderer."""

    def __init__(self, model_path: str | Path = TABLETOP_XML) -> None:
        self._model = mujoco.MjModel.from_xml_path(str(model_path))
        self._data = mujoco.MjData(self._model)
        self._renderer: mujoco.Renderer | None = None
        self.reset()

    @property
    def time(self) -> float:
        return float(self._data.time)

    def reset(
        self, layout: str | Mapping[str, tuple[float, float]] = "default", *, seed: int | None = None
    ) -> None:
        """Restore initial state, optionally reassigning the tabletop cube slots."""
        evaluation = EVALUATION_LAYOUTS.get(layout) if isinstance(layout, str) else None
        positions = {} if evaluation is not None else self._layout_positions(layout, seed)
        mujoco.mj_resetData(self._model, self._data)
        for address, xy in positions.items():
            self._data.qpos[address : address + 2] = xy
        for name, xyz in (evaluation or {}).items():
            body = self._model.body(name).id
            address = self._model.jnt_qposadr[self._model.body_jntadr[body]]
            self._data.qpos[address : address + 3] = xyz
        self.drawer_open_target = 0.16 if layout == "drawer_pick" else 0.13
        mujoco.mj_forward(self._model, self._data)

    def _layout_positions(
        self, layout: str | Mapping[str, tuple[float, float]], seed: int | None,
    ) -> dict[int, NDArray[np.float64]]:
        if isinstance(layout, str):
            if layout == "default":
                return {}
            if layout != "shuffled":
                raise ValueError(f"Unknown layout {layout!r}")
        elif set(layout) - set(CUBES):
            raise ValueError("Layout positions must name a red, green or blue cube")

        bodies = [self._model.body(name).id for name in CUBES]
        addresses = self._model.jnt_qposadr[self._model.body_jntadr[bodies]]
        positions = self._model.qpos0[addresses[:, None] + [0, 1]].copy()
        if isinstance(layout, str):
            positions = np.random.default_rng(seed).permutation(positions)
        else:
            for name, xy in layout.items():
                positions[CUBES.index(name)] = xy
            table = self._model.geom("table_top")
            half_size = max(self._model.geom_size[self._model.body_geomadr[body], :2].max() for body in bodies)
            limits = table.size[:2] - half_size
            if not np.isfinite(positions).all() or np.any(np.abs(positions - table.pos[:2]) > limits):
                raise ValueError("Every cube must fit on the table")
            for i, position in enumerate(positions):
                if np.any(np.all(np.abs(positions[:i] - position) < 2 * half_size, axis=1)):
                    raise ValueError("Cube positions must not overlap")
            candidate = mujoco.MjData(self._model)
            candidate.qpos[addresses[:, None] + [0, 1]] = positions
            mujoco.mj_forward(self._model, candidate)
            geom_bodies = self._model.geom_bodyid
            cube_bodies = set(bodies)
            if any(contact.dist < -0.001 and (
                geom_bodies[contact.geom1] in cube_bodies or geom_bodies[contact.geom2] in cube_bodies
            ) for contact in candidate.contact):
                raise ValueError("Cube positions must not intersect scene geometry")
        return dict(zip(addresses, positions))

    def step(self, controls: Mapping[str, float] | None = None, *, steps: int = 1) -> None:
        """Set named actuator targets, advance physics and refresh body poses."""
        steps = index(steps)
        if steps < 1:
            raise ValueError("steps must be positive")

        targets: dict[int, float] = {}
        for name, value in (controls or {}).items():
            actuator_id = self._model.actuator(name).id
            value = float(value)
            lower, upper = self._model.actuator_ctrlrange[actuator_id]
            if not np.isfinite(value) or (
                self._model.actuator_ctrllimited[actuator_id] and not lower <= value <= upper
            ):
                raise ValueError(f"Invalid control target for {name!r}: {value}")
            targets[actuator_id] = value

        for actuator_id, value in targets.items():
            self._data.ctrl[actuator_id] = value
        mujoco.mj_step(self._model, self._data, nstep=steps)
        mujoco.mj_forward(self._model, self._data)

    def get_ground_truth_pose(self, body: str) -> GroundTruthPose:
        """Read a world-frame pose in metres and WXYZ order for local evaluation."""
        state = self._data.body(body)
        return {"position": state.xpos.copy(), "quaternion_wxyz": state.xquat.copy()}

    def render_views(
        self, views: Iterable[str], width: int = 384, height: int = 384
    ) -> dict[str, NDArray[np.uint8]]:
        """Render named cameras as independent height-by-width RGB arrays."""
        cameras = {name: self._model.camera(name).id for name in views}
        if not cameras:
            return {}
        width, height = index(width), index(height)
        framebuffer = self._model.vis.global_
        if not (0 < width <= framebuffer.offwidth and 0 < height <= framebuffer.offheight):
            raise ValueError("Render dimensions must fit the scene's offscreen framebuffer")

        renderer = self._renderer
        if renderer is None or (renderer.width, renderer.height) != (width, height):
            self.close()
            renderer = mujoco.Renderer(self._model, width=width, height=height)
            self._renderer = renderer

        frames = {}
        for name, camera_id in cameras.items():
            renderer.update_scene(self._data, camera=camera_id)
            frames[name] = renderer.render()
        return frames

    def close(self) -> None:
        if self._renderer is not None:
            self._renderer.close()
            self._renderer = None

    def __enter__(self) -> EnvManager:
        return self

    def __exit__(self, exc_type, exc_value, traceback) -> None:
        self.close()
