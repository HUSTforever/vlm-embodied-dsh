"""Build a demonstration from simulator motion frames and the verified execution tree."""

from pathlib import Path
from collections import defaultdict, deque
import json
import textwrap

import imageio.v2 as imageio
import numpy as np
from PIL import Image, ImageDraw, ImageFont


def _jsonl(path):
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def _overlay(path, heading, caption):
    with Image.open(path) as source:
        canvas = Image.new("RGB", (768, 480), (19, 26, 34))
        canvas.paste(source.convert("RGB"), (0, 32))
    draw = ImageDraw.Draw(canvas)
    title, detail = ImageFont.load_default(size=17), ImageFont.load_default(size=15)
    draw.text((12, 7), "THIRD PERSON", font=title, fill=(220, 232, 245))
    draw.text((396, 7), "WRIST", font=title, fill=(220, 232, 245))
    draw.text((12, 421), heading, font=title, fill=(112, 221, 207))
    caption = textwrap.shorten(caption.encode("ascii", "replace").decode(), width=185, placeholder=" ...")
    for index, line in enumerate(textwrap.wrap(caption, width=99)):
        draw.text((12, 443 + index * 16), line, font=detail, fill=(226, 234, 242))
    return np.asarray(canvas)


def make_demo(trial: dict, output: Path) -> bool:
    """Encode only recorded fault episodes with a verified recovery of the same objective."""
    directory = Path(trial["directory"])
    frames_path = directory / "frames.jsonl"
    trees = sorted((directory / "dsh" / "execution-tree").glob("*.jsonl"))
    if not frames_path.exists() or not trees:
        return False
    skills = _jsonl(directory / "skills.jsonl")
    nodes = _jsonl(trees[0])
    def key(revision, skill, args):
        return revision, skill, tuple(sorted(args.items()))

    attempts = defaultdict(deque)
    for node in nodes:
        attempt = node.get("attempt")
        if attempt and attempt["before_revision"] is not None:
            attempts[key(attempt["before_revision"], attempt["skill_name"], attempt["args"])].append(node)
    verified = {}
    for event in skills:
        matching = attempts.get(key(event["before_revision"], event["skill"], event["args"]))
        if matching:
            verified[event["index"]] = matching.popleft()
    selected = None
    for event in skills:
        node = verified.get(event["index"], {})
        if (not event["fault"] or event["achieved"] or node.get("kind") != "failure"
                or node.get("attempt", {}).get("verifier_error")):
            continue
        recovered = next((later for later in skills
                          if later["index"] > event["index"] and later["objective"] == event["objective"]
                          and later["achieved"] and
                          verified.get(later["index"], {}).get("kind") == "checkpoint"), None)
        if recovered:
            selected = event, node, recovered
            break
    if selected is None:
        return False

    fault, failed_node, recovered = selected
    output.parent.mkdir(parents=True, exist_ok=True)
    frames = _jsonl(frames_path)
    end = min(recovered["index"] + 1, max(frame["index"] for frame in frames))
    with imageio.get_writer(output, fps=8, codec="libx264", quality=8) as writer:
        for frame in frames:
            index = frame["index"]
            if index > end:
                break
            image = directory / frame["path"]
            heading, caption = "PLAN / EXECUTE", "Simulated tabletop task"
            repeats = 1
            if index == fault["index"] and frame.get("fault"):
                heading, caption = "FAULT / " + fault["fault"].upper(), f"Interrupted objective: {fault['objective']}"
                if frame["phase"] == "end":
                    writer.append_data(_overlay(image, heading, caption))
                    heading, caption = "VISUAL VERIFY / RECOVERY EFFORT HIGH", failed_node["reason"]
                    repeats = 18
            elif fault["index"] < index <= recovered["index"]:
                heading = "REPLAN / EXECUTE" if index < recovered["index"] else "CORRECTIVE ACTION"
                caption = next((item["skill"] for item in skills if item["index"] == index), "")
                if index == recovered["index"] and frame["phase"] == "end":
                    heading = "OBJECTIVE RECOVERED / CHECKPOINT"
                    caption = verified[recovered["index"]]["reason"]
                    repeats = 18
            elif frame["phase"] == "initial":
                repeats = 8
            rendered = _overlay(image, heading, caption)
            for _ in range(repeats):
                writer.append_data(rendered)
    with imageio.get_reader(output) as reader:
        frame = reader.get_data(0)
        if frame.shape != (480, 768, 3) or reader.count_frames() < 12:
            raise RuntimeError(f"Invalid encoded demo {output}")
    return True
