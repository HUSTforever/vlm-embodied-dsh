"""Standard-library client for the versioned OpenArm simulation API."""

from __future__ import annotations

import http.client
import json
import math
from contextlib import closing
from typing import Literal, NotRequired, TypedDict, cast
from urllib.parse import urlsplit

API = "/api/openarm/v1"
DEFAULT_URL = "http://127.0.0.1:8022"
MAX_REPLY_BYTES = 8 * 1024 * 1024
Arm = Literal["left", "right"]
Orientation = Literal["keep", "down"]


class ArmState(TypedDict):
    tcp_m: list[float]
    joint_rad: list[float]
    opening: float
    lifted: bool
    bilateral_contact: bool


class State(TypedDict):
    revision: int
    seed: int
    table_z: float
    step: int
    sim_time_sec: float
    policy: str
    fault: str | None
    hold_steps: int
    arms: dict[Arm, ArmState]


class Frame(TypedDict):
    view: str
    revision: int
    png_base64: str


class Target(TypedDict):
    xy_m: list[float]
    pixel_uv: list[float]
    source: Literal["current_rgb", "last_clear_rgb"]
    anchor_revision: int


class Observation(TypedDict):
    state: State
    frames: list[Frame]
    rgb_targets: dict[str, Target]


class Receipt(TypedDict):
    state: State
    success: bool
    error_code: str | None
    chunk_count: int
    frames_per_chunk: int
    pi05_calls: int
    frames: NotRequired[list[Frame]]
    rgb_targets: NotRequired[dict[str, Target]]
    position_error_m: NotRequired[float]
    pose_reached: NotRequired[bool]
    gripper_attempted: NotRequired[bool]
    hold_verified: NotRequired[bool]
    verified: NotRequired[bool]


class ToolTransportError(RuntimeError):
    """An HTTP or protocol failure with no usable tool receipt."""


class OpenArmTools:
    """Call a locally running OpenArm simulation from Python."""

    def __init__(self, url: str = DEFAULT_URL, *, timeout_sec: float = 45):
        address = urlsplit(url)
        if (address.scheme != "http" or address.hostname != "127.0.0.1"
                or address.username is not None or address.password is not None
                or address.path not in ("", "/") or address.query or address.fragment):
            raise ValueError("expected a loopback HTTP origin, such as http://127.0.0.1:8022")
        if not math.isfinite(timeout_sec) or timeout_sec <= 0:
            raise ValueError("timeout_sec must be finite and positive")
        port = address.port if address.port is not None else 80
        if port < 1:
            raise ValueError("OpenArm bridge port must be between 1 and 65535")
        self.url = f"http://127.0.0.1:{port}"
        self._port = port
        self._timeout = timeout_sec

    def _request(self, path: str, payload: dict | None = None) -> dict:
        data = None if payload is None else json.dumps(payload, allow_nan=False).encode()
        headers = {"Accept": "application/json"}
        if data is not None:
            headers["Content-Type"] = "application/json"
        try:
            with closing(http.client.HTTPConnection("127.0.0.1", self._port, timeout=self._timeout)) as connection:
                connection.request("GET" if data is None else "POST", API + path, body=data, headers=headers)
                response = connection.getresponse()
                if response.status != 200:
                    raise ToolTransportError(f"OpenArm bridge returned HTTP {response.status} for {path}")
                raw = response.read(MAX_REPLY_BYTES + 1)
        except (OSError, http.client.HTTPException) as error:
            raise ToolTransportError(f"OpenArm request failed for {path}: {type(error).__name__}") from error
        if len(raw) > MAX_REPLY_BYTES:
            raise ToolTransportError("OpenArm response exceeded the size limit")
        try:
            receipt = json.loads(raw)
        except (UnicodeError, json.JSONDecodeError) as error:
            raise ToolTransportError("OpenArm response was not valid JSON") from error
        if not isinstance(receipt, dict):
            raise ToolTransportError("OpenArm response was not an object")
        return receipt

    def reset(self, *, seed: int) -> State:
        """Reset the simulator as its operator and return the new state."""
        return cast(State, self._request("/reset", {"seed": seed}))

    def capture_scene(self) -> Observation:
        return cast(Observation, self._request("/tools/capture_scene"))

    def move(
        self, *, revision: int, arm: Arm, x: float, y: float, z: float,
        orientation: Orientation = "keep", yaw_deg: float | None = None,
        gripper: Literal[0, 1] | None = None,
    ) -> Receipt:
        """Move one arm and optionally apply an opening after arrival."""
        payload = dict(revision=revision, arm=arm, x=x, y=y, z=z, orientation=orientation)
        if yaw_deg is not None:
            payload["yaw_deg"] = yaw_deg
        if gripper is not None:
            payload["gripper"] = gripper
        return cast(Receipt, self._request("/tools/move", payload))

    def hold(self, *, revision: int) -> Receipt:
        return cast(Receipt, self._request("/tools/hold", {"revision": revision}))

    def finish(self, *, revision: int) -> Receipt:
        return cast(Receipt, self._request("/tools/finish", {"revision": revision}))
