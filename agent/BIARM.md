# 双臂接力任务：左方块 → 右托盘

脚本专家实现（**不含 π₀.₅**）。仿真专案，未接实机。

## 任务

把左边的蓝色方块（+y 侧）搬到右边的蓝色托盘（0.30, −0.26）。两支手臂都参与：

1. **左臂**：抓蓝块 → 搬到红块上方 → 叠放 → 退开、停到不挡路的位置；
2. **右臂**：从叠放处抓起蓝块 → 搬到右托盘 → 放下。

之所以用"接力"而不是两手同时抓：50 mm 方块在这套几何下放不下两个夹爪，同时抓会互撞。
"叠到红块上"这一步来自上游已验证的左臂专家，红块在这里充当转移台。

## 运行

```bash
cd /home/ytkj/cx/pi0.5
MUJOCO_GL=egl PYTHONPATH="$PWD/openpi/packages/openpi-client/src" \
  openpi/.venv/bin/python biarm_task/relay_v2.py <seed> [录像目录]
```

`relay_v2.py` 在 `openarm_bimanual_stack` 的验证场景上加了一个右托盘；左半段直接调用
上游 `left_expert.plan_left_episode`（该机器上脚本基线 1/1），右半段现场按**实测蓝块位姿**
规划，不预测落点。

## 结果（随机布局 ±15 mm / yaw ±10°）

| seed | 结果 | 蓝块最终位置 | 意外碰撞 |
| --- | --- | --- | --- |
| 1000 | ✅ 托盘内 | (0.301, −0.261, 0.333) | 0 |
| 1001 | ❌ 规划失败 | — | — |
| 1002 | ✅ 托盘内 | (0.301, −0.261, 0.333) | 0 |

成功回合：1378 步，最大抬升 154 mm，全程 `inter_arm_contacts = 0`、`robot_table_contacts = 0`，
仿真耗时约 6.5 s。

**失败原因**：seed 1001 是上游左臂专家在 4 个四分之一圈抓取姿态里都解不出完整路径
（`No complete left grasp path`），属于 IK 覆盖不足，不是本次接力逻辑的问题。

## 已知边界

- 没有学习策略参与：π₀.₅ 本机只有右臂 8 维权重，双臂 π₀.₅ 项目自身是 0/2，见
  `OPENARM.md` 的说明。
- 尚未接入 DSH 工具：目前是命令行脚本，agent 侧还缺一个 `biarm_run` 工具和对应 bridge。
- 随机布局下 2/3，离"稳"还差得远；上游 IK 失败率是主要来源。

## 接入 DSH（已完成）

| 文件 | 作用 |
| --- | --- |
| `agent/plugins/dsh-plugin-biarm/index.ts` | 注册 `biarm_run` / `biarm_observe` / `biarm_state` |
| `agent/biarm.patch.yml` | 沿用 13 条禁用，插入 `biarm` 插件 |
| `agent/skills/biarm_ops.md` | 运行时提示词：只认 `success`、最多两次 `biarm_run` |
| `agent/run-biarm.mjs` | 启动器，独立 Home `agent/.dsh-biarm` |
| `../../pi0.5/biarm_task/biarm_bridge.py` | 拥有唯一场景的 HTTP 桥，端口 8020 |

启动顺序：

```bash
# 1) 桥
cd /home/ytkj/cx/pi0.5
PYTHONPATH="$PWD:$PWD/biarm_task:$PWD/openpi/packages/openpi-client/src" \
  openpi/.venv/bin/python biarm_task/biarm_bridge.py --port 8020
# 2) agent
cd "/home/ytkj/cx/agent 具身智能/vlm-embodied-dsh"
export DEEPSEEK_API_KEY=...
node agent/run-biarm.mjs "把左边的蓝色方块搬到右边的蓝色托盘里"
```

实测：agent 一次 `biarm_run(seed=1000)` 即成功，`success=true`、1378 步、
`blue_final=[0.3013,-0.2606,-0.3329]`、两臂接触计数均为 0；它还把方块坐标与托盘中心
做了 1.5 mm 的交叉核对。

## 仿真数据与 π₀.₅ 微调（已跑通一次）

| 阶段 | 命令 | 结果 |
| --- | --- | --- |
| 采集 | `scripts/collect_left.py --out data/dsh_v1 --train 20 --val 5` | 24/25 成功（1 个 `collection_error`），train 19 / val 5 |
| 微调 | `scripts/train_left.py --dataset data/dsh_v1 --out checkpoints/dsh_v1 --steps 400` | 7.2 min，验证损失 **0.563 → 0.0366**，峰值 9271 MiB |
| 服务 | `scripts/serve_left.py --bundle checkpoints/dsh_v1/step_00400 --port 8016` | revision `local-left-stack:1b2a5d…` |
| 闭环 | `scripts/rollout_left.py --revision … --split preview --episodes 3` | **0/3**，最大抬升 2.7 mm，均 `max_steps` |

结论：**训练管线通了，模型还不能用**。19 条示教 + 400 步远低于上游自己的配置
（59 条 + 1000 步，当时也只到 3/5 抓取、1/5 堆叠）。验证损失 0.0366 与闭环 0/3
的落差就是典型的演示学习过拟合小样本，不能拿 loss 当成功率。

下一步要复现上游水平：`--train 60 --val 10` 采集，`--steps 1000` 训练，再各跑 3–5 回合对比。

### 放大到上游配置后仍不可用

| 项 | 本次 | 上游 run02 |
| --- | --- | --- |
| 示教 | 69（train 59 / val 10） | 59 |
| 训练步数 | 1000（17.9 min） | 1000 |
| 验证损失 | 0.563 → **0.0154**（400 步 0.0287） | 0.484 → 0.0170 |
| 闭环 | **0/5**（最大抬升 3.5e-5 m） | 3/5 夹起、1/5 堆叠 |

诊断要点：

- **数据本身有动作**：单条示教 529 帧，各关节动作标准差 12–31°，起止状态位移明显。
- **策略在推理时几乎不动**：pre_state ≈ [23.5, −15, 15.7, 100, 3.9, 0.2, 29.4, −64.7]，
  requested_action 每次只在其附近抖动，40 次请求累计抬升 1e-7 m。
- **验证损失 0.0154 与闭环 0/5 并存**，说明问题不在"数据没学到"，而在
  **训练/推理的契约**（归一化统计、动作块取行、observation 组装）或该配置本身不可迁移。

下一步诊断应先做离线打分：`serve_left.py --score-dataset data/dsh_v2 --score-out …`，
把模型在示教同态上的动作误差与基线比较；离线对不上就是契约问题，离线对得上而闭环不动
就是闭环侧的 observation/执行节奏问题。

### 离线打分：契约没问题，是闭环精度问题

| 指标 | 值 |
| --- | --- |
| `first5_arm_mae_deg` | **1.34°** |
| `horizon50_arm_mae_deg` | **1.97°** |
| `reset_first5_arm_mae_deg` | 2.57°（零噪声 1.86°） |
| 输入 | 缓存仿真 RGB 168×224 + 显式 adapter 统计 |

模型在示教同态上能复现动作，误差约 1–2°。所以**不是归一化/取行的契约错误**。

### 闭环定位

| 实验 | 结果 |
| --- | --- |
| preview 种子 32500–32504 | 0/5，最大抬升 3.5e−5 m |
| **训练种子 31000**（模型见过） | **0/1**，抬升 1.4e−7 m，全程 `left_blue_contact` 为假 |
| `--execute 5` / `--execute 10` | 均 0/1，抬升 0.0 |

逐步对比训练种子 31000 的示范动作与执行动作：第 0 步差 1.6°、第 100 步 3.5°、
第 400 步 **13.2°**，末端再也够不到方块。缩短重规划间隔（5/10）不改变结果。

结论：**不是泛化问题、不是数据量问题、不是重规划频率问题，是行为克隆的协变量漂移**——
每段 1–2° 的误差累积到厘米级，而 59 条示教里没有任何"偏离后如何纠正"的数据。
上游 3/5 属于同一配置下的偶发成功，不稳定。
