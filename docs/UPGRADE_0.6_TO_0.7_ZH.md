# Orca `v1.4.214-custom.0.6.0` → `v1.4.314-custom.0.7.0` 升级与降级指南

本指南面向桌面端（Windows / Linux / macOS）及远程服务器（SSH 托管 / 独立 Linux 服务器）用户，说明从 `0.6.0` 升级到 `0.7.0` 的主要变化、升级前准备、安全降级回 `0.6.0` 的完整步骤，以及降级后再次升级回 `0.7.0` 时的衔接方式。

---

## 1. 版本变化速览（`0.6.0` → `0.7.0`）

1. **多窗口架构切换为上游原生多窗口**
   - `0.6.0` 中的定制独立副窗口（分离式右侧边栏）已替换为上游 Orca 原生多窗口架构，多窗口下的编辑器、LSP 能力与快捷聊天均完整支持。
   - 升级首次启动时，`0.6.0` 独立副窗口中尚未保存的草稿会自动导入，并同步在磁盘上保留恢复副本（兜底导出），不会静默丢失。

2. **Antigravity 会话改为按会话隔离的独立目录（slot）**
   - `0.7.0` 不再让所有 Antigravity 会话共用同一个目录，而是为每条会话分配独立 slot 目录，避免并发对话互相干扰。
   - 升级后**不会**一次性改写全部历史会话，而是在你首次打开某条旧会话时自动迁入独立 slot；迁移完成后，未变更的原件会被归档到原标准目录下的 `pre-slot-migration-backup/` 中保留。

3. **远程 SSH 与独立 Linux 服务器 `orcad` 从协议 v68 升级到 v75**
   - 新版 `orcad` 采用 v75 协议与分离式终端托管进程（`pty-host` v2），同时向下兼容仍在运行中的旧版 v68 在线终端。
   - `0.7.0` 桌面端可以直接连接尚未升级的 `0.6.0` 远端服务器；升级远端时新增了更严格的活跃终端与活跃原生对话保护，并内置反降级保护（详见第 3、4 节）。

4. **原有定制功能全部保留，Python 高亮切换至新引擎**
   - 快捷聊天（Quick Chat）、编辑器与 Diff 的 LSP 语义高亮与跨文件跳转、普通代码编辑器行内评论、终端 VT200 8-bit 鼠标协议（如 `htop` 鼠标操作）、右键「添加到当前聊天」以及设置页远端批量升级均完整保留。
   - Python 语法高亮改为上游 `@pierre/highlights` + LSP 语义高亮组合。

---

## 2. 升级前建议准备

在安装并首次启动 `0.7.0` 之前，建议按以下顺序完成准备：

1. **先保存所有未保存文件**
   - 重点保存 `0.6.0` 独立副窗口（分离侧边栏）以及主窗口中所有尚未保存的文件。虽然 `0.7.0` 具备自动导入与磁盘兜底恢复机制，提前手动保存仍然最稳妥。

2. **等待正在执行的对话完成并彻底退出 Orca**
   - 等待所有运行中的原生 Chat（含 Antigravity 等）完成当前回合。
   - 完整退出 Orca 客户端，确认任务管理器 / 系统托盘 / `ps` 中已无残留的 Orca 主进程。

3. **离线完整备份数据目录（含 SQLite `-wal` / `-shm` 文件）**
   - **务必在 Orca 完全退出后再备份**，不要在程序运行时拷贝数据库文件。
   - **一定要整目录复制，连同 SQLite 数据库旁的 `-wal`、`-shm`（以及可能存在的 `-journal`）文件一起备份**；仅单独复制 `.db` 文件可能导致最近写入的数据缺失或恢复后数据库损坏。

   常见默认目录位置如下：

   | 操作系统    | Orca 用户数据目录（默认）                                                                                               | Antigravity 数据目录（默认） |
   | ----------- | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
   | **Windows** | `%APPDATA%\Orca`（通常为 `C:\Users\<用户名>\AppData\Roaming\Orca`）                                                     | `%USERPROFILE%\.gemini`      |
   | **Linux**   | `~/.config/Orca`（若设置了 `XDG_CONFIG_HOME` 则为 `$XDG_CONFIG_HOME/Orca`；部分环境/无头服务可能位于 `~/.config/orca`） | `~/.gemini`                  |
   | **macOS**   | `~/Library/Application Support/Orca`                                                                                    | `~/.gemini`                  |

   > 提示：若启动时通过 `--user-data-dir` 或 `ORCA_USER_DATA_PATH` 指定了自定义目录，请备份对应自定义目录。

4. **有远程服务器时，建议先只升级桌面端**
   - 先升级本地 `0.7.0` 桌面端并验证工作区正常，再按需升级远程 SSH 或独立 Linux 服务器。

---

## 3. 从 `0.6.0` 升级到 `0.7.0` 的具体注意事项

### 3.1 桌面端首次启动会发生什么

1. **旧副窗口标签与未保存草稿自动迁移 + 磁盘兜底**
   - 首次启动 `0.7.0` 时，程序会自动导入 `0.6.0` 独立副窗口中的打开文件与未保存草稿。
   - 若某份未保存草稿与主窗口中的同文件存在内容冲突、对应工作区已失效/被清理或原路径缺失，程序会将其转换为带来源标识的无标题恢复标签页。
   - **强校验兜底**：所有迁移或待清理工作区中的未保存草稿，都会先原子写入磁盘并校验 SHA-256 哈希，确认安全落盘后才允许写入新配置；如果磁盘导出失败，程序会自动冻结配置写入，防止旧草稿被覆盖。
   - **磁盘恢复目录位置**：
     - 多配置文件（Profile）模式：`<Orca 用户数据目录>/profiles/<profileId>/recovered-auxiliary-drafts/`
     - 单配置文件模式：`<Orca 用户数据目录>/recovered-auxiliary-drafts/`
     - 目录内包含每份草稿的纯文本文件、同名 `.meta.json` 来源信息，以及总清单 `recovery-status.json`。

2. **Antigravity 旧会话按需迁入独立 slot**
   - 升级后，当你首次在 `0.7.0` 中打开某条旧 Antigravity 会话时，系统会将该会话（数据库、WAL/SHM 附属文件、`annotations` 与 `brain`/子代理目录）迁入独立 slot 目录：
     - 默认路径：`<Orca 用户数据目录>/agy-sessions/<slot>/`
     - Windows 跨盘符兜底路径（当 Orca 用户数据目录与 `%USERPROFILE%\.gemini` 不在同一盘符时）：`%USERPROFILE%\.gemini\sessions\<slot>\`
   - 每个 slot 目录内都会写入 `.orca-slot-origin.json`，记录该会话原本归属的标准目录（Google / 通用账号为 `~/.gemini/antigravity-cli`，Orca 托管账号为 `~/.gemini/antigravity-acp`）。
   - 迁移提交成功后，原标准目录中未发生改动的原件会自动归档至：
     - `<原标准目录>/pre-slot-migration-backup/<conversationId>/`（例如 `~/.gemini/antigravity-cli/pre-slot-migration-backup/<conversationId>/`）
     - 内含 `conversations/`、`annotations/`、`brain/` 以及记录归档时间与来源的 `manifest.json`（Linux/macOS 下归档文件设为只读防止误改）。

### 3.2 远程 SSH 与独立 Linux 服务器的升级策略

- **兼容关系**：`0.7.0` 桌面端连接未升级的 `0.6.0`（v68）远端可正常工作，不必强求第一时间同步升级所有远端。
- **不同运行状态下的保护与确认边界**：
  1. **普通在线终端（后台 daemon 托管）**：
     - 在 **设置 → 远程 Orca 服务器** 的批量升级对话框中，若选中主机存在活跃终端，顶部会显示运行中的主机数与终端数，按钮变为 **「仍然更新（N）」**。
     - 确认后重启 `orcad` **不会杀死**这些终端：它们会继续运行在原有后台 daemon 中，待新版 `orcad` 启动后窗格自动重连。
  2. **进程内终端（in-process terminals）**：
     - 若远端终端 daemon 降级或未启动，终端直接运行在 `orcad` 进程内，重启必然中断这些终端。
     - 此时系统会强制阻止升级（不可勾选，强制选项也无法绕过），必须先关闭这些终端后再升级。
  3. **未计数终端（无法获取终端数量）**：
     - 批量升级不会自动勾选此类主机，也不会在批量升级时隐式强制跳过，需单独排查或单机明确确认；且即使单机确认，系统仍只会在证明无存活 daemon 且无活跃原生对话时放行，绝不会绕过原生对话保护。
  4. **原生 Chat 活跃（或无法确认对话状态）**：
     - 重启远端 `orcad` 会中止正在执行中的原生 Chat 当前回合，因此**默认禁止通过终端确认绕过**：
       - **SSH 托管服务器**：批量升级不会自动勾选有活跃对话的主机，确认「有活跃终端仍然更新」也不会中断活跃原生对话；请等待回合结束后再升级（仅命令行显式使用 `--force --yes` 时才会接受中断）。
       - **独立部署的 Linux 服务器（「更新远程 Orca 服务器」对话框）**：检测到活跃原生 Chat 时顶部会给出警告，**「全部更新」会自动跳过该服务器**；需等待对话结束，或在对应服务器行单独点击 **「仍然更新」** 明确确认当前活跃对话后才会重启安装。
- **多代在线 daemon 保留**：
  - 从 `0.6.0`（v68）升级到 `0.7.0`（v75）后，若仍有旧终端在线，新版 `orcad` 会保留旧代际 daemon 及其版本目录并锁定防垃圾回收，直到该代际终端全部退出后才自动清理；之后新打开的终端会自动使用新版 v75 daemon。

---

## 4. 如何从 `0.7.0` 安全降级回 `0.6.0`

### 重要前提

在执行任何降级操作前，请务必确认：

1. **完全退出 `0.7.0` 客户端**，并确认后台没有正在运行的原生 Chat、Antigravity（`agy`）或 Orca 进程。
2. 本机已安装 **Node.js 22.5 及以上版本**（降级导出脚本使用 Node 内置 `node:sqlite` 做完整性校验，无需安装第三方依赖）。
3. 建议先备份当前的 `0.7.0` 用户数据目录与 `~/.gemini` 目录。

### 步骤 1：将 `0.7.0` 的 Antigravity 会话导出回 `0.6.0` 标准目录

`0.6.0` 只识别标准目录（`~/.gemini/antigravity-cli` 与 `~/.gemini/antigravity-acp`），不会读取 `0.7.0` 的独立 slot 目录。如果你在 `0.7.0` 期间使用过 Antigravity（新建或继续过旧对话），请先运行导出脚本将 slot 中的会话安全写回标准目录。

> 脚本位于仓库 `config/scripts/antigravity/` 下（若未克隆源码，只需下载同目录的三个文件：`export-antigravity-slots-to-canonical.mjs`、`export-antigravity-slots-fingerprint.mjs`、`export-antigravity-slots-tx.mjs` 放在同一文件夹即可运行）。

1. **先执行 `--dry-run` 预演检查（不会修改任何文件）**

   ```bash
   node config/scripts/antigravity/export-antigravity-slots-to-canonical.mjs --dry-run
   ```

   - 若使用了自定义 Orca 数据目录（例如免安装版通过 `--user-data-dir` 指定的目录），请附加 `--data-dir`：

   ```bash
   node config/scripts/antigravity/export-antigravity-slots-to-canonical.mjs --data-dir "<你的 Orca 数据目录>" --dry-run
   ```

   - 检查输出中的每条会话状态（`would-export` 表示新导出，`would-overwrite` 表示将覆盖已有副本，`skipped-identical` 表示内容已一致可跳过）以及确认 `errors=0`。

2. **确认预演无误后，执行正式导出**

   ```bash
   node config/scripts/antigravity/export-antigravity-slots-to-canonical.mjs
   ```

   - 如果标准目录中已存在同 ID 但内容不同的旧副本，脚本默认会报 `conflict-canonical-exists` 并拒绝覆盖；确认要以 `0.7.0` 的最新进度覆盖时，可加上 `--force`（也可先用 `--id <会话ID>` 单独测试某条会话）：

   ```bash
   node config/scripts/antigravity/export-antigravity-slots-to-canonical.mjs --force
   ```

3. **常用命令行参数说明**（运行 `--help` 可查看全部选项）

   | 参数                                           | 说明                                                                                 |
   | ---------------------------------------------- | ------------------------------------------------------------------------------------ |
   | `--dry-run`                                    | 只预演并打印计划操作，不写入或移动任何文件                                           |
   | `--force`                                      | 当标准目录已存在内容不同的旧副本时，启用事务安全覆盖                                 |
   | `--id <会话ID>` / `--conversation-id <会话ID>` | 仅导出指定会话 ID（可重复指定多个；若找不到指定 ID 会报错退出）                      |
   | `--data-dir <路径>`                            | 指定自定义 Orca 用户数据目录（用于推导默认 `agy-sessions` 路径）                     |
   | `--slots-dir <路径>`                           | 手动指定 slot 根目录（可重复指定）                                                   |
   | `--gemini-dir <路径>`                          | 指定自定义 `.gemini` 目录（默认 `~/.gemini`）                                        |
   | `--canonical-dir <路径>`                       | 显式指定导出的目标标准目录（需配合 `--allow-missing-origin` 或 `--override-origin`） |
   | `--orca-home`                                  | `--canonical-dir <gemini-dir>/antigravity-acp` 的快捷写法（Orca 托管账号目录）       |
   | `--allow-missing-origin`                       | 允许导出缺少 `.orca-slot-origin.json` 的早期测试版 slot 到 `--canonical-dir`         |
   | `--override-origin`                            | 强制覆盖 slot 内记录的原目录，导出到 `--canonical-dir`                               |
   | `--prefer-slot <路径>`                         | 当同一会话在多个 slot 中出现内容冲突时，显式指定以哪个 slot 为准                     |
   | `--json`                                       | 输出 JSON 格式结果，便于排查或脚本化处理                                             |
   | `-h`, `--help`                                 | 查看完整帮助信息                                                                     |

4. **多账号自动路由、事务保护与退出码说明**
   - **多账号自动路由**：脚本会严格读取每个 slot 内的 `.orca-slot-origin.json`，自动将 Google / 通用账号会话导回 `~/.gemini/antigravity-cli`，将 Orca 托管会话导回 `~/.gemini/antigravity-acp`，绝不会把不同来源的会话混写到同一目录。
   - **事务回滚与 SQLite 完整性校验**：导出过程先在目标目录的 `.orca-export-journals/` 中暂存并完整备份原文件，复核源 slot 在导出期间未被其他进程修改，并对导出前后的 SQLite 数据库执行 `PRAGMA quick_check` 与内容指纹校验；若中途发生任何错误或断电，会自动逐字节回滚到原状，下次重跑脚本也会先自动恢复未完成的事务日志。
   - **导出后退役归档与交接清单**：每条会话校验通过后，脚本会在原 slot 内写入交接清单 `.orca-downgrade-handoffs/<conversationId>.json`，并把原 slot 中的活跃文件**非破坏性地移入** `.orca-retired-handoffs/<conversationId>-<时间戳>-<短ID>/` 归档，方便日后核查或再次升级回 `0.7.0`。
   - **退出码**：
     - `0`：全部成功（无错误，可安全继续下一步）。
     - `1`：发生参数错误、冲突、校验失败、文件被占用或权限问题（请根据错误输出排查并重新运行，直到返回 `0`）。

### 步骤 2：后台会话与配置文件说明

- `0.7.0` 在更新后台会话（无对应打开标签页的会话）时，会同步维护兼容 `0.6.0` 的元数据投影。
- 正常退出 `0.7.0` 后切回 `0.6.0`，后台会话列表与主配置文件可直接兼容读取，**无需手动编辑或回滚 SQLite 数据库**。

### 步骤 3：安装或切回 `0.6.0` 桌面端

- **Windows 安装版**：先卸载 `0.7.0`（保留用户数据，不要手动删除 `%APPDATA%\Orca`），再运行 `0.6.0` 的 `orca-windows-setup.exe`。
- **Windows 免安装版**：直接启动 `0.6.0` 的 `orca-windows-x64-portable.zip` 解压目录中的 `Orca.exe`。
- **Linux**：直接切换回 `0.6.0` 的 `orca-linux.AppImage`。
- 启动后确认工作区、快捷聊天、后台会话及导出的 Antigravity 会话均正常显示。

### 关于远程 `orcad` 服务器的降级说明

- **如果远端尚未升级（仍为 `0.6.0`）**：切回 `0.6.0` 桌面端后直接连接即可。
- **如果远端 `orcad` 已经升级到 `0.7.0`**：
  - `orcad` 内置了**反降级保护**：当远端记录的活跃版本高于当前客户端版本时，`0.6.0` 桌面端**无法直接接管或自动降级**已升级的 `0.7.0` 远端服务器，以避免旧版本客户端破坏新版本已经迁移过的远端状态。
  - 处理方式：
    1. **推荐**：继续使用 `0.7.0` 桌面端连接已升级的远端服务器。
    2. **确需回退远端到 `0.6.0`**：请先结束该远端主机上的所有终端与对话，手动停止远端 `orcad` 进程及服务：
       - **SSH 托管主机**：停止远端 `orcad` 后，备份并清理远端用户目录下的 `~/.orca-remote`（以及需要回退的远端状态目录），再使用 `0.6.0` 桌面端重新连接并部署 `0.6.0` 版 `orcad`。
       - **独立 Linux 服务器**：停止服务进程后，手动替换回 `0.6.0` 对应的 `orca-server-linux-*.tar.gz` 并恢复升级前的远端数据备份。

---

## 5. 降级后再次升级回 `0.7.0`（升级 → 降级 → 再升级）

如果你按第 4 节安全降级回 `0.6.0` 继续使用了一段时间，后续再次升级回 `0.7.0` 时，系统已内建平滑衔接机制：

1. **Antigravity 会话自动衔接**
   - 降级导出脚本写入的交接清单（`.orca-downgrade-handoffs/<conversationId>.json`）会告诉 `0.7.0` 该会话此前已移交给 `0.6.0` 标准目录。
   - 再次升级回 `0.7.0` 并打开该会话时，`0.7.0` 会自动把你在 `0.6.0` 期间继续聊的新进展重新迁回对应 slot，并自动清理已消费的交接清单。

2. **后台会话双向对账**
   - `0.7.0` 记录了上次同步给 `0.6.0` 时的基线指纹；再次升级回 `0.7.0` 时，会自动比对 `0.6.0` 期间对后台会话的新增与移除改动并完成双向对账，不会退回降级前的旧状态。

3. **双端同时修改产生分叉时的隔离保护**
   - 如果你在降级期间除了在 `0.6.0` 中继续对话外，还通过其他方式修改了原 `0.7.0` slot 目录里的同一条会话（或存在未知的半迁移残留），导致两侧内容发生分叉，`0.7.0` **不会盲目覆盖任何一侧**。
   - 程序会将 slot 现场非破坏性地复制备份到 `<slot目录>/quarantine/<conversationId>-<时间戳>-<短ID>/`（内含说明原因的 `manifest.json`），并报错提示人工检查。
   - **处理建议**：不要直接删除目录；先根据报错路径查看标准目录、`quarantine/` 以及 `.orca-retired-handoffs/` 中的文件时间与内容，确认要保留哪一份后，先做好额外备份，再移走不需要的一侧后重新打开会话。

---

## 6. 常见问题（FAQ）

### Q1：升级后找不到 `0.6.0` 独立副窗口里未保存的内容，去哪里找？

1. 先检查主窗口对应工作区（或无标题标签栏）中是否已自动打开名称带有 `(recovered from ...)` 的恢复标签页。
2. 直接前往磁盘上的恢复目录查看完整备份：
   - 多 Profile 模式：`<Orca 用户数据目录>/profiles/<profileId>/recovered-auxiliary-drafts/`
   - 单 Profile 模式：`<Orca 用户数据目录>/recovered-auxiliary-drafts/`
3. 打开目录中的 `recovery-status.json` 可以查看每份草稿的原文件路径、原工作区与恢复原因，旁边就是对应草稿的完整文本文件。若 `recovery-status.json` 显示 `status: "failed"`，通常是磁盘空间不足或目录无写入权限，处理后重启 Orca 即可。

### Q2：运行 Antigravity 降级导出脚本报错怎么排查？

- **提示找不到 `node:sqlite` 或模块错误**：本机 Node.js 版本低于 `22.5`。请升级至 Node.js 22.5+（推荐 Node 22 LTS）后重试。
- **提示 `Source slot ... changed during export` 或文件占用（`EBUSY`）**：Orca 或 Antigravity（`agy`）仍在后台写入。请完全退出所有 Orca / `agy` 进程后再运行。
- **提示 `missing canonical origin metadata (.orca-slot-origin.json)`**：该 slot 缺少来源记录（例如极早期测试版生成）。请确认该会话原本属于哪个目录，然后显式指定：
  - Google / 通用目录：`--allow-missing-origin --canonical-dir "~/.gemini/antigravity-cli"`（Windows 请写完整路径，如 `"%USERPROFILE%\.gemini\antigravity-cli"`）
  - Orca 托管目录：`--allow-missing-origin --orca-home`
- **提示 `Origin mismatch ... refusing override`**：手动传入了 `--canonical-dir` 或 `--orca-home`，与 `.orca-slot-origin.json` 中记录的原目录不符。通常只需去掉该参数让脚本自动路由即可；确需跨目录写入时再附加 `--override-origin`。
- **提示 `conflict-canonical-exists`（标准目录已有不同副本）**：确认要以 `0.7.0` 的会话覆盖标准目录旧副本时，加上 `--force`（可先配合 `--id <会话ID>` 单条验证）。
- **提示 `conflict-multiple-slots`（同一会话在多个 slot 中内容不一致）**：根据报错列出的路径核对后，使用 `--prefer-slot "<要保留的 slot 路径>"` 显式指定胜出副本。
- **权限错误（`EACCES` / `EPERM`）**：确保以当前普通用户运行脚本，且对 Orca 用户数据目录与 `~/.gemini` 拥有读写权限（Linux/macOS 请勿混用 `sudo`，Windows 请勿混用管理员与普通用户权限）。
- **上次导出中途意外中断/断电**：无需手动删除 `.orca-export-journals/`，直接再次运行导出脚本即可自动回滚未完成事务并继续。

### Q3：Windows 免安装版（Portable ZIP）和正式安装版的数据目录有什么区别？

- **默认共用同一数据目录**：Windows 正式安装版（`orca-windows-setup.exe`）与免安装版（`orca-windows-x64-portable.zip`）默认都使用 `%APPDATA%\Orca`，**不会**自动把数据存放在解压目录内。
- 请勿在共用同一数据目录的情况下同时运行 `0.6.0` 和 `0.7.0`，也不要未备份就直接用 `0.7.0` 免安装版打开 `0.6.0` 默认目录。
- 如果你想用 `0.7.0` 免安装版做独立环境试用，请通过参数显式隔离用户数据目录：

  ```powershell
  .\Orca.exe --user-data-dir="D:\orca-0.7-test-data"
  ```

  > 注意：`--user-data-dir` 会隔离 Orca 自身的配置、工作区与数据库，但同一系统用户下的 `%USERPROFILE%\.gemini` 默认仍共享；如需试用 Antigravity，建议提前备份 `%USERPROFILE%\.gemini`，且后续若需从该独立目录导出 Antigravity 会话，请向导出脚本传入 `--data-dir "D:\orca-0.7-test-data"`。
