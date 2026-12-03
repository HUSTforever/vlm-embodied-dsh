# OpenArm 工具包调用说明

项目自有的 `openarm-dsh-tools` 提供 Python SDK、命令行和 DSH 工具。三种入口共用 `/api/openarm/v1/tools/` 的仿真接口，保留同一套动作和物理判据。

## 安装与启动

从项目根目录安装到已准备好的 Python 3.11 虚拟环境。

```bash
uv pip install --python .venv/bin/python -e .
```

在新的虚拟环境中可用 `uv pip install -e '.[simulation]'` 安装仿真依赖。用 `uv build --wheel` 可以构建供其他 Python 环境安装的 wheel。场景资产通过服务器的 `--source` 参数指定。

用本机 OpenArm 场景启动 MuJoCo 桥。默认地址是 `127.0.0.1:8022`。

```bash
MUJOCO_GL=egl .venv/bin/openarm-tools serve --source "$HOME/cx/pi0.5/openarm_bimanual_stack"
```

## CLI 拍照

```bash
.venv/bin/openarm-tools capture_scene --images-dir outputs/openarm-tools/photos
```

CLI 默认剥离回执中的 Base64；需要保存图片时传 `--images-dir`，PNG 会写入该目录。

## Python 调用

```python
from openarm_tools import OpenArmTools

kit = OpenArmTools()
scene = kit.capture_scene()
x, y, z = scene["state"]["arms"]["right"]["tcp_m"]

receipt = kit.move(
    revision=scene["state"]["revision"],
    arm="right",
    x=x, y=y, z=z + 0.09,  # 从默认仿真初态抬高右手
    orientation="keep",
)
if not receipt["success"]:
    raise RuntimeError(receipt["error_code"])
print(receipt["state"]["revision"])
```

- `arm` 取 `"right"` 或 `"left"`，`x`、`y`、`z` 为绝对坐标。
- `orientation="keep"` 保持当前腕部朝向；`orientation="down"` 时用 `yaw_deg` 指定偏航。
- `gripper=0` 闭爪，`gripper=1` 开爪。闭爪要求到达低位抓取点。省略参数时保持夹爪原命令。
- 每次调用后从回执的 `state.revision` 读取新 revision，下一次调用继续使用它。
- 所有工具返回 `dict`；`capture_scene`、`move`、`hold` 含 PNG Base64，`finish` 结束任务。
- `reset(seed=3)` 和命令行 `reset --seed 3` 是操作员重置接口。DSH 的工具白名单为下表四项。

| 工具 | 关键参数 | 用途 |
| --- | --- | --- |
| `capture_scene` | 无 | 拍照并返回状态、revision 和图片 |
| `move` | `revision`、`arm`、`x/y/z`、`orientation`、`yaw_deg`、`gripper` | 单臂笛卡尔移动，可带朝向与夹爪命令 |
| `hold` | `revision` | 保持 50 个动作帧并返回双手物理判定和照片 |
| `finish` | `revision` | 提交最新保持回执，返回 `verified` |

## DSH 调用

使用 Node.js 24，并将模型密钥放入当前环境。

```bash
export DEEPSEEK_API_KEY=...
BIARM_BACKEND=openarm-tools node agent/run-biarm.mjs \
  "观察照片，用右手夹起红块、左手夹起蓝块并同时保持。"
```

Python SDK 不读取模型密钥；只有 DSH 使用环境变量 `DEEPSEEK_API_KEY`。

可选 π₀.₅ 先验的策略服务启动方式见 [agent/BIARM_WAYPOINTS.md#运行](../agent/BIARM_WAYPOINTS.md#运行)。

## 复现评测

```bash
.venv/bin/python -m eval.run_openarm_tools --mode both --out outputs/openarm-tools/new
cat outputs/openarm-tools/new/summary.json
```

`--mode sdk` 只评测 Python 调用链。携带 `--mode dsh` 或 `--mode both` 时，命令从当前环境读取模型凭据。评测独占一个仿真桥，并按种子分别保存调用日志、终态和照片。成功要求工具的 `finish` 和独立读取的物理终态均通过。
