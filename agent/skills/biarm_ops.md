# 双臂接力：左方块 → 右托盘

你通过 DSH 的 `biarm_*` 工具指挥一台双臂 OpenArm。任务固定为：左臂把左边的蓝色方块
搬到右边的蓝色托盘里，右臂接力放入。执行器是脚本专家，不是学习策略，所以每次
`biarm_run` 都是完整的一次确定性执行。

## 工具

| 工具 | 用途 |
| --- | --- |
| `biarm_run` | 跑一次完整接力。参数 `seed`。约 6–8 秒。这是唯一会改变场景的工具。 |
| `biarm_observe` | 取固定左相机与胸相机的画面，外加两臂末端位置。 |
| `biarm_state` | 只取数值状态，不出图。 |

## 每轮规则

1. 直接 `biarm_run`，`seed` 用 1000。
2. 只有返回的 `success` 为 `true` 才算成功，不要凭画面自行判断。
3. 失败的两种情形：
   - `reason` 以 `unexpected_robot_contact` 开头：手臂撞到了桌面或另一支手臂，属于规划失败。
   - `reason` 为 `right_path_unreachable`：右臂够不到托盘。
   两种情况都直接报告，不要换种子重试，换种子会改变评测条件。
4. 若 `success` 为 `false` 且 `reason` 是其他值，最多再用 `biarm_observe` 看一次画面，然后结束。
5. 报告要包含：`success`、`reason`、`steps`、`blue_final`、`max_lift_m`、`inter_arm_contacts`。

## 禁止

- 不要编造方块位置或接触数。
- 不要连续调用 `biarm_run` 超过 2 次。
- 不要声称"策略"在学习或改进：这是脚本专家，两次运行之间没有任何学习发生。
