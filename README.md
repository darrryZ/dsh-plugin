# Keep awake / 保持唤醒

> Windows only. Install with `dsh plugin --profile web add https://github.com/darrryZ/dsh-plugin`, then enable **Keep awake** in Plugins.

## English

Keep awake packages the original KeepAwake PowerShell script as a DeepSeek Harness plugin. When the plugin is enabled and loaded, it automatically starts a keep-awake worker for the lifetime of the current DSH Host process.

### What it does

- **Keeps an unlocked session active on AC power.** After 4 minutes of inactivity it simulates one 1-pixel mouse round trip, resetting the Windows idle timer before the 10-minute screen-lock policy fires.
- **Pauses safely.** On battery power, or when the desktop is already locked, it stops sending input and releases its keep-awake request. It never tries to unlock the screen.
- **Adds the `keep_awake` tool.** Use `action=status` to inspect the worker, `action=pause` to stop it, and `action=resume` to start it again. The tool is for the Windows host running DSH.
- **Follows the DSH plugin lifecycle.** The worker stops when DSH exits or when the plugin is disabled or removed. Enabling the plugin again, or restarting DSH, starts a new worker.

### How to use it

Enable **Keep awake / 保持唤醒** in Plugins. No manual script launch is required. In chat, ask the assistant to check keep-awake status, pause it, or resume it. The assistant calls `keep_awake` on your behalf.

The plugin switch shows whether the plugin is enabled, not whether the worker is currently healthy. Use `keep_awake` with `action=status` to see the live worker state, power source, idle time, activity-nudge count, and last update time.

Runtime files are written to:

```text
%LOCALAPPDATA%\DshKeepAwake
```

This directory contains a deployed copy of `KeepAwake.ps1`, `config.json`, `status.json`, and `keep-awake.log`. The log rotates to `.old` after 1 MB.

### Configuration

Edit the `config` block of this plugin's row in `cordis.patch.yml`, then disable and re-enable the plugin to reload it:

| Field | Default | Meaning |
|---|---:|---|
| `autoStart` | `true` | Start the worker when the plugin loads |
| `pollSeconds` | `5` | Check interval |
| `idleThresholdSeconds` | `240` | Inactivity before an activity nudge; keep it below the company's 600-second lock threshold |
| `minActionIntervalSeconds` | `30` | Minimum time between activity nudges |
| `onlyWhenOnAc` | `true` | Only keep awake while on AC power |
| `logEnabled` | `true` | Write the runtime log |
| `logMaxBytes` | `1048576` | Log rotation threshold |
| `dataDir` | `%LOCALAPPDATA%\DshKeepAwake` | Runtime and log directory |

If `idleThresholdSeconds` is 600 or more, status reports a configuration warning because the lock policy may fire before the first nudge. A paused worker stays paused until `resume` or a plugin reload; reloading also restarts it when `autoStart` is true.

### Migrating from the standalone task

The standalone version used Windows Task Scheduler and kept running even when DSH was closed. The plugin version is managed by DSH and stops when DSH exits. Do not run both at once.

1. Confirm that the old `KeepAwake-User` task and its worker are gone. In PowerShell:

   ```powershell
   Get-ScheduledTask -TaskName 'KeepAwake-User' -ErrorAction SilentlyContinue
   ```

   If it still exists, run `Uninstall-KeepAwake.cmd` from the workspace `keep-awake` directory.
2. Enable this plugin, then ask the assistant for `keep_awake` status and confirm the worker is `Active` on AC power.
3. If you still want keep-awake when DSH is closed: first set this plugin's `autoStart` to `false` and reload or disable the plugin, confirm the DSH worker has stopped, then run `Setup.cmd` from the workspace `keep-awake` directory to restore the scheduled task. This ensures only one worker runs.

If the plugin reports that another KeepAwake worker is already running, remove the old scheduled task, then call `keep_awake` with `action=resume`.

### Permissions and limitations

- Uses only the current user's permissions. It does not change group policy or registry policy and needs no administrator rights.
- Windows only.
- The current 10-minute lock comes from the domain group policy `[APPCN Policy][Global][ScreenSaver.Enable]`. This plugin uses ordinary user-mode input to avoid reaching the idle threshold; it is not a policy exemption. Confirm with IT that unattended use is allowed on a managed device, and still press `Win+L` before leaving.
- It cannot prevent manual locking, another program explicitly requesting sleep or hibernation, or system shutdown.

### Self-hosted plugin index

This repository also hosts a format-1 DSH plugin index at `https://cdn.jsdelivr.net/gh/darrryZ/dsh-plugin@main/market-index.json`. Add it under **Plugins → Discover → Index sources** to find and install this plugin without the community catalog.

---

## 中文

> 仅支持 Windows。用 `dsh plugin --profile web add https://github.com/darrryZ/dsh-plugin` 安装，然后在 Plugins 中启用 **保持唤醒**。

**保持唤醒**把原来的 KeepAwake PowerShell 脚本封装成 DeepSeek Harness 插件。插件启用并加载后，会在当前 DSH Host 进程的生命周期内自动启动保活 worker。

### 功能

- **接通电源时保活**：空闲达到 4 分钟时模拟一次 1 像素的鼠标往返，重置 Windows 空闲计时，避免触发 10 分钟无操作锁屏策略。
- **安全暂停**：切到电池或屏幕已经锁定时停止输入并释放保持唤醒请求；不会尝试解锁屏幕。
- **提供 `keep_awake` 工具**：`status` 查看状态，`pause` 暂停，`resume` 恢复；它控制的是运行 DSH 的这台 Windows 主机。
- **随 DSH 启停**：DSH 退出、插件被停用或卸载时，worker 会一起停止；再次加载插件或下次启动 DSH 时自动恢复。

### 使用

在 Plugins 页面启用 **Keep awake / 保持唤醒** 后会自动开始，无需手动启动脚本。直接在对话中让助手“查看保持唤醒状态”“暂停保持唤醒”或“恢复保持唤醒”，助手会调用 `keep_awake` 工具。

插件开关显示的是插件是否启用，不等于 worker 当前一定健康。请让助手调用 `keep_awake` 的 `status` 查看实时 worker 状态、供电状态、空闲时间、保活次数和最后更新时间。

运行数据位于：

```text
%LOCALAPPDATA%\DshKeepAwake
```

其中包括运行副本 `KeepAwake.ps1`、`config.json`、实时状态 `status.json` 和日志 `keep-awake.log`。日志超过 1 MB 后轮换为 `.old`。

### 配置

修改插件行的 `config`（`cordis.patch.yml`）后，在 Plugins 页面关闭再启用插件以重新加载：

| 字段 | 默认值 | 含义 |
|---|---:|---|
| `autoStart` | `true` | 插件加载时自动启动 worker |
| `pollSeconds` | `5` | 检查间隔 |
| `idleThresholdSeconds` | `240` | 空闲达到多少秒后模拟输入；应低于公司的 600 秒锁屏阈值 |
| `minActionIntervalSeconds` | `30` | 两次模拟输入的最短间隔 |
| `onlyWhenOnAc` | `true` | 只在接通电源时生效 |
| `logEnabled` | `true` | 是否写运行日志 |
| `logMaxBytes` | `1048576` | 日志轮换阈值 |
| `dataDir` | `%LOCALAPPDATA%\DshKeepAwake` | 运行数据和日志目录 |

如果 `idleThresholdSeconds` 大于等于 600，状态会给出配置警告，因为锁屏策略可能先于第一次保活触发。`pause` 后会保持暂停，直到调用 `resume` 或重新加载插件；`autoStart` 为 `true` 时重新加载会重新启动 worker。

### 从旧计划任务迁移

旧版通过 Windows 任务计划程序在每次登录后独立运行，即使 DSH 没有打开也会继续保活。插件版由 DSH 托管，**关闭 DSH 后保活会停止**。不要让两边同时运行：

1. 确认旧的 `KeepAwake-User` 计划任务和 worker 已不存在。在 PowerShell 中运行：

   ```powershell
   Get-ScheduledTask -TaskName 'KeepAwake-User' -ErrorAction SilentlyContinue
   ```

   如果仍存在，在工作区的 `keep-awake` 目录运行 `Uninstall-KeepAwake.cmd`。
2. 启用本插件，然后让助手查看 `keep_awake` 状态，确认接通电源时 worker 为 `Active`。
3. 如果仍需要 DSH 关闭时持续保活：先把本插件的 `autoStart` 设为 `false` 并重新加载或停用插件，确认 DSH 的 worker 已停止，再在工作区的 `keep-awake` 目录运行 `Setup.cmd` 恢复计划任务。这样可以确保只有一个 worker 在运行。

如果插件提示已有另一个 KeepAwake worker 在运行，请先移除旧计划任务，再让助手执行 `keep_awake` 的 `resume`。

### 权限与限制

- 仅使用当前用户权限，不修改组策略或注册表策略，不需要管理员权限。
- 仅支持 Windows。
- 当前 10 分钟锁屏来自公司域组策略 `[APPCN Policy][Global][ScreenSaver.Enable]`；本插件只是以正常用户态输入避免空闲计时达到阈值，并非策略豁免。在受管设备上长期无人值守运行前，请确认符合公司规定；离开座位时仍建议手动按 `Win+L` 锁屏。
- 不保证阻止手动锁屏、第三方程序主动请求休眠或系统关机。

### 自建插件索引

本仓库还提供一份 DSH 格式 1 的插件索引：`https://cdn.jsdelivr.net/gh/darrryZ/dsh-plugin@main/market-index.json`。在 **Plugins → Discover → 索引源** 添加该 URL，即可直接找到并安装本插件，无需等待社区目录。
