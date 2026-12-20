# Orca `v1.4.214-custom.0.6.0` → `v1.4.314-custom.0.7.0` 升级与降级指南

本指南面向桌面端（Windows / Linux / macOS）及远程服务器（SSH 托管 / 独立 Linux 服务器）用户，说明从 `0.6.0` 升级到 `0.7.0` 的主要变化、升级前准备、安全降级回 `0.6.0` 的完整步骤，以及降级后再次升级回 `0.7.0` 时的衔接方式。

---

## 1. 版本变化速览（`0.6.0` → `0.7.0`）

1. **多窗口架构切换为上游原生多窗口**
   - `0.6.0` 中的定制独立副窗口（分离式右侧边栏）已替换为上游 Orca 原生多窗口架构，多窗口下的编辑器、LSP 能力与快捷聊天均完整支持。
   - 升级首次启动时，`0.6.0` 独立副窗口中尚未保存的草稿会自动导入，并在磁盘上保留经 SHA-256 校验的恢复副本（兜底导出），不会静默丢失。

2. **Antigravity 会话改为按会话隔离的独立目录（slot）**
   - `0.7.0` 不再让所有 Antigravity 会话共用同一个目录，而是为每条会话分配独立 slot 目录，避免并发对话互相干扰。
   - 升级后**不会**一次性改写全部历史会话，而是在你首次于 `0.7.0` 中启动或恢复某条旧会话的 provider 时按需迁入独立 slot（仅只读浏览会话列表不会触发迁移）；迁移提交后，未变更的原件会归档到原标准目录下的 `pre-slot-migration-backup/` 中保留。

3. **远程终端守护协议由 v68 升级到 v75，RPC 采用增量能力兼容**
   - 新版 `orcad` 将远程终端守护协议升级为 v75 并引入分离式终端托管进程（`pty-host` v2），同时向下兼容仍在运行中的旧版 v68 后台终端。
   - 终端协议演进与客户端—服务器 RPC 相互独立：RPC 通过能力字段增量协商而未提升最低协议版本，因此 `0.7.0` 桌面端可以直接连接尚未升级的 `0.6.0` 远端服务器；远端升级时同时增强了活跃终端与活跃原生对话保护（详见第 3、4 节）。

4. **原有定制功能全部保留，Python 高亮切换至新引擎**
   - 快捷聊天（Quick Chat）、编辑器与 Diff 的 LSP 语义高亮与跨文件跳转、普通代码编辑器行内评论、终端 VT200 8-bit 鼠标协议（如 `htop` 鼠标操作）、可滚动的右键「添加到当前聊天 / 发送评论」菜单以及设置页远端批量升级均完整保留。
   - Python 语法高亮改为上游 `@pierre/highlights` + LSP 语义高亮组合。

---

## 2. 升级前建议准备

在安装并首次启动 `0.7.0` 之前，建议按以下顺序完成准备：

1. **先保存所有未保存文件**
   - 重点保存 `0.6.0` 独立副窗口（分离侧边栏）以及主窗口中所有尚未保存的文件。虽然 `0.7.0` 具备自动导入与磁盘兜底恢复机制，提前手动保存仍然最稳妥。

2. **等待正在执行的对话完成并彻底退出 Orca**
   - 等待所有运行中的原生 Chat（含 Antigravity 等）完成当前回合。
   - 完整退出 Orca 客户端，确认任务管理器 / 系统托盘 / `ps` 中已无残留的 Orca 主进程或 `agy` 进程。

3. **离线完整备份数据目录（含 SQLite `-wal` / `-shm` 文件）**
   - **务必在 Orca 完全退出后再备份**，不要在程序运行时拷贝数据库文件。
   - **一定要整目录复制，连同 SQLite 数据库旁的 `-wal`、`-shm`（以及可能存在的 `-journal`）文件一起备份**；仅单独复制 `.db` 文件可能导致最近写入的数据缺失或恢复后数据库损坏。

   桌面端常见默认目录位置如下：

   | 操作系统    | Orca 用户数据目录（默认）                                                   | Google / 通用 Antigravity 目录（默认） |
   | ----------- | --------------------------------------------------------------------------- | -------------------------------------- |
   | **Windows** | `%APPDATA%\Orca`（通常为 `C:\Users\<用户名>\AppData\Roaming\Orca`）         | `%USERPROFILE%\.gemini`                |
   | **Linux**   | `~/.config/Orca`（若设置了 `XDG_CONFIG_HOME` 则为 `$XDG_CONFIG_HOME/Orca`） | `~/.gemini`                            |
   | **macOS**   | `~/Library/Application Support/Orca`                                        | `~/.gemini`                            |

   > 提示：
   >
   > - 桌面端若需指定自定义用户数据目录，应通过启动参数 `--user-data-dir="<自定义目录>"` 指定（Windows 启动流程会优先保留显式 `--user-data-dir`，未传时才使用系统漫游 `%APPDATA%\Orca`）。`ORCA_USER_DATA_PATH` 是桌面端启动后由 Electron 解析结果回填给子进程 CLI 的内部环境变量，**不是**桌面端覆盖开关。
   > - `--user-data-dir` 仅隔离 Orca 自身的配置、工作区、数据库以及 Orca 托管账号目录（位于该数据目录内），**不会隔离**当前系统用户的 `~/.gemini`（Windows 下为 `%USERPROFILE%\.gemini`）；备份时请一并备份该 `.gemini` 目录。
   > - 远程服务器（SSH 托管 / 独立 Linux `orcad`）的目录布局见第 3.2 节与第 4 节。

4. **有远程服务器时，建议先只升级桌面端**
   - 先升级本地 `0.7.0` 桌面端并验证工作区正常，再按需升级远程 SSH 或独立 Linux 服务器。

---

## 3. 从 `0.6.0` 升级到 `0.7.0` 的具体注意事项

### 3.1 桌面端首次启动会发生什么

1. **旧副窗口标签与未保存草稿自动迁移 + 磁盘兜底**
   - 首次启动 `0.7.0` 时，程序会自动导入 `0.6.0` 独立副窗口中的打开文件与未保存草稿。
   - 若某份未保存草稿与主窗口中的同文件存在内容冲突、对应工作区已失效/被清理或原路径缺失，程序会将其转换为带来源标识的无标题恢复标签页（标签名称中带有 `recovered from ...`，跨宿主或 SSH 来源还会附带宿主/目标限定前缀）。
   - **强校验兜底与写冻结**：正常 SQLite 启动路径下，所有待恢复或待清理工作区中的未保存草稿都会先以暂存替换方式写入磁盘并复核 SHA-256 哈希，在全部校验通过前自动冻结配置写入，防止旧草稿被覆盖（若由极早期纯 JSON `orca-data.json` 首次转换为 SQLite，则会先发布转换库再把待导出草稿队列交给运行时 store 按同一写冻结流程落盘）。
   - **磁盘恢复目录位置**：
     - 恢复目录固定位于**当前活动 Profile 的 `profile-state.db`（与该 Profile 的 `dataFile` 同父目录）**下的 `recovered-auxiliary-drafts/`。
     - **不要按 Profile 数量猜测路径**：即使只使用单个默认 Profile，状态文件通常也位于 `<Orca 用户数据目录>/profiles/<profileId>/`（例如默认本地 Profile 通常在 `profiles/local-default/recovered-auxiliary-drafts/`）。直接查找当前 Profile 的 `profile-state.db` 同级目录下的 `recovered-auxiliary-drafts/` 最为可靠。
     - 目录内包含每份草稿的纯文本文件、同名 `.meta.json` 来源信息，以及总清单 `recovery-status.json`。
     - **导出失败时的边界**：如果磁盘已满或目录只读导致导出本身失败，配置写入会持续保持冻结以防覆盖旧草稿，但此时 **`recovery-status.json` 本身也可能无法落盘**（仅在可写入时记录 `status: "failed"`），需结合主进程日志、磁盘空间与权限一并排查。

2. **Antigravity 旧会话按需迁入独立 slot**
   - 升级后，当你首次在 `0.7.0` 中启动或恢复某条旧 Antigravity 会话的 provider 时，系统会将该会话（数据库、WAL/SHM 附属文件、`annotations` 与 `brain`/子代理目录）迁入独立 slot 目录：
     - 默认路径：`<Orca 用户数据目录>/agy-sessions/<slot>/`
     - Windows 跨盘符兜底路径（当 Orca 用户数据目录与该会话所属 `geminiDir` 不在同一盘符时）：`<对应 geminiDir>\sessions\<slot>\`（Google / 通用账号通常为 `%USERPROFILE%\.gemini\sessions\<slot>\`）。
   - 每个 slot 目录内都会写入 `.orca-slot-origin.json`，记录该会话原本归属的真实标准目录（`canonicalAppDataDir` 与 `homeKind`）：
     - **Google / 通用账号（`google-canonical`）**：`<用户主目录>/.gemini/antigravity-cli`（POSIX 下为 `"$HOME/.gemini/antigravity-cli"`，Windows 下为 `%USERPROFILE%\.gemini\antigravity-cli`）。
     - **Orca 托管账号（非 Google 登录，如 API Key / Agent Platform 等，`orca-owned`）**：**`<Orca 状态目录>/antigravity-agy-chat/antigravity-acp`**（或早期历史托管目录 **`<Orca 状态目录>/antigravity-chat/antigravity-acp`**），具体以账号绑定 `accountHome.path` 为准，**不是** `~/.gemini/antigravity-acp`。
   - 迁移提交成功后，原标准目录中未发生改动的原件会自动归档至：
     - `<原标准目录>/pre-slot-migration-backup/<conversationId>/`（重复归档同一会话时可能附带额外后缀以避免覆盖旧归档）。
     - 内含 `conversations/`、`annotations/`、`brain/` 以及记录归档时间与来源的 `manifest.json`（Linux/macOS 下归档文件设为只读防止误改）。

### 3.2 远程 SSH 与独立 Linux 服务器的升级策略

- **协议与目录边界**：
  - **协议兼容**：`0.7.0` 桌面端连接未升级的 `0.6.0`（终端协议 v68）远端可正常工作，不必强求第一时间同步升级所有远端。
  - **不同部署形态的目录分工**：
    - **SSH 托管服务器**：部署/运行时目录默认在远端登录用户的 `~/.orca-remote`（多机共享主目录如 NFS 环境下按机器隔离在 `~/.orca-remote/hosts/<machineKey>/.orca-remote`）；状态/数据目录默认在 `~/.orca`（共享主目录下按机器隔离为 `~/.orca-<machineKey前8位>`）。
    - **独立 Linux 服务器**：数据根目录按优先级解析 `ORCA_USER_DATA` → `$XDG_DATA_HOME/Orca` → `~/.orca`（以实际运行服务的系统账号身份解析）；受监督自动更新的激活意图文件（如 `orcad-pending-activation.json`、`orcad-update-notice.json`）保存在该数据根目录下的 `.orca-remote/` 中。
  - **独立服务器首次升级前提**：`0.6.0` 版本的独立部署 `orcad` **尚未内置 `0.7.0` 的受监督自动更新适配器**，因此无法通过新版对话框的自动更新按钮直接从 `0.6.0` 自动升级，仍需手动替换 `0.7.0` 对应的服务器安装包。下文所述的独立服务器自动安装与活跃对话确认 UI，仅适用于**符合条件的 `0.7.0+` 受监督 Linux 安装**（**`Linux x64`** 架构、由 `orca serve --supervise` 接管、非 SSH 托管槽位、非 AppImage、安装形态为 **`node-tarball` 或 `activated-slot`**（不含 `standalone-bun` 或 `arm64`），且数据目录 `.orca-remote` 可写）。

- **不同运行状态下的保护与确认边界**：
  1. **普通在线终端（后台 daemon 托管）**：
     - 在 **设置 → 远程 Orca 服务器** 的批量升级对话框中，若选中主机存在已计数的活跃终端，顶部会显示运行中的主机数与终端数，按钮变为 **「仍然更新（N）」**。
     - 确认后重启 `orcad` **不会杀死**这些终端：它们会继续运行在原有后台 daemon 中，待新版 `orcad` 启动后窗格自动重连。
  2. **进程内终端（in-process terminals）**：
     - 若远端终端 daemon 降级或未启动，终端直接运行在 `orcad` 进程内，重启必然中断这些终端。
     - 此时系统会强制阻止升级（不可勾选，强制选项也无法绕过），必须先关闭这些终端后再升级。
  3. **未计数终端（`liveSessions = null`，无法获取终端数量）**：
     - 在 **设置 → 远程 Orca 服务器** 的批量升级对话框中，若某主机显示有可用更新（`availableUpdate`）、当前已知无活跃原生对话（`chatSessions = 0`）且此前**未曾**因未计数终端或活跃对话触发过延后（无 `deferredUpdate`），该主机**可能会被默认勾选**。
     - **但默认勾选绝不代表静默授权强制跳过**：批量升级绝不会隐式下发 `uncounted: true`（也不会隐式强制结束进程内终端或活跃对话）。执行时若终端计数仍无法取得，该主机仍会安全延后（`deferred`），需单独排查或单机明确确认；且即使单机确认，系统也只会在证明无存活 daemon 且无活跃原生对话时放行，绝不会绕过原生对话保护。
     - 若此前已因未计数终端触发过延后，批量升级不会再默认勾选该主机。
  4. **原生 Chat 活跃（或无法确认对话状态）**：
     - 重启远端 `orcad` 会中止正在执行中的原生 Chat 当前回合，因此**默认禁止通过终端确认绕过**：
       - **SSH 托管服务器**：检测到活跃对话（`chatSessions > 0`）或已因活跃对话延后的主机，批量升级不会默认勾选，确认「有活跃终端仍然更新」也不会中断活跃原生对话；请等待回合结束后再升级（仅命令行显式使用 `--force --yes` 时才会接受中断）。
       - **独立部署的 Linux 服务器（`0.7.0+` 受监督安装，「更新远程 Orca 服务器」对话框及移动端更新面板）**：系统在**发起安装（install）前**即时读取远端重启影响（`restartImpact`），而非仅在初次拉取列表时静态保证顶部显示完整风险。检测到可逐项确认的活跃原生对话时，**「全部更新」会自动跳过该服务器**，并在顶部与对应行给出提示，需等待对话结束或在对应行点击 **「仍然更新」** 明确确认当前活跃对话后才会重启安装（移动端同样在复核同一目标与已展示风险后，仅传递用户已确认且仍在运行的对话 ID）。
       - 若远端还存在无法逐项确认的额外活跃会话（如快捷聊天 Quick Chat 或正在启动中的隐藏/未列出对话），对话框会明确提示**先手动停止或关闭这些会话**再重试，不会提供强行跳过；最终安装端始终保留完整准入重检。
       - **移动端经旧版 `0.6.0` 桌面中继时的限制**：若手机端通过**尚未升级的 `0.6.0` 桌面端中继**去更新已升级到 `0.7.0` 的远端服务器，旧版中继无法透传 `confirmedActiveChatIds`，远端仍会拒绝带活跃对话的重启；请先将中继桌面端升级到 `0.7.0`，或改为直连目标服务器 / 先手动停止活跃对话后再重试。
- **多代在线 daemon 保留**：
  - 从 `0.6.0`（v68）升级到 `0.7.0`（v75）后，若仍有旧终端在线，新版 `orcad` 会通过主目录与 relay 双根盘点保留旧代际 daemon 及其版本目录并锁定防垃圾回收，直到该代际终端全部退出后才自动清理；之后新打开的终端会自动使用新版 v75 daemon。

---

## 4. 如何从 `0.7.0` 安全降级回 `0.6.0`

### 重要前提

在执行任何降级操作前，请务必确认：

1. **完全退出 `0.7.0` 客户端**，并确认后台没有正在运行的原生 Chat、Antigravity（`agy`）或 Orca 进程。
2. 本机已安装 **Node.js 22.13+ LTS**（降级导出脚本直接导入 Node 内置 `node:sqlite` 做完整性校验；Node `22.5–22.12` 默认仍需 `--experimental-sqlite` 开关，使用 **22.13 及以上 LTS** 无需任何额外参数）。
3. 先对当前的 `0.7.0` 用户数据目录（含 SQLite `-wal`/`-shm` 与 Orca 托管账号目录）及系统用户 `~/.gemini`（Windows 下为 `%USERPROFILE%\.gemini`）做好离线完整备份。

### 步骤 1：将本机 `0.7.0` 的 Antigravity 会话导出回 `0.6.0` 标准目录

`0.6.0` 只识别各账号对应的标准目录（Google / 通用账号为 `<用户主目录>/.gemini/antigravity-cli`，Orca 托管账号为 `<Orca 状态目录>/antigravity-agy-chat/antigravity-acp` 或历史 `<Orca 状态目录>/antigravity-chat/antigravity-acp`），不会读取 `0.7.0` 的独立 slot 目录。如果你在 `0.7.0` 期间使用过 Antigravity（新建、继续或打开过旧对话），请先运行导出脚本将本机 slot 中的会话写回各自记录的标准目录。

> 脚本位于仓库 `config/scripts/antigravity/` 下。若未克隆完整源码，需下载同目录的**全部七个运行时文件**放在同一文件夹即可运行：
> `export-antigravity-slots-to-canonical.mjs`、`export-antigravity-slots-fingerprint.mjs`、`export-antigravity-slots-handoff.mjs`、`export-antigravity-slots-recovery.mjs`、`export-antigravity-slots-audit.mjs`、`export-antigravity-slots-scan.mjs`、`export-antigravity-slots-tx.mjs`。

> **关键操作原则（务必遵守）**：
>
> - **预演（`--dry-run`）与正式执行必须复用完全相同的根目录（`--data-dir` / `--slots-dir`）、过滤（`--id`）和账号/目标参数**，只差 `--dry-run` 这一个开关。
> - **切勿只看退出码 `0` 判断成功！** 若使用默认参数且默认 slot 根目录不存在或为空，脚本处理 0 条会话仍会返回退出码 `0`；如果实际使用的是自定义 `--user-data-dir`，正式执行时漏传 `--data-dir` 不仅可能空跑返回 `0`，更危险的是若默认目录里另有其他配置的真实会话，反而会**误导出并退役错误配置的会话**！
> - **切勿在 POSIX Bash/Zsh 中给 `~` 加引号**（`"~/.gemini/..."` 不会展开 `~`），也**切勿在 PowerShell 中使用 `%USERPROFILE%` / `%APPDATA%`**（PowerShell 不会展开 `%VAR%`）。请严格按所用 Shell 使用下方对应示例或直接写绝对路径。

1. **先执行 `--dry-run` 预演检查，核对明细后再用完全相同的参数正式执行**

   - **场景 A：使用默认 Orca 用户数据目录**（Windows PowerShell 与 POSIX Bash/Zsh 命令相同）

     ```bash
     # 1) 预演（不会修改任何文件）
     node config/scripts/antigravity/export-antigravity-slots-to-canonical.mjs --dry-run

     # 2) 核对下方检查清单无误后，复用完全相同范围正式执行
     node config/scripts/antigravity/export-antigravity-slots-to-canonical.mjs
     ```

   - **场景 B：使用自定义 Orca 用户数据目录**（例如通过 `--user-data-dir` 运行的独立环境或免安装版）

     Windows PowerShell（使用绝对路径或 `$env:APPDATA` / `$env:USERPROFILE`）：

     ```powershell
     # 1) 预演
     node config/scripts/antigravity/export-antigravity-slots-to-canonical.mjs --data-dir "D:\orca-0.7-test-data" --dry-run

     # 2) 核对无误后，传入完全相同的 --data-dir 正式执行
     node config/scripts/antigravity/export-antigravity-slots-to-canonical.mjs --data-dir "D:\orca-0.7-test-data"
     ```

     Linux / macOS（POSIX Bash / Zsh，使用双引号 `"$HOME/..."`）：

     ```bash
     # 1) 预演
     node config/scripts/antigravity/export-antigravity-slots-to-canonical.mjs --data-dir "$HOME/orca-0.7-test-data" --dry-run

     # 2) 核对无误后，传入完全相同的 --data-dir 正式执行
     node config/scripts/antigravity/export-antigravity-slots-to-canonical.mjs --data-dir "$HOME/orca-0.7-test-data"
     ```

   - **正式执行前必须在 `--dry-run` 输出中逐项核对**：
     1. 计划处理的会话**总数量**是否与预期一致（不要放过 0 条空成功）。
     2. 每条记录的 **conversation ID** 是否全部在预期清单中。
     3. 每条记录的 **`slotDir -> canonicalDir` 真实目标路径** 是否正确指向对应账号的标准目录。
     4. 每条记录的状态是否符合预期且 `errors=0`：
        - `would-export`（正式执行为 `exported`）：标准目录尚无副本，将导出并退役 slot。
        - `would-handoff-identical`（正式执行为 `handed-off-identical`）：标准目录已有完全相同的副本；正式执行会校验标准库完整性、写入交接清单并退役同源活跃 slot，确保之后在 `0.6.0` 中继续对话并再升回 `0.7.0` 时不会漏掉 `0.6.0` 的续写内容。
        - `would-overwrite`（仅配合 `--force` 出现，正式执行为 `overwritten`）：将备份旧目标后阶段式覆盖。
        - `skipped-migrating`：未发生改动的半迁移占位，安全跳过。
        - `blocked-copy-in-progress`：该 slot 存在未完成的 fork/复制标记（`.orca-copy-in-progress.json`），预演与正式执行均会统一拦截报错（见 Q2）。
        - `recovered-retirement`（仅正式执行出现）：检测到上次导出在发布完成后、退役完成前中断，且复核标准库与源 slot 均未偏离当时那一代后，已自动向前完成退役与交接。
        - `already-handed-off`（指定 `--id` 重跑时出现）：该会话已在前一轮成功交接并退役，且标准库已在临时副本上通过 SQLite `PRAGMA quick_check` 快速一致性校验（并非全量完整性证明）并与交接清单一致，可直接满足本次同目标的 `--id` 批次请求（若改指不同 `--canonical-dir`，即使带 `--override-origin` 也会拒绝）。
        - `blocked-out-of-scope-journal`：目标标准目录中存在属于其他 `--data-dir` / `--slots-dir` 或未选中 `--id` 的未完成导出日志；脚本绝不越权恢复，需先按原范围恢复。
        - `error-recovery-source-changed`：上次导出在发布后中断，但之后源 slot 已被继续修改或新增文件（例如暂缓降级后继续使用 `0.7.0`）；预演与不带 `--force` 的正式执行都会拒绝静默退役并保留两端。

2. **当标准目录已存在内容不同的旧副本时（使用 `--force`）**

   默认情况下，若标准目录中已有同 ID 但内容不同的副本，脚本会报 `conflict-canonical-exists` 并拒绝覆盖（不显示 `would-overwrite`）。确认要以 `0.7.0` 的最新进度覆盖时，**请务必先用完全相同的根目录与过滤参数运行 `--force --dry-run`**（建议先用 `--id <会话ID>` 单条核验），确认每条 `would-overwrite` 的 ID 与目标路径无误后，再去掉 `--dry-run` 执行正式命令：

   Windows PowerShell：

   ```powershell
   # 1) 先同范围预演 --force（可按需附加 --data-dir "..." 与 --id "<会话ID>"）
   node config/scripts/antigravity/export-antigravity-slots-to-canonical.mjs --data-dir "$env:APPDATA\Orca" --force --dry-run

   # 2) 核对所有 would-overwrite 条目与目标路径无误后，复用完全相同参数正式执行
   node config/scripts/antigravity/export-antigravity-slots-to-canonical.mjs --data-dir "$env:APPDATA\Orca" --force
   ```

   Linux / macOS（POSIX Bash / Zsh）：

   ```bash
   # 1) 先同范围预演 --force（macOS 将数据目录换为 "$HOME/Library/Application Support/Orca"）
   node config/scripts/antigravity/export-antigravity-slots-to-canonical.mjs --data-dir "$HOME/.config/Orca" --force --dry-run

   # 2) 核对所有 would-overwrite 条目与目标路径无误后，复用完全相同参数正式执行
   node config/scripts/antigravity/export-antigravity-slots-to-canonical.mjs --data-dir "$HOME/.config/Orca" --force
   ```

3. **常用命令行参数说明**（运行 `--help` 可查看全部选项）

   | 参数                                           | 说明                                                                                                                                                                                                                                                   |
   | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
   | `--dry-run`                                    | 预演并打印计划操作，不修改任何源或目标文件，也不恢复未完成日志；会检测并报告未完成日志与 `blocked-copy-in-progress`，对请求中的已交接 ID（`already-handed-off`），会在临时副本上执行 SQLite `PRAGMA quick_check` 快速一致性校验（并非全量完整性证明）  |
   | `--force`                                      | 当标准目录已存在内容不同的旧副本时，允许备份原目标后阶段式覆盖（务必先同范围运行 `--force --dry-run` 核对）                                                                                                                                            |
   | `--id <会话ID>` / `--conversation-id <会话ID>` | 仅导出指定会话 ID（可重复指定多个；前轮已成功交接且同目标标准库在临时副本上通过 SQLite `PRAGMA quick_check` 快速一致性校验的 ID 会标为 `already-handed-off` 并放行，改指不同目标、真正缺失或交接不一致仍报错退出）                                     |
   | `--data-dir <路径>`                            | 指定自定义 Orca 用户数据目录（用于推导默认 `agy-sessions` 路径及 Orca 托管账号候选目录）                                                                                                                                                               |
   | `--slots-dir <路径>`                           | 手动指定 slot 根目录（可重复指定；指定后会取代默认推导的 slot 根目录）                                                                                                                                                                                 |
   | `--gemini-dir <路径>`                          | 指定自定义 `.gemini` 目录（默认 `~/.gemini`；**不会**重写 slot 中已记录的 `.orca-slot-origin.json` 来源）                                                                                                                                              |
   | `--canonical-dir <路径>`                       | 显式指定导出的目标标准目录（仅当与 `.orca-slot-origin.json` 一致，或配合 `--allow-missing-origin` / `--override-origin` 时生效）                                                                                                                       |
   | `--orca-home`                                  | `--canonical-dir <gemini-dir>/antigravity-acp` 的快捷写法；**注意**它会直接拼在传入的 `--gemini-dir` 之下（未传 `--gemini-dir` 时指向 `~/.gemini/antigravity-acp`，而 Orca 托管账号实际目录是 `<Orca 状态目录>/antigravity-agy-chat/antigravity-acp`） |
   | `--allow-missing-origin`                       | 允许将缺少 `.orca-slot-origin.json` 的极早期测试版 slot 导出到 `--canonical-dir`                                                                                                                                                                       |
   | `--override-origin`                            | 强制覆盖活跃 slot 内记录的原目录到 `--canonical-dir`（**高风险，不要批量使用**；写错账号目录会导致 `0.6.0` 不可见或再升级回 `0.7.0` 时拒绝迁入；已交接且无活跃源的 `already-handed-off` ID 不能通过 `--override-origin` 改投不同的 `--canonical-dir`） |
   | `--prefer-slot <路径>`                         | 当同一会话在多个同源 slot 中出现内容冲突时，显式指定以哪个 slot 为准（跨不同标准目录的冲突仍会拒绝）                                                                                                                                                   |
   | `--json`                                       | 输出机器可读的 JSON 摘要，便于脚本核对数量、ID 与路径                                                                                                                                                                                                  |
   | `-h`, `--help`                                 | 查看完整帮助信息                                                                                                                                                                                                                                       |

4. **多账号自动路由、阶段式事务日志、交接退役与退出码说明**
   - **默认信任 `.orca-slot-origin.json` 自动路由**：脚本会严格读取每个 slot 内的 `.orca-slot-origin.json`，自动将 Google / 通用账号会话导回 `<用户主目录>/.gemini/antigravity-cli`，将 Orca 托管会话导回 `<Orca 状态目录>/antigravity-agy-chat/antigravity-acp`（或历史 `antigravity-chat/antigravity-acp`）。除非处理缺少 origin 的极早期 slot，通常无需传入 `--canonical-dir` / `--orca-home`，也不要批量使用 `--override-origin`。
   - **阶段式替换、事务日志与恢复边界**：
     - 导出过程先在目标标准目录的 `.orca-export-journals/` 中暂存新文件并备份目标原文件，复核源 slot 在导出期间未被其他进程修改，并在独立验证副本上对导出前后的 SQLite 数据库执行 `PRAGMA quick_check` 与内容指纹校验。
     - **诚实边界**：脚本依赖常规文件系统拷贝与 `rename`（并非硬件断电级持久化 `fsync` 屏障），因此**不能承诺**遭遇硬件突然断电时具备硬件级原子持久化保证；请在供电稳定环境下操作，并提前做好离线完整备份。
     - **中断后受控恢复、源变更拦截与范围隔离**：
       - 若上次导出中途异常退出，使用**完全相同的 `--data-dir` / `--slots-dir` 与 `--id` 范围**重新运行正式命令（不带 `--dry-run`），脚本会在扫描前发现相关标准目录并仅恢复**完全属于本次范围**的遗留日志（`committing` 自动按备份回滚；`canonical-published-retiring` 向前完成交接与退役并输出 `recovered-retirement`）。
       - **源变更保护**：进入 `canonical-published-retiring` 前会逐 slot 记录 DB/sidecars、注释、brain 与子代理源指纹（含 `--prefer-slot` 被替代副本）；恢复时会联合核对仍活动与已归档文件是否完整重建当时的那一代。若中断后你暂缓降级并继续在 `0.7.0` 续写，`--dry-run` 与不带 `--force` 的正式执行都会报 `error-recovery-source-changed` 并拒绝退役，完整保留两端；仅在核实确认要以新版活动 slot 覆盖标准库且旧日志尚未移走任何归档文件时，方可用 `--force --dry-run` 核对后带 `--force` 重新覆盖导出。
       - **跨根 / 跨 ID 范围隔离**：若共享标准目录（如多个 `--data-dir` 共用同一 `~/.gemini`）中存在属于其他数据根或未选中 `--id` 的未完成日志（或跨多 slot 事务只有部分 slot 在本次范围内），脚本**绝不越权执行或隐藏变更**，而是直接报 `blocked-out-of-scope-journal` 并返回 `1`，要求先按原 `--data-dir` / `--slots-dir` 与 `--id` 范围恢复。
   - **交接清单、同源多 slot 联组消费、相同副本与一致性审计**：
     - 无论是新导出（`exported`）、覆盖（`overwritten`）还是与标准目录内容一致的副本（`handed-off-identical`），校验通过后都会写入交接清单 `.orca-downgrade-handoffs/<conversationId>.json`（同批退役多个同源 slot 时记录共享 `handoffGroupId`、`primarySlotDir` 与 `relatedSlotDirs`），并将同源活跃 slot 文件**非破坏性地移入** `.orca-retired-handoffs/<conversationId>-<时间戳>-<短ID>/` 归档。再次升级回 `0.7.0` 消费标准库时，同组从属交接清单会同步转为可验证的 `superseded-by-sibling` 状态，不再导致下一次 `--dry-run` 误报悬空交接。
     - 每次运行结束后脚本都会执行一致性审计，确认不存在残留未完成日志且所有交接清单均对应有效的标准目录数据库（或已验证的同组消费方）与已退役的 slot 状态。
   - **退出码与 `--id` 批次部分失败重跑**：
     - `0`：本次运行范围内无错误且一致性审计通过（**仍请核对导出的会话总数、ID 与目标路径**）。
     - `1`：发生参数错误、冲突、未完成 fork（`blocked-copy-in-progress`）、未完成/超范围/源变更日志、校验失败、文件占用或权限问题。批量运行返回 `1` 时，修复问题后可直接以**相同参数（含相同 `--id` 列表）**重跑直至返回 `0`：前一轮已成功完成交接且同目标标准库在临时副本上通过 SQLite `PRAGMA quick_check` 快速一致性校验（并非全量完整性证明）的 ID 会显式列为 `already-handed-off`，其余未完成 ID 会继续恢复或导出。

### 步骤 2：后台会话与配置文件说明

- `0.7.0` 在更新后台会话（无对应打开标签页的会话）时，会同步维护兼容 `0.6.0` 的元数据投影。
- 正常退出 `0.7.0` 后切回 `0.6.0`，后台会话列表与主配置文件可直接兼容读取，**无需手动编辑或回滚 SQLite 数据库**。

### 步骤 3：安装或切回 `0.6.0` 桌面端

- **Windows 安装版**：先卸载 `0.7.0`（保留用户数据，不要手动删除 `%APPDATA%\Orca`），再运行 `0.6.0` 的 `orca-windows-setup.exe`。
- **Windows 免安装版**：直接启动 `0.6.0` 的 `orca-windows-x64-portable.zip` 解压目录中的 `Orca.exe`。
- **Linux**：直接切换回 `0.6.0` 的 `orca-linux.AppImage`。
- 启动后确认工作区、快捷聊天、后台会话及导出的 Antigravity 会话均正常显示。

### 关于远程 `orcad` 服务器的降级说明

> **务必注意**：
>
> 1. 在本机执行上文步骤 1 的导出脚本，**只处理本机的 Antigravity slot，不会导出任何远程主机上的 Antigravity 会话**。
> 2. 远程主机的**部署目录**与**状态/数据目录**彼此独立：仅清理部署目录（如 `~/.orca-remote`）只会丢弃版本部署/激活记录而未必回退状态目录；若清理状态目录或用升级前备份覆盖状态目录，则会**丢失升级到 `0.7.0` 之后在该远端主机上产生的新工作**——在未单独备份并导出升级后远端数据的前提下，**远端回退不是无损操作**。

- **如果远端尚未升级（仍为 `0.6.0`）**：切回 `0.6.0` 桌面端后直接连接即可。
- **如果远端 `orcad` 已经升级到 `0.7.0`**：
  - `0.6.0` 中的反降级保护是针对 SSH 托管主机的**自动激活策略**（连接时若发现远端激活记录显示活跃版本高于当前客户端，会跳过自动激活/降级，防止旧客户端破坏新版状态），而**不是**一刀切的网络连接禁令。
  - **推荐做法**：继续使用 `0.7.0` 桌面端连接已升级到 `0.7.0` 的远端服务器。
  - **确需将某台远端主机手动回退到 `0.6.0` 时**，请以该主机**实际运行 `orcad` 的服务用户身份**逐主机执行以下核查与步骤：
    1. **核实该主机的三类目录根**：
       - **SSH 托管主机**：确认部署目录（通常 `~/.orca-remote`，共享主目录下为 `~/.orca-remote/hosts/<machineKey>/.orca-remote`）、状态目录（通常 `~/.orca`，共享主目录下为 `~/.orca-<machineKey前8位>`），以及远端用户的 Antigravity 账号目录（`~/.gemini/antigravity-cli` 和 `<远端状态目录>/antigravity-agy-chat/antigravity-acp` 等）。
       - **独立 Linux 服务器**：确认程序安装目录、数据根目录（按 `ORCA_USER_DATA` → `$XDG_DATA_HOME/Orca` → `~/.orca` 解析，含其下的 `.orca-remote/` 激活意图目录），以及远端服务用户的 Antigravity 账号目录。
    2. **停机并离线备份**：结束该主机上的所有活跃终端与对话，彻底停止远端 `orcad` 进程（及 `orca serve --supervise` / systemd 服务单元）；以离线方式完整备份远端状态/数据目录（含 SQLite `-wal`/`-shm`）、部署目录与远端 `~/.gemini`。
    3. **导出远端 Antigravity 会话（若升级后在远端使用过 Antigravity）**：在**该远端主机上**以服务用户身份使用 Node.js 22.13+ LTS 运行全部 7 个导出脚本运行时文件，显式传入该主机实际状态/数据目录作为 `--data-dir`（例如 `--data-dir "$HOME/.orca"` 或对应的每机/自定义路径），先 `--dry-run` 核对远端会话数量、ID 与目标路径，再复用完全相同参数正式导出并确认返回 `0`。
    4. **回退运行时与状态**：
       - **SSH 托管主机**：确认上述离线备份与远端 Antigravity 导出全部完成并核验无误后，再处理该主机上记录 `0.7.0` 活跃版本的部署元数据，并评估是否需要恢复对应 `0.6.0` 状态备份（注意覆盖会丢弃升级后未导出的状态变更），随后使用 `0.6.0` 桌面端重新连接并部署 `0.6.0` 版 `orcad`。
       - **独立 Linux 服务器**：停止服务与 supervisor 后，清理数据根下 `.orca-remote/` 中残留的待激活意图文件，手动替换为 `0.6.0` 对应的 `orca-server-linux-*.tar.gz` 并按需恢复经核验的远端备份后重启服务（注意用升级前备份覆盖会丢失升级后新产生的状态，不构成无损回退）。

---

## 5. 降级后再次升级回 `0.7.0`（升级 → 降级 → 再升级）

如果你按第 4 节安全降级回 `0.6.0` 继续使用了一段时间，后续再次升级回 `0.7.0` 时，系统已内建衔接机制：

1. **Antigravity 会话自动衔接与中断续传**
   - 降级导出脚本（包括 `exported`、`overwritten` 与 `handed-off-identical`）写入的交接清单（`.orca-downgrade-handoffs/<conversationId>.json`）会告诉 `0.7.0` 该会话此前已移交给 `0.6.0` 标准目录。
   - 再次升级回 `0.7.0` 并启动/恢复该会话时，`0.7.0` 会把你在 `0.6.0` 期间继续聊的新进展重新迁回对应 slot，并**先可靠清理已消费的交接清单**，再执行可选的标准目录归档（未可靠消费交接清单前不会移走唯一标准目录副本）。
   - 若再次迁入过程中刚完成新进展的暂存复制就意外退出，重新打开该会话时系统会识别已验证的未提交暂存；只要当前 slot 与标准目录内容等价，就会幂等继续完成迁入，而不会误判为双边分叉。

2. **后台会话双向对账**
   - `0.7.0` 记录了上次同步给 `0.6.0` 时的基线指纹；再次升级回 `0.7.0` 时，会自动比对 `0.6.0` 期间对后台会话的新增与移除改动并完成双向对账，不会退回降级前的旧状态。

3. **双端分叉、缺失或未知状态时的拒绝覆盖与取证保护**
   - 如果交接清单仍然存在，但两侧内容发生分叉（例如降级期间在 `0.6.0` 继续对话的同时，原 `0.7.0` slot 也被其他方式修改，报 `handoff-both-branches-diverged` 或 `handoff-slot-diverged-while-handed-off`），或**标准目录副本缺失**（`handoff-canonical-missing-with-active-slot`）、存在未知半迁移残留（`handoff-staged-unknown`），`0.7.0` **不会盲目覆盖任何一侧**。
   - 程序会尽力（best-effort）将 slot 现场的非破坏性取证副本拷贝到 `<slot目录>/quarantine/<conversationId>-<时间戳>-<短ID>/`（内含 `manifest.json`）并报错中止。
   - **重要边界与处理建议**：
     - `quarantine/` 属于**尽力而为的现场取证拷贝**，**不保证**包含全部子代理 `brain` 目录的完整备份，报错文本也不一定列出所有相关路径。
     - **请保持标准目录与原 slot 两侧原件完整不动，不要盲目删除或随手移走任意一侧！**
     - 先分别对标准目录与原 slot 目录做独立离线备份，再检查 `quarantine/.../manifest.json` 中的 `copied` 字段（核实实际拷贝了哪些文件），并对照 `.orca-retired-handoffs/`、标准目录与原 slot 的数据库修改时间与会话内容，确认无误后再进行人工整合。

---

## 6. 常见问题（FAQ）

### Q1：升级后找不到 `0.6.0` 独立副窗口里未保存的内容，去哪里找？

1. 先检查主窗口对应工作区（或无标题标签栏）中是否已自动打开名称带有 `recovered from ...`（跨宿主/SSH 可能带前缀，如 `(<hostId>, ssh:<targetId>, recovered from ...)`）的恢复标签页。
2. 直接前往当前活动 Profile 的 `profile-state.db` 所在父目录下的 `recovered-auxiliary-drafts/` 查看完整备份（常见路径为 `<Orca 用户数据目录>/profiles/<profileId>/recovered-auxiliary-drafts/`，例如默认本地 Profile 通常在 `profiles/local-default/recovered-auxiliary-drafts/`；不确定时可在 `<Orca 用户数据目录>` 内直接搜索 `profile-state.db` 或 `recovery-status.json`）。
3. 打开 `recovery-status.json` 可查看每份草稿的原文件路径、原工作区与恢复原因，旁边就是对应草稿的完整文本文件。
4. 若因磁盘空间不足或目录只读导致导出失败，配置写入会持续保持冻结以保护旧数据，且此时 **`recovery-status.json` 本身也可能未能写入磁盘**（仅在可写时记录 `status: "failed"`）；请排查磁盘空间、目录权限与主进程日志后重启 Orca。

### Q2：运行 Antigravity 降级导出脚本报错怎么排查？

- **提示找不到 `node:sqlite` 或模块加载错误**：本机 Node.js 版本低于 `22.13`（`22.5–22.12` 默认需 `--experimental-sqlite`）。请升级至 **Node.js 22.13+ LTS** 后重试。
- **提示 `Source slot ... changed during export` 或文件占用（`EBUSY`）**：Orca 或 Antigravity（`agy`）仍在后台写入。请完全退出所有 Orca / `agy` 进程后再运行。
- **提示 `blocked-copy-in-progress`（`.orca-copy-in-progress.json`）**：该 slot 存在未完成的 fork/复制标记，预演与正式执行均会拒绝导出未定型会话。请先彻底退出 Orca，核实该 fork 是否已真正完成，备份并清理中断残留的目标 slot 后再重试。
- **提示 `missing canonical origin metadata (.orca-slot-origin.json)`**：该 slot 缺少来源记录（例如极早期测试版生成）。请先确认该会话原本归属的**真实标准目录**，再按对应 Shell 显式传入 `--allow-missing-origin --canonical-dir`（先加 `--dry-run` 核对，再以相同参数去掉 `--dry-run` 执行）：
  - **Google / 通用账号**（`<用户主目录>/.gemini/antigravity-cli`）：
    - Windows PowerShell：
      ```powershell
      node config/scripts/antigravity/export-antigravity-slots-to-canonical.mjs --allow-missing-origin --canonical-dir "$env:USERPROFILE\.gemini\antigravity-cli" --dry-run
      ```
    - Linux / macOS（POSIX Bash / Zsh）：
      ```bash
      node config/scripts/antigravity/export-antigravity-slots-to-canonical.mjs --allow-missing-origin --canonical-dir "$HOME/.gemini/antigravity-cli" --dry-run
      ```
  - **Orca 托管账号**（`<Orca 状态目录>/antigravity-agy-chat/antigravity-acp`，历史版本可能为 `antigravity-chat/antigravity-acp`；请勿在未指定对应 `--gemini-dir` 时裸用 `--orca-home`）：
    - Windows PowerShell：
      ```powershell
      node config/scripts/antigravity/export-antigravity-slots-to-canonical.mjs --allow-missing-origin --canonical-dir "$env:APPDATA\Orca\antigravity-agy-chat\antigravity-acp" --dry-run
      ```
    - Linux（POSIX Bash / Zsh；macOS 将路径改为 `"$HOME/Library/Application Support/Orca/antigravity-agy-chat/antigravity-acp"`）：
      ```bash
      node config/scripts/antigravity/export-antigravity-slots-to-canonical.mjs --allow-missing-origin --canonical-dir "$HOME/.config/Orca/antigravity-agy-chat/antigravity-acp" --dry-run
      ```
- **提示 `Origin mismatch ... refusing override` 或 `error-already-handed-off-different-target`**：手动传入了 `--canonical-dir` 或 `--orca-home`，与 `.orca-slot-origin.json` 或既有交接清单中记录的原目录不符。**默认只需去掉该参数让脚本自动按 origin 路由即可**；不要批量使用 `--override-origin`（写错账号目录会导致 `0.6.0` 读不到或再升回 `0.7.0` 时交接校验拒绝）。仅在确认需定向迁移**仍有活跃 slot 源**的单条会话时，才配合 `--id <会话ID>` 先做 `--dry-run` 验证；已交接的 `already-handed-off` ID 即使带 `--override-origin` 也会拒绝改投不同 `--canonical-dir`（脚本不会自动搬动可能已被 `0.6.0` 续写的标准目录文件）。
- **提示 `conflict-canonical-exists`（标准目录已有不同副本）**：请先用完全相同的根目录与过滤参数运行 `--force --dry-run`（可先配合 `--id <会话ID>` 单条验证），确认所有 `would-overwrite` 条目与目标路径无误后，再以相同参数去掉 `--dry-run` 执行。
- **提示 `conflict-multiple-slots`（同一会话在多个 slot 中内容不一致）**：根据报错列出的路径核对后，对于指向同一标准目录的重复 slot 可使用 `--prefer-slot "<要保留的 slot 路径>"` 显式指定胜出副本（跨不同标准目录的冲突仍会拒绝）。
- **提示 `error-unfinished-journal` / `blocked-out-of-scope-journal` / `error-recovery-source-changed`**：
  - `error-unfinished-journal`：无需手动删除 `.orca-export-journals/`，请用完全相同的 `--data-dir` / `--slots-dir` 与 `--id` 参数**不带 `--dry-run`** 重新运行导出脚本，自动回滚 `committing` 阶段或向前完成 `canonical-published-retiring` 阶段。
  - `blocked-out-of-scope-journal`：目标标准目录中的未完成日志属于其他数据根或未选中的 `--id`，脚本不会越权恢复；请先按报错提示的原 `--data-dir` / `--slots-dir` 与 `--id` 范围执行恢复，再继续本次导出。
  - `error-recovery-source-changed`：上次导出中断后，源 slot 已被继续修改或新增文件（例如暂缓降级后继续使用 `0.7.0`），脚本已拒绝静默退役并保留两端；请核对活动 slot 与标准库哪一份更新，若确认应以活动 slot 覆盖标准库且旧日志尚未移走任何归档文件，再先用 `--force --dry-run` 核对并以相同参数带 `--force` 执行。
- **权限错误（`EACCES` / `EPERM`）**：确保以当前普通用户运行脚本，且对 Orca 用户数据目录与 `~/.gemini` 拥有读写权限（Linux/macOS 请勿混用 `sudo`，Windows 请勿混用管理员与普通用户权限）。

### Q3：Windows 免安装版（Portable ZIP）和正式安装版的数据目录有什么区别？

- **默认共用同一数据目录**：Windows 正式安装版（`orca-windows-setup.exe`）与免安装版（`orca-windows-x64-portable.zip`）使用同一应用身份，默认都使用 `%APPDATA%\Orca`，**不会**自动把数据存放在解压目录内。
- 请勿在共用同一数据目录的情况下同时运行 `0.6.0` 和 `0.7.0`，也不要未备份就直接用 `0.7.0` 免安装版打开 `0.6.0` 默认目录。
- 如果你想用 `0.7.0` 免安装版做独立环境试用，请通过 `--user-data-dir` 显式隔离用户数据目录（PowerShell 示例）：

  ```powershell
  .\Orca.exe --user-data-dir="D:\orca-0.7-test-data"
  ```

  > 注意：`--user-data-dir` 会隔离 Orca 自身的配置、工作区、数据库以及 Orca 托管账号目录（位于 `D:\orca-0.7-test-data\antigravity-agy-chat\`），但**不会隔离**同一系统用户下的 `%USERPROFILE%\.gemini`。如需试用 Antigravity，请提前备份 `%USERPROFILE%\.gemini`；后续若需从该独立目录导出 Antigravity 会话，请务必在 `--dry-run` 与正式执行中**同时传入** `--data-dir "D:\orca-0.7-test-data"`。
