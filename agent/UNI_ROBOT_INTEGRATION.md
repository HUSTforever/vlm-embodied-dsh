# Uni-Robot Clean 在 OpenArm 仿真中的适配

## 上游怎么做

最新发布版为 `uni-robot-agent 0.2.0`（2026-11-11）。这里核对了 GitHub 主分支 `a60cf70`（2026-11-29）。上游把模型、工具调度、工具语义、服务与机器人适配分层。Direct 由上层发运动和感知指令。Hybrid 增加动作模型入口，每批调用从最新观测出发，可以由 reviewer 截取前缀，再根据已执行的回包继续。资源队列让模型推理与动作重叠，并保持同一资源的执行顺序。 [PyPI 发布记录](https://pypi.org/project/uni-robot-agent/) · [主分支提交](https://github.com/Open-RUA/uni-robot-agent/commit/a60cf700a2ff2f97bc330900eaebec2a122baf9d) · [论文](https://arxiv.org/abs/2611.01560) · [Hybrid 设计](https://github.com/Open-RUA/uni-robot-agent/blob/a60cf700a2ff2f97bc330900eaebec2a122baf9d/docs/hybrid.md)

RoboDojo 的工具数量取决于配置。下表统计业务工具，Direct 和 Hybrid 使用可定位的场景配置和只读技能库。

| 配置 | 数量 | 工具 |
| --- | ---: | --- |
| Clean | 4 | `capture_scene`、`move`、`hold`、`finish` |
| Direct | 10 | `view_env_state`、`capture_scene`、`locate`、`move`、`grasp`、`release`、`hold`、`list_skills`、`read_skill`、`finish` |
| Hybrid | 11 | Direct 加 `actor_act` |

关闭所有定位能力时，Direct 和 Hybrid 各少 `locate`。后台模式还可注册 7 个作业管理工具，包括等待、取消和队列状态。技能写入可另加 `write_skill`。 [配置组合源码](https://github.com/Open-RUA/uni-robot-agent/blob/a60cf700a2ff2f97bc330900eaebec2a122baf9d/uni_robot_agent/integrations/gripper.py) · [定位工具源码](https://github.com/Open-RUA/uni-robot-agent/blob/a60cf700a2ff2f97bc330900eaebec2a122baf9d/uni_robot_agent/tools/scene/provider.py) · [后台调度源码](https://github.com/Open-RUA/uni-robot-agent/blob/a60cf700a2ff2f97bc330900eaebec2a122baf9d/uni_robot_agent/execution/parallel.py)

## OpenArm 实现

设置 `BIARM_BACKEND=uni-robot` 可使用 DSH 中的 Clean 风格四工具。OpenArm 继续通过 MuJoCo 桥、IK、目标条件流和可选 π₀.₅ 先验执行，每个动作块 50 帧。本项目在现有 DSH/MuJoCo 接口内适配了工具语义，运动使用本机 OpenArm 坐标和单臂动作。

- `capture_scene` 返回当前顶视和双腕图、简洁 TCP 状态和 RGB 坐标。遮挡后颜色掩膜严重缩小时，回包标注 `last_clear_rgb`，带上最后清晰图的 revision。种子 3 的旧轨迹中，红块掩膜从 1741 像素降到 853 像素，估计位置偏移约 17 mm。
- `move` 接收一个 Cartesian 目标和可选夹爪命令。在一个仿真请求内先完成位姿，低位且到位后才执行闭爪。回包带当前顶视、参与腕部图、到位误差、双指接触与新 revision。下一步可直接使用该 revision。
- `hold` 用一个 50 帧动作块保持两臂，要求两个方块各抬升至少 40 mm，并同时双指接触至少 15 个控制步。
- `finish` 消费当前 revision 的成功保持回执并结束 DSH 任务。

按 [原逐点版说明](BIARM_WAYPOINTS.md#运行) 启动同一个仿真桥和可选的 π₀.₅ 服务。终端使用 Node.js 24 和当前环境的 `DEEPSEEK_API_KEY` 启动新配置。

```bash
BIARM_BACKEND=uni-robot node agent/run-biarm.mjs \
  "观察照片，用右手夹起红块、左手夹起蓝块并同时保持。"
```

## 真实模型复测

使用同一组种子 3、7、17，同一条指令、同一 `deepseek-flash`、`reasoning_effort=low`、单轮 900 token 和同一微调 π₀.₅ 先验。每次重置仿真并开启新会话。物理成功由终态双指接触、抬升和持续保持共同核对。

| 种子 | 原逐点配置 | Clean 适配 | Clean 决策轮 | Clean 总耗时 |
| --- | --- | --- | ---: | ---: |
| 3 | 未下发闭爪，达到输出上限 | 成功，保持 50 步 | 11 | 49.6 s |
| 7 | 成功，保持 50 步 | 成功，保持 50 步 | 11 | 47.8 s |
| 17 | 未下发闭爪，达到输出上限 | 成功，保持 50 步 | 11 | 49.4 s |

实测从 **1/3 到 3/3**。每回合只显式拍照一次，调用 `move` 八次、`hold` 和 `finish` 各一次。三次都在同一条下探指令中请求到位后闭爪，未出现过期观察拦截、碰撞或输出截断。种子 7 在两版都成功，决策从 25 轮降为 11 轮，耗时从 95.7 秒降为 47.8 秒。

三回合的单轮平均模型延迟为 3.61 秒，原配置为 3.54 秒。合计模型 token（含缓存读取和输出）从 422,059 降为 198,323，最长单轮输出为 270 token。另有 71 个完整 50 帧动作块和 60 次真实 π₀.₅ 先验响应。种子 17 在两次悬停时都重复请求开爪，多执行了两个动作块。

这组是固定布局的小样本联合对照，覆盖了动作回执、遮挡状态和合并闭爪的组合效果。原始会话、照片、动作块审计和汇总位于 `outputs/openarm_waypoints/uni-robot-clean-20261203/`。测试覆盖遮挡定位、到位门槛、四工具 schema 和 DSH 完成路径。47 项 Python 测试、30 项 Agent 测试与 TypeScript 检查均通过。
