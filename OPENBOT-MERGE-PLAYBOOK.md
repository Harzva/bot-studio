# OpenBot 版本合并流程

这份流程用于经常发生的桌面版本合并。目标不是把两棵树“拷成一样”，而是保留正式线的内核、Harness、安全和 UI 约束，同时按文件吸收功能分支的有效实现，并留下可复查、可重建的证据。

## 固定原则

- 正式线优先保留：Harness、ACP、执行边界、授权、安全修复、历史栏和当前原生导航不能因合并回退。
- 功能线按能力吸收：桌宠、硬件多宠、动画、投喂、皮肤包等实现以功能线为准，但必须经过正式线契约和回归测试。
- 禁止整树覆盖：不用另一分支的 `renderer/`、`src/` 或根文件整份替换当前正式树。
- 隔离工作树：合并、依赖和测试放在 T7 或 SanDisk 的独立目录；不改正式 App、真实 user home、其他 owner 的 WIP。
- 构建与安装分离：合并分支只生成隔离候选。`/Users/mac/Applications/OpenBot.app` 的替换必须由当前安装 owner 单独验收。
- UI 基线必须人工复核：`renderer/ui-baseline.json` 和 `check-ui-baseline.js` 的显式允许清单要同步更新；守卫不接受跳过参数，也不能用环境变量绕过。
- 每次合并都有证据：计划、冲突、测试日志、构建路径和最终提交放在独立 run 目录。

## 一次完整合并

以下命令在 OpenBot 源码仓运行。`--ours` 是正式/目标线，`--theirs` 是要吸收的功能线；另一条线可以在另一份 clone 中。

### 1. 预演

```sh
node tools/openbot-merge/cli.js plan \
  --repo /path/to/formal-source \
  --ours HEAD \
  --theirs-repo /path/to/feature-source \
  --theirs feature/branch \
  --json
```

预演会验证两条 ref、计算 merge-base 和 ahead/behind、列出双方改动、重叠文件、受保护 UI 文件和 `git merge-tree` 冲突。它不创建分支，也不改工作树。

先读结果再开始：

- 有重叠文件：逐个决定“正式线契约 + 功能线实现”的融合方式。
- 有 UI 保护文件：准备更新基线摘要并做实际界面复核。
- `package-lock.json` 变化：不要盲复用旧 `node_modules`，重新安装或明确验证依赖闭包。
- 两线版本不同：合并语义完成后再决定结果版本，不能拿版本号代替验收。

### 2. 建隔离合并树

```sh
node tools/openbot-merge/cli.js start \
  --repo /path/to/formal-source \
  --ours HEAD \
  --theirs-repo /path/to/feature-source \
  --theirs feature/branch \
  --branch integration/feature-1.0.31
```

默认在 `/Volumes/T7/Builds/openbot-merge-*/source` 建 worktree，并执行 `git merge --no-ff --no-commit`。开始前会核对 T7/SanDisk 是真实 APFS、UUID 正确且至少剩余 10 GiB。

如果两边 `package-lock.json` 完全一致且源工作树已有依赖，工具只为测试建立被 Git 忽略的 `node_modules` 符号链接；构建仍在自己的临时快照里安装生产闭包。

### 3. 逐文件解决

```sh
git -C /path/to/worktree status
git -C /path/to/worktree diff --name-only --diff-filter=U
```

解决时遵守以下顺序：

1. 内核、Harness、ACP、授权、安全：保留正式线，只有功能线提供明确替换测试时才吸收。
2. 桌宠和硬件：吸收功能线行为，接到正式线现有 IPC、状态和窗口边界上。
3. HTML 入口：保持正式线静态脚本顺序，避免重复加载角色/注册表。
4. 皮肤注册表：保留更严格的清单校验，再补功能线新增的内置包和归属信息。
5. 皮肤市场：只使用真实 `window.grokbot` bridge；动态文本必须转义；pin 操作必须校验返回值。
6. UI 基线：分别更新 `renderer/ui-baseline.json`、`check-ui-baseline.js` 的显式清单和测试计数，不能只改其中一个。

解决后：

```sh
git -C /path/to/worktree add -A
node tools/openbot-merge/cli.js status --worktree /path/to/worktree
```

### 4. 快速回归与完整回归

冲突处理中先跑快速检查：

```sh
node tools/openbot-merge/cli.js verify --worktree /path/to/worktree --quick
```

提交前必须跑完整检查：

```sh
node tools/openbot-merge/cli.js verify --worktree /path/to/worktree
```

默认验证包括：

- 无冲突文件、冲突标记和尾随空白；
- `npm run check:ui-baseline`；
- 桌宠、多宠、硬件同步、硬件头像兼容测试；
- 皮肤市场 bridge、转义和 pin 确认回归；
- 完整 `test/ui-baseline.test.js`。

日志写入 run 目录的 `evidence/verify-*.log`，结果写入 `verification.json`。

> 如果 UI 基线 owner 尚未解除阻断，不要运行 `verify`：该命令会调用
> `npm run check:ui-baseline`。此时分别运行本次合并的定向测试、完整
> `test:unified-workspace` 和真实 Electron UI e2e，并在合并记录中把 UI
> 基线明确保留为 `blocked`。不得通过修改守卫、环境变量或假开关跳过基线。

### 5. 提交合并

```sh
node tools/openbot-merge/cli.js commit \
  --worktree /path/to/worktree \
  -m "Merge desktop pet ESP32 synchronization into 1.0.31 harness line"
```

提交门禁要求：full 验证通过、verified tree 未变化、没有未暂存或未跟踪文件、`MERGE_HEAD` 仍在。不要用 `--no-verify` 绕过。

### 6. 构建隔离候选

```sh
node tools/openbot-merge/cli.js build \
  --worktree /path/to/worktree \
  --entry /Users/mac/WorkBuddy/2026-10-18-01-38-45/build-on-kulang.sh
```

该命令只走 `--app-only` 受管构建，不安装 App。构建记录写入 run 目录的 `build.json`。

### 7. 实际验收与交接

至少在隔离 profile 验证：

- 多宠召唤、主宠/伴侣排序、全部收回和恢复；
- AI 伙伴、Clawd 和普通猫狗并发；
- 桌面宠物数量与 ESP32/硬件显示同步；
- 文件投喂、追逐/贴贴/互动；
- 皮肤市场加载、切换、pin 失败提示和 HTML 转义；
- 居中历史栏、Harness 工具、ACP 执行和原有安全边界；
- 浅色/深色、普通/窄窗口下的实际界面。

报告必须区分：源码测试、实际候选 App、真实硬件、正式安装。没有跑过的项目写“未验收”，不能用源码测试代替。

## 冲突判定表

| 区域 | 默认保留 | 需要额外证明 |
| --- | --- | --- |
| `main.js` 内核/安全 | 正式线 | 功能线改动了同一控制流且新测试覆盖 |
| Harness/ACP/执行边界 | 正式线 | 真实适配器或协议回归 |
| 桌宠窗口和动画 | 功能线 | 正式线 IPC/权限仍生效 |
| ESP32/硬件显示 | 功能线 | 正式线硬件生命周期和退出清理仍通过 |
| `renderer/index.html` | 正式线脚本顺序 | 实际页面无重复加载、无启动顺序回归 |
| 皮肤注册表 | 更严格校验 | 新内置包的来源、许可和角色映射 |
| 皮肤市场 bridge | 正式线 bridge | pin 返回值确认、失败提示、转义测试 |
| UI 基线 | 人工复核后的结果 | 实图/交互证据与摘要同步 |

## 失败与恢复

- 预演只是冲突预测；真正冲突以隔离 worktree 为准。
- 未提交合并可执行 `git merge --abort`，或保留现场供复核；不要删除证据目录。
- 验证失败先修根因，不修改守卫绕过；完整测试失败不能靠重跑成功覆盖旧记录。
- 构建失败保留日志、失败产物和输入摘要。并行构建使用各自 run，不共享可变 `TMPDIR`。
- 清理只删除已核对的自有临时目录和符号链接；未知目录、真实资料和其他 owner 的 WIP 不动。

## 版本与发布权

- 合并提交解决集成；独立候选再单独升版本和写 CHANGELOG。
- 不把正在进行的正式安装版本“复用”为新的宠物整合版。
- 合并分支可以构建和验收，但正式 App 替换、真实资料重开和发布结论由当前安装 owner 完成。
