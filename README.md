# VLM Embodied DSH 仿真场景

桌面场景使用简化单臂、可驱动平行夹爪、滑轨抽屉、红绿蓝三块自由方块，以及黄色目标放置区。

OpenArm 双臂抓取使用 Isaac Lab 场景，可通过 DSH 调用本机微调的 π₀.₅。见 [双臂 π₀.₅ 的运行与评测](agent/BIARM_PI05.md)。

逐点闭环抓取使用 OpenArm MuJoCo 场景。DSH 读取当前与历史照片，发出笛卡尔目标，下层按 50 帧生成动作。见 [逐点抓取与仿真验收](agent/BIARM_WAYPOINTS.md)。

自有的 OpenArm 工具包支持 Python、命令行和 DSH。见 [安装、调用与成功率评测](docs/openarm_tools_usage.md)。

项目源码、配置、测试和精简评测报告使用 Git 管理。每次验证后的改动独立提交。虚拟环境、DSH 会话、凭据、模型权重和原始仿真产物保存在本地。

## 环境与验收

```bash
uv venv .venv --python 3.11
uv pip install --python .venv/bin/python -r requirements.txt
env -u DISPLAY -u WAYLAND_DISPLAY MUJOCO_GL=egl \
  .venv/bin/python -m unittest discover -s tests -p test_sim_render.py -v
```

通过测试后，`outputs/test_views/` 中会有 `third_person.png`、`wrist.png` 和 `side_view.png`。具备 OSMesa 后端的机器也可将 `MUJOCO_GL` 设为 `osmesa`。

## 仿真接口

```python
from sim_bridge.env_manager import EnvManager

with EnvManager() as sim:
    sim.reset()
    sim.step({"drawer_position": 0.12}, steps=400)
    images = sim.render_views(["third_person", "wrist", "side_view"])
```

`render_views` 按相机名返回 RGB 数组，形状为 `(height, width, 3)`，默认分辨率为 384 × 384。`get_ground_truth_pose(body)` 提供本地评测和故障注入所需的世界坐标与 WXYZ 四元数。VLM 观察接口使用 RGB 图像。

## 原子技能与故障注入

`Primitives(sim)` 提供 `open_drawer()`、`close_drawer()`、`pick_and_place(obj_name, target_zone)`、`stack(top_obj, base_obj)` 和 `reset_home()`。目标区名为 `target_zone`，方块名为 `red_cube`、`green_cube` 和 `blue_cube`。技能返回 `success`、`duration_sec` 和 `error_code`。抽屉技能驱动场景内的滑轨执行器，`reset_home()` 将机械臂和夹爪归位。抓取和堆叠使用 MuJoCo 接触及物体位置判定结果。

故障默认关闭。开启后，`probability` 默认为 0.25，每次抓放或堆叠抽样一次。可用 `kind` 固定为 `grip_slip` 或 `place_offset`，省略时在两种故障间随机选择。`grip_slip` 在抬起后打开夹爪，`place_offset` 修改放置目标的 XY 坐标。

## HTTP 和 WebSocket

```bash
MUJOCO_GL=egl .venv/bin/python -m uvicorn sim_bridge.server:app --host 127.0.0.1 --port 8000
```

| 接口 | 用法 |
| --- | --- |
| `POST /reset` | 接收可选的 `layout`、`seed`、`task` 和 `faults`。 |
| `GET /obs` | 返回带版本号的三个 Base64 PNG、关节角和夹爪开度。 |
| `POST /exec_skill` | 接收 `skill`、`args` 和可选的 `timeout_sec`。超时时返回 `error_code: "TIMEOUT"` 并停止继续步进。 |
| `GET /eval_state` | 返回真值位姿、放置和接触检查、完成度。请求头 `X-Eval-Token` 使用服务启动时设置的 `SIM_EVAL_TOKEN`。 |
| `WS /ws` | 连接时推送观测，场景变化后推送新版本。发送 `{"type":"obs"}` 可主动刷新。 |

`layout` 可用 `"default"`、`"shuffled"` 或方块名到 `[x, y]` 米制坐标的映射。`seed` 控制洗牌和故障采样。`task` 支持 `sequence`、`place`、`stack`、`drawer_open` 和 `drawer_closed`。默认的 `sequence` 要求先开抽屉，再把方块放进目标区，在该方块上堆叠，最后关抽屉。

可复现滑落的重置请求体为 `{"seed":42,"faults":{"enabled":true,"probability":1,"kind":"grip_slip"}}`。随后可执行 `{"skill":"pick_and_place","args":{"obj_name":"red_cube","target_zone":"target_zone"},"timeout_sec":3}`。

运行全部无头验收：

```bash
env -u DISPLAY -u WAYLAND_DISPLAY MUJOCO_GL=egl .venv/bin/python -m unittest discover -s tests -v
```

## 上层 Agent

Cordis 插件、DeepSeek-V4.1-Flash 启动命令和真闭环验收见 [Agent 说明](agent/README.md)。

三组消融实验、固定种子和 MP4 生成见 [评测说明](eval/README.md)。
