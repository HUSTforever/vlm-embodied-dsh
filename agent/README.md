# MuJoCo 具身 Agent

Agent 通过独立 DeepSeek Harness 源码检出中的 Cordis CLI 启动。需要 Node.js 24.9 或更高版本、已构建的同级 `deepseek-harness` 检出，以及导出的 `DEEPSEEK_API_KEY`。可用 `DSH_SOURCE` 指定另一份同版本检出。Agent 的 profile、会话和图片存放在项目的 `agent/.dsh-embodied/`。

## 启动

从项目根目录启动 Python Bridge：

```bash
MUJOCO_GL=egl .venv/bin/python -m uvicorn sim_bridge.server:app --host 127.0.0.1 --port 8000
```

在另一终端运行 Agent：

```bash
node agent/run.mjs "打开抽屉并把红色方块放到目标区"
```

模型路由使用 DeepSeek-V4.1-Flash 的 API ID `deepseek-flash`。Bridge 地址默认为 `http://127.0.0.1:8000`，可用 `MUJOCO_BRIDGE_URL` 选择另一个回环端口。

## 工具和护栏

| 工具 | 参数与返回值 |
| --- | --- |
| `observe_scene` | `views` 选择 `third_person`、`wrist`、`side_view` 中至少一个，返回图片及机器人状态。 |
| `execute_skill` | `skill_name`、`args` 和 `timeout_sec`。返回 Bridge 的 `success`、`duration_sec` 和 `error_code`。 |
| `get_robot_state` | 返回关节角、夹爪开度和当前场景版本。 |

Cordis 的 `agent/pre-step` 将最新三视角作为图片附件放入模型上下文。模型请求重试前，会检查场景版本并补充变化后的画面。`tools/pre-execute` 校验技能签名、方块白名单、目标区和最多 15 秒的超时。一个 Agent 连续三次执行相同动作失败后，第四次会收到可见的 `LOOP_DETECTED`。观察操作保留失败记录，成功的技能或不同技能参数的一次失败会中断该连续记录。真值评测由测试脚本用独立评测令牌获取。

## 验收

```bash
npm --prefix agent test
node agent/tests/smoke.mjs
```

真实模型验收会启动并关闭一个临时 Bridge，需要可用的回环端口和 API 凭据。脚本逐步核对 DSH 三视角记录、工具结果和 MuJoCo 状态。每次运行的输出保存在 `outputs/agent_smoke/` 下的独立目录。

## 自适应闭环

[tabletop_ops.md](skills/tabletop_ops.md) 在 Agent 启动时加载为运行时 System Prompt。每次技能分发前记录场景版本，独立 Flash 校验使用执行后的两张图。堆叠使用 `side_view` 和 `third_person` 来核对垂直层序及接触，其余动作使用 `third_person` 和 `wrist`。校验关闭推理并使用 150 Token 上限。技能须同时通过视觉和物理判定。黄色目标区的方块中心须落在 25 mm 标定环内，放置后夹爪侧退以露出方块。验证失败会报告原因，计划返回最近的已验证节点，并依据当前画面决定恢复动作。计划回溯保留当前仿真物理状态。

执行树写入 `agent/.dsh-embodied/execution-tree/`，验收使用独立会话目录。失败节点和重试节点通过 checkpoint ID 与 `retry_of` 关联。每个规划步骤最多放行一次技能，规划输出上限为 1,400 Token。每个恢复阶段只允许首次规划使用 `high`，后续回到 `low`。完整组在失败重试期间也每轮卸载历史图像，并用 DSH Session 投影将旧失败的工具交换压成单行 JSON，原始事件保留供审计。

评测运行器通过 `EMBODIED_TASK_OBJECTIVES` 声明顺序语义检查点。若物理成功的独立抓取被视觉误拒，后来对同一方块的独立放置通过校验，该动作的持物前置条件可确认抓取里程碑。移动已验证的堆叠层会撤销受影响的检查点。最后一个声明的检查点通过后，原生工具链结束当前 turn，护栏拦截后续运动。JSON 末事件的 `task_outcome` 给出已验证项和待处理项。检查点只有技能及物体语义标识。

规划响应达到 Token 上限且仍有待办检查点时，当前 capped turn 原样记入日志，允许一次新的 `low` turn 续跑。原生最终退出状态由最后一个 turn 决定。

```bash
node agent/tests/smoke.mjs --adaptive
```

这项实跑用 30% 滑落概率和种子 3，验证开抽屉、放红块、蓝叠红三个子目标。每次验收的 `verification.json` 与 `execution-tree.jsonl` 记录物理检查、失败回溯、推理档位和图像卸载。
