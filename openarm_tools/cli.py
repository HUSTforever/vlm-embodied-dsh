"""Command-line interface for the OpenArm tool package."""

from __future__ import annotations

import argparse
import base64
import json
import sys
from pathlib import Path

from .client import DEFAULT_URL, OpenArmTools, ToolTransportError


def report_payload(payload: dict, images_dir: Path | None = None) -> dict:
    """Return a JSON-friendly receipt and optionally save its actual frames."""
    if "frames" not in payload:
        return payload
    frames = []
    for frame in payload["frames"]:
        raw = frame["png_base64"]
        view, revision = frame["view"], frame["revision"]
        if view not in ("top", "wrist_left", "wrist_right", "previous_top") or type(revision) is not int or revision < 1:
            raise ToolTransportError("OpenArm response contained an invalid frame name")
        info = {"view": view, "revision": revision}
        if images_dir is not None:
            images_dir.mkdir(parents=True, exist_ok=True)
            path = images_dir / f"{revision}-{view}.png"
            path.write_bytes(base64.b64decode(raw, validate=True))
            info["path"] = str(path.resolve())
        frames.append(info)
    return {**payload, "frames": frames}


def main(argv: list[str] | None = None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    if argv and argv[0] == "serve":
        from sim_bridge.openarm_waypoints import main as serve

        serve(argv[1:], prog="openarm-tools serve")
        return 0

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", default=DEFAULT_URL, help="OpenArm simulation bridge origin")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("serve", help="start the OpenArm simulation bridge")
    reset = commands.add_parser("reset", help="reset the simulated layout")
    reset.add_argument("--seed", type=int, required=True)
    capture = commands.add_parser("capture_scene", help="capture the current scene")
    move = commands.add_parser("move", help="execute a Cartesian waypoint")
    hold = commands.add_parser("hold", help="hold and check both lifted grips")
    finish = commands.add_parser("finish", help="submit the latest verified hold")
    for tool in (capture, move, hold):
        tool.add_argument("--images-dir", type=Path, help="directory for returned PNG images")
    for tool in (move, hold, finish):
        tool.add_argument("--revision", type=int, required=True)
    move.add_argument("--arm", choices=("left", "right"), required=True)
    for axis in ("x", "y", "z"):
        move.add_argument(f"--{axis}", type=float, required=True)
    move.add_argument("--orientation", choices=("keep", "down"), default="keep")
    move.add_argument("--yaw-deg", type=float)
    move.add_argument("--gripper", type=int, choices=(0, 1))
    args = vars(parser.parse_args(argv))
    command, url = args.pop("command"), args.pop("url")
    images = args.pop("images_dir", None)
    try:
        client = OpenArmTools(url)
        payload = getattr(client, command)(**args)
        print(json.dumps(report_payload(payload, images), ensure_ascii=False, indent=2))
    except (OSError, ValueError, ToolTransportError) as error:
        print(f"openarm-tools: {error}", file=sys.stderr)
        return 2
    return int(payload.get("success") is False)
