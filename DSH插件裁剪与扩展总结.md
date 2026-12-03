# DSH 插件裁剪与扩展总结

**结论。** MuJoCo 具身 Agent 在 DSH 的 `sdk-minimal` 之上，通过 `embodied` 配置显式禁用 13 个通用插件条目，新增 5 个本地 Cordis 插件。裁剪发生在 profile 装配层，DSH 的 Agent 循环、模型调用和会话机制继续复用。工作区内的 DSH 检出还新增了一套独立的 OpenArm / Isaac Lab 仿真入口 `robot-sim`。 [运行入口](agent/run.mjs) · [MuJoCo 配置](agent/embodied.patch.yml) · [DSH profile 模板](../deepseek-harness/packages/util/official-bundles/src/bundles.ts)

核查基线为本地 `deepseek-harness` 的 `HEAD`（`9c2670d3bc`，DSH `0.2.2-rc.5`）及其 `robot-sim` 工作区改动。`vlm-embodied-dsh` 没有独立的 Git 历史，以下以当前启动脚本、配置和插件源码为准。 [项目运行说明](agent/README.md) · [DSH 基线配置](../deepseek-harness/packages/bundle/sdk-minimal/cordis.patch.yml)

## 禁用或省略了哪些插件

| 类别 | `embodied` 显式禁用的插件 ID | 实际影响 |
| --- | --- | --- |
| SDK 服务入口 | `sdk-app-startup`、`sdk-jsonrpc-server` | 改用已有的 headless 启动器执行一次 CLI 任务。 |
| 通用工具 | `tool-fs`、`tool-working-directory`、`mcp-resources` | 去掉模型侧的文件工具、工作目录工具和 MCP 资源入口。 |
| Shell、终端和子进程 | `persistent-bash`、`persistent-pwsh`、`terminal-bash`、`terminal-pwsh`、`pty`、`subprocess` | 收起通用命令执行能力。Linux 与 Windows 的终端条目在基线中原本按平台启用，13 是被覆盖的配置条目数。 |
| DeepSeek 请求附加数据 | `plugin-package-inventory-deepseek`、`session-log-deepseek` | 关闭插件包清单与增量会话日志的请求字段，保留本地 JSONL 会话和图片附件。 |

[禁用项与启动器配置](agent/embodied.patch.yml#L1-L26) · [插件基线](../deepseek-harness/packages/bundle/sdk-minimal/cordis.patch.yml) · [会话上传插件说明](../deepseek-harness/packages/session/session-log-deepseek/README.zh.md)

`compaction-basic` 和 `image-offload` 还会在 `baseline_open_loop`、`verify_rollback` 下额外禁用，完整模式保留。Web UI、网页搜索与抓取工具、子 Agent、通用技能加载器来自其他 bundle，这两套仿真 profile 从 `sdk-minimal` 起步时即未挂载这些条目。 [模式开关](agent/embodied.patch.yml#L27-L30) · [DSH 通用插件配置](../deepseek-harness/packages/bundle/base/cordis.patch.yml) · [Web 应用配置](../deepseek-harness/packages/bundle/web-app/cordis.patch.yml)

按本地 `HEAD` 核对，DSH 检出中已有文件的工作区差异均为新增行，`robot-sim` 包目录是新增的未跟踪内容。因此，“删减”对应当前 profile 中的禁用和选包，已有插件源码仍在。 [OpenArm 的禁用配置](../deepseek-harness/packages/bundle/robot-sim/cordis.patch.yml#L1-L27)

## 复用和调整了哪些 DSH 能力

- **复用核心运行时。** Cordis 装配、Agent 循环、原生工具执行器、DeepSeek 模型接口与重试、本地会话与投影、图片附件均来自现有 DSH。启动脚本使用独立的 DSH Home 加载 `embodied` profile。 [SDK Minimal 配置](../deepseek-harness/packages/bundle/sdk-minimal/cordis.patch.yml) · [Profile 准备脚本](agent/runtime.mjs)
- **调整运行配置。** 将沙箱策略设为 `read-only`，工具最大并发设为 1，由启动脚本按模式注入桌面操作或开环提示词。复用 DSH 的 headless 启动器和模型路由插件，常规规划使用 `deepseek-official / deepseek-flash`、`low` 推理档位。 [运行配置](agent/embodied.patch.yml) · [提示词选择](agent/run.mjs#L6-L15)

## MuJoCo 新增了哪些插件功能

| 插件 ID | 已实现的功能 | 启用条件 |
| --- | --- | --- |
| `mujoco-bridge` | 连接本地 MuJoCo Bridge，注册 `observe_scene`、`execute_skill`、`get_robot_state`，将相机图像转换为 DSH 附件。 [源码](agent/plugins/dsh-plugin-mujoco-bridge/index.ts) | 三组均加载。开环组保留 Bridge 服务供初始观察使用，三个模型工具关闭。 |
| `embodied-guard` | 给规划步骤注入三视角画面，模型重试时按场景版本刷新；校验技能参数和 15 秒超时上限，同一动作及参数连续执行失败 3 次后拦截第 4 次。 [护栏实现](agent/plugins/dsh-plugin-embodied-guard/index.ts) · [参数契约](agent/plugins/dsh-plugin-mujoco-bridge/contracts.ts) | 三组均加载。技能执行护栏针对 `execute_skill`。 |
| `adaptive-planner` | 每个规划步骤最多放行一个技能。结合 Bridge 执行结果和独立的双视角 VLM 校验推进检查点；失败时回到最近已验证的计划节点，从当前场景规划恢复，按恢复状态在 `low` 与 `high` 间切换。完整模式还调用 DSH 投影卸载历史图片。 [规划器](agent/plugins/dsh-plugin-adaptive-planner/index.ts) · [执行树](agent/plugins/dsh-plugin-adaptive-planner/execution-tree.ts) · [图像卸载](agent/plugins/dsh-plugin-adaptive-planner/compaction.ts) | `verify_rollback`、`full_system`。开环组关闭。 |
| `baseline-plan` | 注册 `submit_plan`，让模型提交一次含 3–5 步的结构化计划，由评测器随后逐条执行。 [插件](agent/plugins/dsh-plugin-baseline-plan.ts) · [评测执行](eval/run_ablation.py#L203-L223) | 仅 `baseline_open_loop`。 |
| `eval-meter` | 记录规划请求和辅助视觉校验请求的耗时、Token 用量及结束状态，供消融评测统计。 [源码](agent/plugins/dsh-plugin-eval-metrics.ts) | 设置 `EMBODIED_METRICS_PATH` 时启用。三组消融均设置该路径。 |

这里的回溯发生在**计划检查点**，恢复动作基于当前仿真状态。视觉校验是否可靠仍由独立评测检验，已有试验记录了视觉判定通过但放置偏差超过物理计分阈值的情况。 [闭环说明](agent/README.md#自适应闭环) · [五阶段评测总结](五阶段项目总结.md#本轮失败原因)

| 消融模式 | 模型侧主要工具 | 视觉校验与回溯 | 自动压缩与图像卸载 |
| --- | --- | --- | --- |
| `baseline_open_loop` | `submit_plan` | 关闭 | 关闭 |
| `verify_rollback` | `observe_scene`、`execute_skill`、`get_robot_state` | 启用 | 关闭 |
| `full_system`（默认能力组合） | 同上三个 MuJoCo 工具 | 启用 | 启用 |

[模式配置](agent/embodied.patch.yml#L27-L68) · [消融定义](eval/README.md)

## DSH 检出新增的 OpenArm 插件

`robot-sim` 是 DSH 检出里的本地 profile 改动，组合 `sdk-minimal` 与新包 `@deepseek-ai/dsh-robot-sim`，禁用与 MuJoCo 一样的 13 个通用条目。它通过 Python worker 连接 Isaac Lab，注册 `robot_observe`、`robot_pick`、`robot_place`。观察给出图像及 `observation_id`，抓取或放置消费一次最新的观察 ID。MuJoCo 的 `embodied` 启动入口只挂载自己的 overlay，使用上一节列出的工具。 [Profile 模板](../deepseek-harness/packages/util/official-bundles/src/bundles.ts) · [OpenArm 装配](../deepseek-harness/packages/bundle/robot-sim/cordis.patch.yml) · [工具注册](../deepseek-harness/packages/bundle/robot-sim/src/index.ts) · [观察 ID 检查](../deepseek-harness/packages/bundle/robot-sim/simulator/session.py)

以上是对本地配置、源码与 Git 差异的静态核查。仿真与模型实跑结果见 [五阶段项目总结](五阶段项目总结.md)。
