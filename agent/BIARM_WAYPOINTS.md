# OpenArm 逐点视觉抓取

## 原失败定位

Isaac Lab 的原整任务 π₀.₅ 路线在 76000 没有夹起任一方块，76003 左手曾夹起蓝块而右手未夹起红块。右侧红块最高点分别为 25.3 和 26.1 mm，接近静置在桌上的 50 mm 方块中心高度。两个回合均收到 266 次策略动作响应。现有日志只能定位到右手始终没有有效抬升，无法断定是接近误差还是闭爪时序。

直接查明的接口缺口是旧 RPC 只接受固定的整任务提示、相机图像和机器人状态。训练数据与运行接口没有目标位姿字段。换成文字描述或延长整个 rollout 也无法让该权重按指定的空间位置停靠。原数据中的 50 帧动作块仍可作为既有策略接口。 [Physical Intelligence 的连续动作专家研究](https://www.physicalintelligence.company/download/pi05_KI.pdf)

## 运行结构

| Skill | 用途 |
| --- | --- |
| `biarm_observe` | 获取当前顶视、双腕图像和上一观测 revision 的顶视图。附带双臂 TCP、关节、夹爪和接触状态，以及由 RGB 色块与固定相机外参推算的平面位置。 |
| `biarm_move_to` | 向指定手臂发送绝对目标 XYZ（米）和腕部朝向。 |
| `biarm_gripper` | 开闭夹爪。下探未到位时拒绝闭爪，并返回异常码。 |
| `biarm_verify_hold` | 检查两手是否同时抬起指定方块并保持。 |

上层每次动作后刷新照片，再下发下一子目标。旧 revision 和未刷新照片的动作会被拒绝。历史工具文本留在会话中，发送给模型的原始图片保留最新观测窗口，其中含上一顶视帧。

下层映射笛卡尔目标到受关节范围约束的 IK 解。目标条件 Rectified Flow 用合成的关节轨迹拟合速度场，从噪声积分出 `50×16` 动作块。相距较远的目标由若干块执行。启用旧 π₀.₅ 微调权重时，它在每个移动块提供轨迹形状，投影后的先验保留目标终点和静止臂，幅度限于 0.012 rad。目标约束由新控制层提供，原 π₀.₅ 权重仍使用先前的整任务训练契约。

## 运行

从项目根目录启动现有 π₀.₅ 仿真权重服务。

```bash
base="$HOME/cx/pi0.5"
HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 PYTHONPATH="$base/openarm_pi05_dual/src" \
  "$base/lerobot_openarm/.venv/bin/python" -m openarm_pi05_dual.service \
  --adapter "$base/openarm_pi05_dual/runs/current_dagger_fit_v1/step_02000" --port 8127
```

在第二个终端启动逐点仿真桥。仅运行目标条件流的对照组时，可省略两个 `--pi05-*` 参数。

```bash
base="$HOME/cx/pi0.5"
MUJOCO_GL=egl .venv/bin/python -m sim_bridge.openarm_waypoints \
  --source "$base/openarm_bimanual_stack" \
  --pi05-source "$base/openarm_pi05_dual" --pi05-port 8127 \
  --audit outputs/openarm_waypoints/waypoint-chunks.jsonl
```

在第三个终端使用 Node.js 24 启动 DSH。云端模式从当前环境读取 `DEEPSEEK_API_KEY`。

```bash
BIARM_BACKEND=waypoint node agent/run-biarm.mjs \
  "观察当前和历史照片，用右手夹起红块、左手夹起蓝块，并同时保持。"
```

本地模型测试端点可先验证真实 DSH、仿真和下层策略链路。

```bash
cd agent
BIARM_WAYPOINT_REAL_URL=http://127.0.0.1:8022 BIARM_WAYPOINT_TEST_SEED=3 \
  node --test tests/waypoint-runtime.test.mjs
```

## 仿真验收

这轮用本地模型测试端点逐次检查模型请求内容，并依据工具返回的 RGB 平面估计和当前 TCP 发出下一子目标。底层为真实 MuJoCo OpenArm，π₀.₅ 组使用实际微调权重。未执行云端 DeepSeek 视觉决策评测。

| 模式 | 种子 3 / 7 / 17 | 每回合动作块 | 每回合实际 π₀.₅ 响应 | 双手持续保持 |
| --- | --- | ---: | ---: | ---: |
| 目标条件流 | 3/3 | 23 × 50 帧 | 0 | 50 步 |
| 目标条件流 + π₀.₅ 先验 | 3/3 | 23 × 50 帧 | 20 | 50 步 |

每个完成回合的物理验收要求两手各自有双指接触，方块中心相对静置高度上升至少 40 mm，且同时持续至少 15 步。实测最终连续 50 步，即约 1.67 秒。两种模式共执行 138 个完整动作块，动作末帧与各块下发的关节目标一致。60 个使用 π₀.₅ 的块均出现非零轨迹修正。范围是小幅平面扰动的仿真布局，覆盖验证了接口、动作路由和接触保持。

验收日志、动作块审计和种子 17 的终态三视角图在 `outputs/openarm_waypoints/`。旧平铺策略结果来自另一套仿真场景，历史 0/2 用于故障定位。上述两组同场景结果仅说明这三个布局均可完成抓取，当前样本量无法量化 π₀.₅ 先验的额外成功率收益。
