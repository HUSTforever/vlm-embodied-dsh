# DSH 驱动 OpenArm 双臂 π₀.₅ 仿真

这页记录整任务策略的接线与失败样本。分层视觉规划、位置子目标和新仿真结果见 [逐点抓取](BIARM_WAYPOINTS.md)。

DSH 通过 `biarm_pick_both` 执行一个语义任务：左手夹蓝块，右手夹红块并同时抬起保持。FastAPI 桥启动独立的 π₀.₅ 推理进程，再为每次工具调用启动一回合 Isaac Lab。策略接收胸部和双腕 RGB 图像、16 维关节/夹爪状态及固定任务提示。仿真以 50 Hz 消费限速后的 16 维关节和夹爪动作。所选适配器用相对关节位移建模，推理服务按当前观测还原为绝对目标。 [OpenPI 远程推理说明](https://github.com/Physical-Intelligence/openpi/blob/main/docs/remote_inference.md)

本机的 `openarm_pi05_dual` 已有与这项任务匹配的仿真数据 LoRA。另选 LeRobot 单右臂策略或 MuJoCo 左臂堆叠模型会改变动作维度、相机和任务契约。现有 `scripted` 模式仍执行蓝块接力进右托盘。

## 运行

从项目根目录启动。在已经配置好 Isaac Lab 的本机环境中，沿用其无头运行环境。

```bash
openarm_pi05="$HOME/cx/pi0.5"
OMNI_KIT_ACCEPT_EULA=YES .venv/bin/python -m sim_bridge.openarm_pi05 \
  --source "$openarm_pi05/openarm_pi05_dual" \
  --adapter "$openarm_pi05/openarm_pi05_dual/runs/current_dagger_fit_v1/step_02000" \
  --policy-python "$openarm_pi05/lerobot_openarm/.venv/bin/python" \
  --sim-python "$HOME/cx/tools/miniconda3/envs/env_isaaclab/bin/python"
```

在另一终端，从项目根目录用 Node.js 24 运行。真实 DeepSeek 模型请求从当前环境读取 `DEEPSEEK_API_KEY`。`BIARM_BACKEND=pi05` 使用独立的 DSH Home 和两个双臂策略工具，默认本机桥端口 8021。

```bash
BIARM_BACKEND=pi05 node agent/run-biarm.mjs --json \
  "左臂夹起蓝色方块，右臂夹起红色方块，并同时保持。"
```

也可用本地模型测试端点驱动真实 DSH、真实推理与真实仿真。该验收无需模型 API 凭据。

```bash
cd agent
BIARM_TEST_REAL_URL=http://127.0.0.1:8021 BIARM_TEST_SEED=76000 \
  node --test tests/biarm-runtime.test.mjs
```

## 评分和记录

- 双方块中心都必须高于工作板 70 mm。各夹爪两指必须同时有有效接触，夹爪指宽小于 34 mm，末端距各自方块小于 55 mm，并持续 25 个控制步，即 0.50 秒。
- 桥只接收布局种子，并串行执行。Agent 可读取权重哈希、裁决、步数、模型响应数和最近一帧三视角拼图。物体位姿留在物理判据和本地评测文件中。
- 每次运行在 `outputs/openarm_pi05/seed-*/` 留下 `result.json`、`manifest.json` 和 `evaluation/evaluation.mp4`。清单记录权重、配置和评测器摘要。默认策略随机种子为 42。复跑首回合时重启桥，得到同一个推理随机流起点。
- 现有 Isaac Lab 评测器在关节模式下也读取 TCP 适配器的状态，导致 `AttributeError`。桥启动时在 `outputs/` 生成带条件保护的评测器副本，运行轨迹仍由原策略动作和原物理判据产生。

## 模型证据

`current_dagger_fit_v1/step_02000` 过去在开发种子 76000–76003 上成功 3/4，其中部分种子被用于采集恢复示教。留出评测在 77000–77003 上为 0/4，达到原定门槛已不可能后停止。两组数字分别来自本机上游的 `eval/current_dagger_probe_v1/summary.json` 和 `eval/final_sim_v1/summary.json`。

### 2026-12-03 接入复测

真实仿真使用现有 LoRA `current_dagger_fit_v1/step_02000`，权重 SHA-256 为 `a626b47cc6c6c6d6c837611945670803238903cde296495de05dc01c3e5ebf36`。两次回合依次使用同一个策略服务，策略随机种子为 42。上层 DSH 由本地模型测试端点发出工具调用。

| 布局种子 | 左手曾夹起蓝块 | 右手曾夹起红块 | 同时保持 | 策略响应 | 仿真时间 |
| --- | --- | --- | --- | ---: | ---: |
| 76000 | 否 | 否 | 否 | 266 | 106.4 s |
| 76003 | 是 | 否 | 否 | 266 | 106.4 s |

两次都在仿真时间上限结束，控制链路已接通，双臂抓取成绩为 0/2。红块中心峰值高度仅 25.3 和 26.1 mm，接近 50 mm 方块静置高度。策略往返延迟中位数分别为 308.0 和 307.3 ms，两次均无整块动作过期。仅凭这两次数据无法归因于推理延迟。种子 76000 的三路初始画面与历史评测相比，8 位 RGB 平均绝对差均小于 0.03。

首轮真实带图结果发现 DSH 会把多个文本块直接拼接，修复后用两个实际回包及各自的录像末帧验证了 JSON 和原生结束事件。第二轮的测试客户端提前中断，Isaac Lab 与策略服务继续运行并产出了完整物理结果。两份原始记录和三视角 MP4 分别在 `outputs/openarm_pi05/seed-76000-vuy67jbm/` 与 `outputs/openarm_pi05/seed-76003-1c11lj40/`。

历史图像替换实验中，替换三路图像只引起前 10 步约 0.003 rad 的平均动作变化。后续实验可先固定各次策略随机流和动作生效时序，复查同一布局的左右闭爪和接触轨迹，再用初始关节相同、两块位置独立扰动的仿真恢复示教增强视觉依赖。评测分别记录左手、右手和双手保持，并使用预先冻结的新种子。
