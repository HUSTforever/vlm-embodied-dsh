"""Contact-checked manipulation skills for the tabletop scene."""

from __future__ import annotations

import math
from collections.abc import Callable
from time import monotonic
from .env_manager import CUBES, EnvManager
from .fault_injector import FaultInjector

import mujoco
import numpy as np
from numpy.typing import NDArray
from typing_extensions import TypedDict

ARM_JOINTS = ("base_yaw", "shoulder_pitch", "elbow_pitch", "wrist_pitch", "wrist_yaw")
ARM_ACTUATORS = ("base_position", "shoulder_position", "elbow_position", "wrist_pitch_position", "wrist_yaw_position")
FINGER_JOINTS = ("left_finger_slide", "right_finger_slide")
FINGER_ACTUATORS = ("left_finger_position", "right_finger_position")
Vector = NDArray[np.float64]


class SkillResult(TypedDict):
    success: bool
    duration_sec: float
    error_code: str | None


class _SkillFailure(Exception):
    def __init__(self, code: str) -> None:
        self.code = code
        super().__init__(code)


def _angle(value: float) -> float:
    return (value + math.pi) % (2 * math.pi) - math.pi


class Primitives:
    """Run one skill at a time on an EnvManager instance."""

    def __init__(self, env: EnvManager, fault_injector: FaultInjector | None = None) -> None:
        self._env = env
        self._model = env._model
        self._data = env._data
        self._ik_data = mujoco.MjData(self._model)
        self.fault_injector = fault_injector if fault_injector is not None else FaultInjector()
        arm_ids = [self._model.joint(name).id for name in ARM_JOINTS]
        self._qpos = self._model.jnt_qposadr[arm_ids]
        self._dofs = self._model.jnt_dofadr[arm_ids]
        self._lower, self._upper = self._model.jnt_range[arm_ids].T
        self._arm = np.array([self._model.actuator(name).id for name in ARM_ACTUATORS])
        self._fingers = np.array([self._model.actuator(name).id for name in FINGER_ACTUATORS])
        self._finger_bodies = tuple(self._model.body(name).id for name in ("left_finger", "right_finger"))
        self._drawer = np.array([self._model.actuator("drawer_position").id])
        self._tcp = self._model.site("grasp_center").id
        self._wrist = self._model.body("wrist").id
        self._table = self._model.geom("table_top").id
        self._zones = {name: self._model.geom(name).id for name in ("target_zone", "parking_zone")}
        self._deadline = math.inf
        self.applied_fault = None
        self.on_advance = None

    @property
    def drawer_position(self) -> float:
        return float(self._data.joint("drawer_slide").qpos[0])

    def open_drawer(self, *, timeout_sec: float = 30.0) -> SkillResult:
        return self._run(lambda: self._move_drawer(self._env.drawer_open_target), timeout_sec)

    def close_drawer(self, *, timeout_sec: float = 30.0) -> SkillResult:
        return self._run(lambda: self._move_drawer(0.0), timeout_sec)

    def pick_and_place(
        self, obj_name: str, target_zone: str, *, timeout_sec: float = 30.0
    ) -> SkillResult:
        def transfer() -> None:
            self._zone_id(target_zone)
            self._transfer(obj_name, None, target_zone)

        return self._run(transfer, timeout_sec)

    def pick(self, obj_name: str, *, timeout_sec: float = 30.0) -> SkillResult:
        return self._run(lambda: self._pick_body(obj_name, self.fault_injector.choose(("grip_slip",))), timeout_sec)

    def place(self, obj_name: str, target_zone: str, *, timeout_sec: float = 30.0) -> SkillResult:
        def release() -> None:
            self._zone_id(target_zone)
            body = self._cube_id(obj_name)
            if not self._holding(body):
                raise _SkillFailure("OBJECT_NOT_HELD")
            fault = self.fault_injector.choose(("place_offset",))
            self._put_body(obj_name, body, None, target_zone, self._tcp_position(), self._wrist_yaw(), fault)

        return self._run(release, timeout_sec)

    def stack(self, top_obj: str, base_obj: str, *, timeout_sec: float = 30.0) -> SkillResult:
        def transfer() -> None:
            self._cube_id(base_obj)
            if top_obj == base_obj:
                raise _SkillFailure("INVALID_TARGET")
            self._transfer(top_obj, base_obj)

        return self._run(transfer, timeout_sec)

    def reset_home(self, *, timeout_sec: float = 30.0) -> SkillResult:
        def home() -> None:
            self._grip(0.0)
            point = self._tcp_position()
            if point[2] < 0.84:
                point[2] += 0.05
                self._move(point, self._wrist_yaw())
            neutral = self._model.qpos0[self._qpos]
            self._drive(self._arm, neutral, 0.65, settle=0.25)
            if np.max(np.abs(self._data.qpos[self._qpos] - neutral)) > 0.035:
                raise _SkillFailure("MOTION_TRACKING")

        return self._run(home, timeout_sec)

    def is_placed(self, obj_name: str, zone: str = "target_zone") -> bool:
        body = self._cube_id(obj_name)
        position = self._data.xpos[body]
        target = self._data.geom_xpos[self._zone_id(zone)]
        return (
            np.linalg.norm(position[:2] - target[:2]) <= 0.025
            and any(
                self._table in (contact.geom1, contact.geom2)
                and body in (self._model.geom_bodyid[contact.geom1], self._model.geom_bodyid[contact.geom2])
                and contact.dist <= 0.001
                for contact in self._data.contact
            )
            and self._settled(body)
        )

    def is_held(self, name: str) -> bool:
        return self._holding(self._cube_id(name))

    def is_home(self) -> bool:
        return bool(np.max(np.abs(self._data.qpos[self._qpos] - self._model.qpos0[self._qpos])) < 0.035
                    and all(self._data.joint(name).qpos[0] < 0.005 for name in FINGER_JOINTS))

    def _zone_id(self, name: str) -> int:
        if name not in self._zones:
            raise _SkillFailure("UNKNOWN_ZONE")
        return self._zones[name]

    def is_stacked(self, top_obj: str, base_obj: str) -> bool:
        top, base = self._cube_id(top_obj), self._cube_id(base_obj)
        displacement = self._data.xpos[top] - self._data.xpos[base]
        return (
            top != base
            and np.linalg.norm(displacement[:2]) <= 0.018
            and abs(displacement[2] - self._half_height(top) - self._half_height(base)) <= 0.006
            and self._touching(top, base)
            and self._settled(top)
            and self._settled(base)
        )

    def _run(self, action: Callable[[], None], timeout_sec: float) -> SkillResult:
        start = monotonic()
        self.applied_fault = None
        simulation_time = self._data.time
        self._deadline = start + timeout_sec
        error = None
        try:
            if not math.isfinite(timeout_sec) or timeout_sec <= 0:
                raise _SkillFailure("INVALID_TIMEOUT")
            self._check_deadline()
            action()
            self._check_deadline()
        except _SkillFailure as failure:
            error = failure.code
        finally:
            self._deadline = math.inf
            if self._data.time != simulation_time:
                mujoco.mj_forward(self._model, self._data)
        return {"success": error is None, "duration_sec": monotonic() - start, "error_code": error}

    def _check_deadline(self) -> None:
        if monotonic() >= self._deadline:
            raise _SkillFailure("TIMEOUT")

    def _advance(self, steps: int) -> None:
        self._check_deadline()
        mujoco.mj_step(self._model, self._data, nstep=steps)
        if self.on_advance is not None:
            self.on_advance()

    def _drive(self, actuators: NDArray, target: Vector, seconds: float, *, settle: float = 0.0) -> None:
        self._check_deadline()
        start = self._data.ctrl[actuators].copy()
        interval = 5 * self._model.opt.timestep
        frames = max(1, math.ceil(seconds / interval))
        for frame in range(1, frames + 1):
            self._check_deadline()
            u = frame / frames
            blend = u**3 * (10 + u * (-15 + 6 * u))
            self._data.ctrl[actuators] = start + blend * (target - start)
            self._advance(5)
        self._wait(settle)

    def _wait(self, seconds: float) -> None:
        for _ in range(math.ceil(seconds / (5 * self._model.opt.timestep))):
            self._advance(5)
        mujoco.mj_forward(self._model, self._data)

    def _move_drawer(self, target: float) -> None:
        self._drive(self._drawer, np.array([target]), 0.55, settle=0.30)
        if abs(self.drawer_position - target) > 0.009:
            raise _SkillFailure("DRAWER_BLOCKED")

    def _tcp_position(self) -> Vector:
        return self._data.site_xpos[self._tcp].copy()

    def _wrist_yaw(self) -> float:
        rotation = self._data.xmat[self._wrist]
        return math.atan2(rotation[3], rotation[0])

    def _inverse_kinematics(self, goal: Vector, yaw: float) -> Vector:
        data = self._ik_data
        data.qpos[:] = self._data.qpos
        q = data.qpos[self._qpos].copy()
        jac_position = np.zeros((3, self._model.nv))
        # The shoulder, elbow, and pitch axes share the base's rotated Y axis.
        # With their sum at zero, the base and wrist yaw compose about world Z.
        joint_angles = np.array([[0, 1, 1, 1, 0], [1, 0, 0, 0, 1]]) * 0.13
        damping = np.eye(5) * 0.008**2
        for _ in range(150):
            self._check_deadline()
            data.qpos[self._qpos] = q
            mujoco.mj_kinematics(self._model, data)
            mujoco.mj_comPos(self._model, data)
            point = data.site_xpos[self._tcp]
            translation = goal - point
            angles = np.array([-q[1:4].sum(), _angle(yaw - q[0] - q[4])])
            if np.linalg.norm(translation) < 0.0015 and np.max(np.abs(angles)) < 0.025:
                return q
            mujoco.mj_jac(self._model, data, jac_position, None, point, self._wrist)
            jacobian = np.vstack((jac_position[:, self._dofs], joint_angles))
            error = np.r_[translation, 0.13 * angles]
            step = jacobian.T @ np.linalg.solve(jacobian @ jacobian.T + damping, error)
            q = np.clip(q + np.clip(step, -0.14, 0.14), self._lower, self._upper)
        raise _SkillFailure("UNREACHABLE")

    def _move(self, point: Vector, yaw: float) -> None:
        joints = self._inverse_kinematics(point, yaw)
        self._drive(self._arm, joints, 0.68, settle=0.16)
        if np.linalg.norm(self._tcp_position() - point) > 0.008:
            raise _SkillFailure("MOTION_TRACKING")

    def _grip(self, aperture: float, *, seconds: float = 0.13, settle: float = 0.16) -> None:
        self._drive(self._fingers, np.full(2, aperture), seconds, settle=settle)

    def _retract_xy(self, point: Vector) -> None:
        mount = self._data.body("arm_mount").xpos[:2]
        point[:2] = mount + 0.9 * (point[:2] - mount)

    def _approach(self, hover: Vector, yaw: float) -> None:
        entry = hover.copy()
        entry[2] = max(entry[2], self._tcp_position()[2])
        try:
            self._move(entry, yaw)
        except _SkillFailure as failure:
            if failure.code != "UNREACHABLE" or entry[2] <= hover[2] + 0.006:
                raise
            self._retract_xy(entry)
            self._move(entry, yaw)
        if np.linalg.norm(entry - hover) > 0.006:
            self._move(hover, yaw)

    def _cube_id(self, name: str) -> int:
        if name not in CUBES:
            raise _SkillFailure("UNKNOWN_OBJECT")
        return self._model.body(name).id

    def _half_height(self, body: int) -> float:
        return float(self._model.geom_size[self._model.body_geomadr[body], 2])

    def _touching(self, first: int, second: int) -> bool:
        for contact in self._data.contact:
            bodies = (self._model.geom_bodyid[contact.geom1], self._model.geom_bodyid[contact.geom2])
            if first in bodies and second in bodies and contact.dist <= 0.001:
                return True
        return False

    def _holding(self, body: int) -> bool:
        return all(self._touching(body, finger) for finger in self._finger_bodies)

    def _settled(self, body: int) -> bool:
        return (
            self._data.xmat[body, 8] >= 0.97
            and np.linalg.norm(self._data.cvel[body, 3:]) < 0.03
            and not any(self._touching(body, finger) for finger in self._finger_bodies)
        )

    def _transfer(self, obj_name: str, base_obj: str | None, zone: str = "target_zone") -> None:
        fault = self.fault_injector.choose()
        body, hover, yaw = self._pick_body(obj_name, fault)
        self._put_body(obj_name, body, base_obj, zone, hover, yaw, fault)

    def _pick_body(self, obj_name, fault):
        body = self._cube_id(obj_name)
        if any(self._holding(self._cube_id(cube)) for cube in CUBES):
            raise _SkillFailure("GRIPPER_OCCUPIED")
        start = self._data.xpos[body].copy()
        orientation = self._data.xmat[body]
        yaw = math.atan2(orientation[3], orientation[0])
        # A cube has an equivalent grasp every quarter turn.
        yaw = (yaw + math.pi / 4) % (math.pi / 2) - math.pi / 4
        self._grip(0.0)
        grasp = start + [0, 0, 0.002]
        hover = grasp + [0, 0, 0.07]
        self._approach(hover, yaw)
        self._move(grasp, yaw)
        self._grip(0.034)
        if not self._holding(body):
            raise _SkillFailure("NO_GRASP")
        self._move(hover, yaw)
        if not self._holding(body) or self._data.xpos[body, 2] - start[2] < 0.04:
            raise _SkillFailure("DROPPED")
        if fault == "grip_slip":
            self.applied_fault = fault
            self._grip(0.0, seconds=0.02, settle=0.40)
            raise _SkillFailure("GRIP_SLIP")
        return body, hover, yaw

    def _put_body(self, obj_name, body, base_obj, zone, hover, yaw, fault):
        if base_obj is None:
            destination = self._data.geom_xpos[self._zone_id(zone)].copy()
            destination[2] = self._data.geom_xpos[self._table, 2] + self._model.geom_size[self._table, 2]
        else:
            base = self._cube_id(base_obj)
            destination = self._data.xpos[base].copy()
            destination[2] += self._half_height(base)
        destination[2] += self._half_height(body)
        if fault == "place_offset":
            dx, dy = self.fault_injector.placement_offset()
            handle = self._data.geom("drawer_handle").xpos
            if abs(destination[0] - handle[0]) < 0.20 and abs(destination[1] - handle[1]) < 0.12:
                # Keep the perturbed drop away from the cabinet opening.
                dy = -abs(dy)
            destination[:2] += (dx, dy)

        offset = self._data.xpos[body] - self._tcp_position()
        release = destination - offset + [0, 0, 0.005]
        over = release.copy()
        over[2] = max(hover[2], release[2] + 0.045)
        lifted = self._tcp_position()
        if over[2] > lifted[2] + 0.006:
            reach = lifted.copy()
            lifted[2] = over[2]
            try:
                self._move(lifted, yaw)
            except _SkillFailure as failure:
                if failure.code != "UNREACHABLE":
                    raise
                # Retract at the existing clearance before lifting at full extension.
                self._retract_xy(reach)
                self._move(reach, yaw)
                reach[2] = lifted[2]
                self._move(reach, yaw)
        self._move(over, yaw)
        if not self._holding(body):
            raise _SkillFailure("DROPPED")
        # The cube may settle a few millimeters between the fingers during transit.
        offset = self._data.xpos[body] - self._tcp_position()
        release = destination - offset + [0, 0, 0.005]
        self._move(release, yaw)
        if not self._holding(body):
            raise _SkillFailure("DROPPED")
        if fault == "place_offset":
            self.applied_fault = fault
        self._grip(0.0)
        self._move(over, yaw)
        if base_obj is not None or zone == "target_zone":
            # Move the open jaws out of the verification sightline before ending the skill.
            clearance = over.copy()
            clearance[0] -= 0.07
            self._move(clearance, yaw)
        self._wait(0.35)
        succeeded = self.is_placed(obj_name, zone) if base_obj is None else self.is_stacked(obj_name, base_obj)
        if not succeeded:
            raise _SkillFailure("PLACE_OFFSET" if fault == "place_offset" else "PLACEMENT_FAILED")
