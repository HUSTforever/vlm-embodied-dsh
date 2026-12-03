"""Evaluation-only skill and video trace written by the simulator thread."""

import json
from pathlib import Path

from PIL import Image

from .env_manager import EnvManager


class TrialRecording:
    def __init__(self, directory: str, env: EnvManager, video: bool) -> None:
        self.directory = Path(directory)
        self.directory.mkdir(parents=True, exist_ok=True)
        self.env = env
        self.video = video
        self.skill_index = 0
        self.frame_index = 0
        self.last_frame_time = -1.0
        self.skill = ""
        self.args: dict[str, str] = {}
        self.revision = 0
        if video:
            (self.directory / "frames").mkdir(exist_ok=True)

    def _append(self, name, data):
        with (self.directory / name).open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(data, ensure_ascii=False) + "\n")

    def begin_skill(self, skill, args, revision):
        self.skill_index += 1
        self.skill = skill
        self.args = dict(args)
        self.revision = revision
        self.capture(revision, "start")

    def finish_skill(self, objective, achieved, fault, result):
        self._append("skills.jsonl", {
            "index": self.skill_index, "before_revision": self.revision,
            "skill": self.skill, "args": self.args, "objective": objective, "achieved": bool(achieved),
            "fault": fault, "result": result,
        })
        self.capture(self.revision, "end", fault)

    def sample(self, fault):
        if self.video and self.env.time - self.last_frame_time >= 0.125:
            self.capture(self.revision, "motion", fault)

    def capture(self, revision, phase, fault=None):
        if not self.video:
            return
        frames = self.env.render_views(("third_person", "wrist"))
        image = Image.new("RGB", (768, 384))
        image.paste(Image.fromarray(frames["third_person"]), (0, 0))
        image.paste(Image.fromarray(frames["wrist"]), (384, 0))
        self.frame_index += 1
        filename = f"frames/{self.frame_index:05d}.jpg"
        image.save(self.directory / filename, quality=87)
        self.last_frame_time = self.env.time
        self._append("frames.jsonl", {
            "path": filename, "index": self.skill_index, "revision": revision, "phase": phase,
            "fault": fault, "simulation_time": self.env.time,
        })
