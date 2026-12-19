# 本机 DSH 接入、会话迁移与整合包

本文说明 PHL 在 **本机发现与接入 → 会话迁移 → `.phlpack` 导出/安装 → Pack Core / CLI 与导出 Skill → 备份范围矩阵** 五个模块的设计边界与行为约定。

## 1. 本机 DSH 发现与接入

### 1.1 发现（Discovery）

| 能力 | 实现 |
|---|---|
| 候选结构 | `src-tauri/src/discovery/candidate.rs`（`DshCandidate`，含预览体积 `size_bytes`） |
| 默认路径扫描 | `inspect::default_homes()`：`$DSH_HOME`、`~/.dsh` |
| 可执行文件扫描 | `inspect::find_dsh_executable()`（PATH 与平台常见安装目录） |
| 手动选择 | `inspect_dsh_home`（选目录）、`inspect_dsh_executable`（选可执行文件并推断 home） |
| 去重与已管理识别 | `candidate::home_key` 规范化路径去重（手动优先）；`managed_homes()` 标记已由 PHL 管理的目录 |

**多平台发现**：`discovery/{windows,macos,linux}.rs` 各自承载平台命令根。macOS/Linux 在桌面启动时不继承 shell PATH，因此显式探测 `/usr/local/bin`、`/opt/homebrew/bin`（macOS）、`/usr/bin`（Linux）、`~/.npm-global/bin`、`~/.volta/bin`、`~/.bun/bin`、`~/.local/bin` 以及 fnm/nvm 路径；Linux 的 flatpak/snap home 不做猜测，交由手动选择。

### 1.2 接入（Adoption）

实现位于 `src-tauri/src/instances/adoption.rs`。接入前先调用 `preview_adoption` 预览版本、插件、对话数、预计复制量、符号链接数与警告；接入过程写入 `.phl-adopt-<id>` 暂存目录，全部完成后再原子 `rename`，失败时自动清理。

- **托管复制（`ManagedCopy`）**：整树复制 `DSH_HOME` 到实例目录，源目录只读不动。复制保持本地环境完整（含配置与附件，不剥离 API Key）；符号链接插件跳过并在预览中提示接入后按需重装。
- **外部登记（`External`）**：仅登记 `externalHome`，不复制目录。所有会修改实例 home 的命令（插件安装/卸载/启停、快照还原、克隆、API 同步）由 `instances::reject_external_write` 统一拒绝；只读快照创建放行，删除外部实例不影响源目录。
- **原生 Bundle 识别**：实例页从 profile 扫描 PHL 安装记录、Cordis patch 直挂插件以及 `dsh.profile.bundles` 中声明了 `dsh.bundle.patch` 的 DSH 原生 bundle；原生 bundle 标为只读外部管理项，不经 PHL 单插件卸载或 patch 流程修改。
- **按对话选择迁移（`SessionStrategy::Selected`）**：复制阶段排除顶层 `sessions` 与派生缓存，随后将选定会话目录以原 ID 和原字节布局迁入新 home；任一选定目录缺失则整单失败。

### 1.3 Manifest schema v2

`instance.json` 支持 `managementMode`（`managed-copy` | `external` | `pack-installed`）、`source`（`created` | `adopted` | `phlpack`）、`externalHome` 与 `adoptedFrom` 字段，并带兼容默认值以无损读取 v1 文件；高于当前版本的 schema 直接拒绝。

## 2. 会话迁移引擎

实现位于 `src-tauri/src/sessions/`（`codec.rs`、`copy.rs`、`mod.rs`）。详细格式调研见 [docs/research/dsh-session-integration.md](./research/dsh-session-integration.md)。

- **物理布局与编码**：`<DSH_HOME>/sessions/<projectKey(cwd)>/session-<id>/session.jsonl[.zstd]`。压缩格式为拼接的独立 Zstandard 校验帧（frame 0 为 header），`SESSION_FORMAT_VERSION = 0`，非 0 版本直接拒绝；撕裂尾行按 committed-prefix 丢弃。
- **编解码**：解码使用纯 Rust `ruzstd`，编码使用静态链接 `zstd`；`rewrite_header_line` 仅重铸 `id`、`parentSession`、`seedLength`，保留 `cwd`、`agentPreset` 等其余字段与键序。
- **复制事务**：双端须停止运行且目标不可为外部实例；先写入 `.part` 暂存并重解码校验，校验通过后原子落位，失败删除临时目录。提供 `list_sessions`、`inspect_session`、`copy_session` 与 `copy_sessions`。

## 3. `.phlpack` 整合包

### 3.1 格式与校验

ZIP 容器，包含 `phlpack.json`（`formatVersion = 1`）、`embedded/plugins/`、`overrides/`、`sessions/`、`assets/`，支持携带可选 `environment`（Bundle 兼容段 `phl_bundle:2`）与逐文件 SHA-256 `integrity` 清单。

`read_pack` 在不解包的前提下校验中央目录与 manifest，拒绝缺失 manifest、非法 UTF-8/JSON、不支持的 `formatVersion`、路径穿越/绝对路径/盘符路径、符号链接条目、重复条目、超限与哈希不符。

### 3.2 导出

- `preview_instance_pack_export` 按插件给出 registry / embedded 分类、许可信息、待扣留的密钥文件清单以及剥离后的 `credential_names`（仅变量名，不导出值）。
- `export_instance_pack` 写入嵌入插件与可选会话（携带会话须显式 `sessions_privacy_ack`），剥离实例 env 凭据并过滤密钥文件；写盘后立即调用 `read_pack` 自校验，失败删除半成品。

### 3.3 安装

- `preview_pack` 将依赖标记为 `installed | downloadable | embedded | missing`，必需依赖缺失时阻断；DSH/Runtime 未安装时标记为 `downloadable`。
- `install_pack` 持有实例锁，提交前重新打开并重验压缩包（防 TOCTOU），在 staging 目录解包并逐文件限制在目标根内，再次剥离凭据后原子落位；远程插件返回 `deferredPlugins`，交由既有插件安装管线独立执行。

## 4. Pack Core、CLI 与导出 Skill

### 4.1 `phl-pack-core` 与 `phl-pack` CLI

`src-tauri/Cargo.toml` 组织了主应用、`crates/phl-pack-core` 与 `crates/phl-pack-cli` 三个 workspace 成员：

- `phl-pack-core` 宿主无关，负责格式校验（`format.rs`）、读取与完整性校验（`lib.rs`）、流式打包（`write.rs`）与受限解包（`unpack.rs`）；产品侧的实例扫描、凭据名单与事务回滚留在主应用 `pack/` 模块。
- `phl-pack` CLI 提供 `inspect [--json]`、`validate`、`unpack`、`build`，全部复用 `phl-pack-core`，保证 GUI 与命令行格式完全一致。`build` 拒绝覆盖已存在输出，`unpack` 先完整校验再写盘。

### 4.2 密钥文件过滤

`PackBuilder::add_tree` 自动跳过命中 `is_secret_entry_name` 的常见密钥文件并在预览与导出报告中逐项列出：

- 命中规则为精确文件名白名单族：`.env`（排除 `.example` / `.sample` / `.template` / `.dist`）、SSH 私钥 `id_*`、`credentials.json`、`token.json`、`.npmrc` / `.netrc` / `.pypirc`。
- 不做模糊子串匹配（避免误伤 `tokenizer.js`），也不扫描任意源码正文。

### 4.3 `phl-export` DSH Skill

[docs/skills/phl-export/SKILL.md](./skills/phl-export/SKILL.md) 供未安装 PHL 的 DSH 用户使用：按相同规则侦察 `DSH_HOME`、分类插件、逐项确认敏感数据边界、组装目录后调用 `phl-pack build` 与 `validate`。

## 5. 备份范围矩阵

快照、Bundle 与 `.phlpack` 面向不同用途，**均不包含完整备份**——`workspace`、启动日志与系统凭据库中的凭据值永远不会写入任何导出物。

| 数据 | 快照（环境恢复） | Bundle（配置迁移） | `.phlpack`（实例迁移） |
| --- | --- | --- | --- |
| profile 配置 / Cordis 登记 | ✅（随 `dsh-home` 整体） | ✅（manifest） | ✅ |
| 环境变量值 | ✅（快照时点） | ⚠️ 仅变量名（凭据与本机值剥离） | ⚠️ 仅变量名 |
| 插件文件 | ✅（快照时点） | ❌ 仅记录，导入后重装 | ✅ 可嵌入 |
| sessions / attachments | ✅ 时点副本（还原保留现网） | ❌ | 可选（须显式隐私确认） |
| workspace | ❌ | ❌ | ❌ |
| 启动日志 | ❌ | ❌ | ❌ |
| 凭据值（系统凭据库 / API Key） | ❌ | ❌ | ❌ |
| DSH 版本绑定 | ✅（可随「回滚版本与环境」恢复） | ✅ `versionId` | ✅ `dsh.version` |
| Node Runtime | ✅（仅记录绑定，文件独立存放） | ⚠️ `runtime_id` | ⚠️ `nodeVersion` |
| 系统级 Node | ❌ | ❌ | ❌ |

- **环境恢复（快照）**：恢复 `dsh-home` 的配置与插件并保留当前会话与附件；变更版本、运行时或更新插件前会自动创建恢复快照。启动失败时可通过「回滚版本与环境」一并恢复版本/运行时绑定。
- **配置迁移（Bundle）**：导入即建新实例，写盘后立即回读校验；插件需重新安装，凭据按名称重配。
- **实例迁移（`.phlpack`）**：可携带插件文件与会话，写盘后自校验；被拒绝的导入不修改现有实例、不留 staging 残留。

### 跨实例更新插件与回退

在「插件库」打开插件详情，展开「跨实例安装情况」，勾选已停止的受管实例后点击「批量更新到」。批量更新仅针对已安装该插件且存在更高稳定版的实例：

- 确认框列出各实例当前版本、目标版本兼容性及暂缓原因；已知不兼容的实例跳过，替换前会核对实际下载包的 DSH 版本声明。
- 每个实例更新前自动创建快照并保留原启停状态；单个实例下载失败或校验拒绝时保留旧版本，不影响其他实例。
- 如需回退，先停止实例，再到实例详情「快照」中还原更新前创建的快照（保留当前会话与附件）。

## 6. 已知边界

1. 若用户通过自定义 patch 更改了 DSH 的持久化根目录，发现与会话计数仅查 `<home>/sessions`，检测不到时报 0 并提示警告，不做全盘搜索。
2. 复制模式接入前不做磁盘剩余空间预检，磁盘空间不足时在复制中失败并回滚。
3. 按对话选择迁移不补全「仅选中子代理会话而未选父会话」的父引用链。
4. 非典型文件名的硬编码密钥（如源码内写死 token）不在自动过滤范围内，依赖导出前的隐私确认兜底。
5. `phl-pack` CLI 目前不随桌面安装包分发，使用导出 Skill 前需从源码构建。
6. Pack 流式 I/O 基准见 [PERF_BASELINE.md](../PERF_BASELINE.md)。
