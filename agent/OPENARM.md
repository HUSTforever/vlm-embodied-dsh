# OpenArm π₀.₅ 接入（P1：接线）

本目录新增了一条与桌面 MuJoCo 场景并行的入口：DSH agent 通过 Cordis 工具调用
本机 π₀.₅ 策略，策略在 OpenArm MuJoCo 场景里执行抓放。**只完成了接线，没有修标定**，
所以任务成功率仍为 0——见文末「已知边界」。

## 三个进程

| 进程 | 端口 | 作用 |
| --- | --- | --- |
| π₀.₅ 策略服务 | 8001 | websocket，固定 revision 的 LeRobot checkpoint |
| OpenArm Bridge | 8010 | HTTP，拥有唯一一个 MuJoCo 场景，转发观测与策略 rollout |
| DSH agent | — | `run-openarm.mjs` 启动，读提示词、调工具 |

### 1. 策略服务（约 40 s 启动，占用 ≈ 10.8 GB 显存）

```bash
cd ~/cx/pi0.5
PYTHONPATH="$PWD:$PWD/openpi/packages/openpi-client/src" \
  lerobot_openarm/.venv/bin/python -m lerobot_openarm.serve --host 127.0.0.1 --port 8001
```

### 2. Bridge

必须用**装好 mujoco + fastapi** 的解释器（本仓库的 `.venv`），并显式给出 openpi-client 源码路径：

```bash
cd ~/cx/pi0.5
PYTHONPATH="$PWD:$PWD/openarm_sim:$PWD/openpi/packages/openpi-client/src" \
  "/home/ytkj/cx/agent 具身智能/vlm-embodied-dsh/.venv/bin/python" \
  openarm_sim/bridge.py --policy-mode policy --port 8010 --seed 1000
```

`--policy-mode stub` 用「保持当前位姿」的假动作块替代策略，用于不加载 9 GB 模型时验证 agent 链路。

### 3. Agent

```bash
cd "/home/ytkj/cx/agent 具身智能/vlm-embodied-dsh"
export DEEPSEEK_API_KEY=sk-...
node agent/run-openarm.mjs "把蓝色海绵块抓进蓝色箱子"
```

可选：`OPENARM_BRIDGE_URL` 改 bridge 地址，`OPENARM_DSH_HOME` 改 agent 的 DSH Home
（默认 `agent/.dsh-openarm`），`--json` 输出事件流。

## 新增组件

| 文件 | 作用 |
| --- | --- |
| `agent/openarm.patch.yml` | profile 补丁：沿用 13 条禁用，插入 `vla-policy` |
| `agent/plugins/dsh-plugin-vla-policy/` | Cordis 插件，注册 3 个工具 |
| `agent/skills/openarm_ops.md` | 运行时 System Prompt，规定重试与报告口径 |
| `agent/run-openarm.mjs` | 启动器：独立 Home、独立 patch |
| `agent/tests/vla-policy.test.ts` | 挂载插件并对假 Bridge 断言工具行为 |
| `../pi0.5/openarm_sim/bridge.py` | 场景 + 策略桥，单线程串行化物理 |

### 工具

| 工具 | 参数 | 返回 |
| --- | --- | --- |
| `openarm_act` | `instruction`、`max_steps`(≤600)、`replan_steps`(≤50)、`capture_every`、`time_budget_sec`(≤300) | 终态、`success`、`reason`、`max_lift_m`、`contact_steps`、推理延迟、每相机最新一帧 |
| `openarm_observe` | `views`：`top`、`wrist` | 状态 + 两路图 |
| `openarm_state` | — | 仅数值状态 |

Bridge 端点：`GET /healthz`、`POST /reset`、`GET /obs`、`POST /policy/rollout`、
`GET /eval_state`（设 `OPENARM_EVAL_TOKEN` 时需请求头）。

## 已验证

- `node --test tests/vla-policy.test.ts`：工具注册为 `openarm_act/openarm_observe/openarm_state`，
  只放行请求的视角，`openarm_act` 的请求体与默认值正确，非法 `max_steps` 被拒。
- Bridge 与**真实** π₀.₅ 联通：15 步 rollout 返回 `reason: no_contact`、`infer_calls: 3`、
  `infer_p50_ms ≈ 298`、`max_lift_m ≈ 0`，两路画面随步数变化。
- 全量 TS 测试 23 项通过。

## 已知边界（P0 未做）

- **成功率仍为 0/10**：策略输出与场景标定不一致（零位/方向、初始姿态、相机外参、物体外观），
  归因见 `~/cx/pi0.5/lerobot_openarm/FAILURE_DIAGNOSIS.md`。
- 无失败恢复：`embodied-guard` 与 `adaptive-planner` 没有挂到这条 profile，
  agent 只按提示词重试一次，没有停滞检测与检查点回溯。
- 无符号兜底：Bridge 没有 `/exec_skill`，π₀.₅ 失败时不会退到 scripted IK。
- 物理在推理期间被保持（与 `run_lerobot.py` 一致），不是严格 30 Hz 实时控制。

## 下一步

1. **P0**：一次只改一个因素，把 `contact_steps` 从 0 抬起来。
2. **P2**：把 `embodied-guard` 的停滞检测接到 `openarm_act`，加 `/exec_skill` 兜底。
3. **P3**：pure π₀.₅ / π₀.₅+agent / 纯符号 三组对照，同种子 10–20 回合。

## P0 记录

### P0-1：关节零位约定（已完成一次对照）

对照的是「策略报告的状态/动作落在此前训练分位内」这一项，其余因素不动。

| 配置 | 初始 `policy_state` | `limit_events`/180 步 | `contact_steps` | `max_lift_m` |
| --- | --- | --- | --- | --- |
| 原始（zero=0，夹爪张开） | 21.7 / −1.0 / 0.2 / 67.2 / −0.8 / −9.1 / −88.8 / −65 | 145–152 | 0 | ≈0 |
| 夹爪闭合起点 | 同上 | 145 | 0 | ≈0 |
| `rezero=true`，夹爪闭合 | 全 0（训练起点量级） | **2** | 0 | ≈0 |

`rezero` 把场景静止位形当作策略 0°，等价于给 `JointMapping.zero` 写入 `−deg(rest)`：
状态从「J7 比训练分位低 78°」变成与训练起点一致，动作被限幅改写的次数从 145 降到 2。
这说明此前的 94% 动作改写主要来自零位约定，不是策略本身。

但 `contact_steps` 仍为 0：策略只在静止位形附近做 ≤18° 的小幅动作，没有朝海绵块移动。
剩下的主导因素转为**视觉域差异**——训练顶视是真实纸板上的真实夹爪，仿真是米色台面 + 蓝色
收集箱的合成渲染，两者的外观与相机位形都不一致。

复现：

```bash
curl -X POST localhost:8010/reset -H 'content-type: application/json' \
  -d '{"seed":1000,"randomize":false,"rezero":true,"gripper_closed_start":true}'
curl -X POST localhost:8010/policy/rollout -H 'content-type: application/json' \
  -d '{"max_steps":180,"replan_steps":5,"capture_every":90,"time_budget_sec":45}'
```

### 下一步 P0-2：外观与相机

单因素顺序建议：顶视相机位形 → 桌面材质（纸板）→ 去掉蓝色收集箱并改为胶带目标区
（`scene_profile=flat-target`）→ 海绵块尺寸/颜色。门禁仍是 `contact_steps > 0`。
