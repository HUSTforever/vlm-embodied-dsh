# DSH 驱动 OpenArm 双臂 π₀.₅ 仿真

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

历史图像替换实验中，替换三路图像只引起前 10 步约 0.003 rad 的平均动作变化。后续实验优先做按方块独立位姿随机化的仿真恢复示教，并在预先冻结的新种子上对比正常图像、替换图像和双臂抓取结果。
