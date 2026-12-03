# 桌面操作消融评测

在项目根目录安装 Python 依赖并提供 `DEEPSEEK_API_KEY`。运行器使用已有的独立 DSH 源码构建和 Node.js 24.9+。

```bash
uv pip install --python .venv/bin/python -r requirements.txt
.venv/bin/python eval/run_ablation.py --trials 2
```

正式五种子评测使用 `.venv/bin/python eval/run_ablation.py --trials 5`，共 45 次。默认每个任务、每组运行 10 次。`--trials 20` 使用完整种子表。三个对照共用种子顺序、初始布局及 25% 故障概率。故障抽样发生在允许施加故障的技能上，重试会继续消耗该试验的随机序列。

可先运行 `.venv/bin/python eval/run_ablation.py --trials 5 --task T2 --mode full_system` 单独检查堆叠任务。子集结果写入独立运行目录。闭环组由任务表声明顺序语义检查点，终态回执与物理评测分列在逐试验日志。

| 组 | 行为 |
| --- | --- |
| `baseline_open_loop` | 读取一次初始画面，由同一 VLM 通过 `submit_plan` 提交一次带物体名和区域名枚举的完整计划，随后逐条执行。 |
| `verify_rollback` | 启用独立视觉校验、checkpoint 回溯和动态推理档位，关闭图像卸载与自动压缩。 |
| `full_system` | 启用全部功能，采集仿真运动帧。 |

任务成功要求按顺序满足 [任务表](tasks.yaml) 的物理子目标，并通过最终场景检查。黄色目标区的 25 mm 标定环与物理中心距离阈值一致。独立视觉校验仅发送执行后的两张图。堆叠使用侧视和全局图，其余技能使用全局和腕部图。校验关闭推理，输出上限为 150 Token。异常恢复按实际施加的故障计数，后续动作达成同一物理子目标才算救回。

模型计量逐请求保存供应商返回的 Prompt 与 Completion Token，包括辅助校验和重试。调用中止时保留已经收到的用量。中止且供应商尚未返回用量的请求单列。单轮决策延迟用全部模型请求的耗时除以规划请求数，包括辅助校验耗时，排除仿真步进和录像编码。

`outputs/ablation_summary.csv` 每个任务和组对应一行。`outputs/ablation_report.md` 记录每组汇总和用量覆盖情况。逐次技能、模型计量、最终评测及当次汇总保存在 `outputs/ablation_runs/`。选中的成功恢复录像使用仿真运动帧与真实视觉判定，保存到 `outputs/demos/`。
