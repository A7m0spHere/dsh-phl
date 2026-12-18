<p align="center">
  <img src="./assets/readme/hero.png" width="100%" alt="PHL — DeepSeek Harness 实例与运行时管理器。一个桌面，各自的 DSH 环境：日常使用、插件测试、版本尝鲜。">
</p>

<p align="center">
  <a href="https://github.com/A7m0spHere/dsh-phl/releases"><img src="https://img.shields.io/github/v/release/A7m0spHere/dsh-phl?include_prereleases&sort=semver&label=release" alt="最新版本（预览版）"></a>
  <a href="https://github.com/A7m0spHere/dsh-phl/actions/workflows/ci.yml"><img src="https://github.com/A7m0spHere/dsh-phl/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <img src="https://img.shields.io/badge/platform-Windows%2010%2F11%20x64%20%7C%20macOS%20Apple%20Silicon-informational" alt="Windows 10/11 x64 与 macOS（Apple Silicon）">
  <a href="./LICENSE"><img src="https://img.shields.io/github/license/A7m0spHere/dsh-phl" alt="MIT 开源"></a>
</p>

<p align="center">
  <a href="https://github.com/A7m0spHere/dsh-phl/releases"><strong>下载安装 →</strong></a> &nbsp; · &nbsp;
  <a href="#首次运行">首次运行</a> &nbsp; · &nbsp;
  <a href="#试升级环境对比与回滚">试升级与回滚</a> &nbsp; · &nbsp;
  <a href="#跨实例更新插件">批量更新插件</a> &nbsp; · &nbsp;
  <a href="#从源码构建">源码构建</a> &nbsp; · &nbsp;
  <a href="#文档与反馈">文档与反馈</a>
</p>

# PHL

**在同一台机器上管理多个 DeepSeek Harness（DSH）环境。** 为日常使用、插件测试和版本尝鲜分别创建实例，各自选择 DSH 版本与 Node 运行时，分别保存配置、插件和工作目录。

PHL 是基于 Tauri 2 + Rust 的桌面应用。版本下载、实例管理、磁盘读写与进程启动均已接入真实后端；项目独立开发，与 DeepSeek 官方无隶属关系。

<p align="center">
  <img src="./assets/readme/app.png" width="100%" alt="PHL 桌面端版本页实拍：左侧按安装状态筛选，右侧展示 DSH 版本与更新说明，顶部可进入实例、插件、API 和运行时管理。">
</p>

*桌面端「版本」页实拍。多个版本可同时安装，由实例分别选择。*

## 一个实例，一套环境

| 使用场景 | 在 PHL 中怎么做 |
|---|---|
| **试升级、对比与回滚** | 在实例卡片菜单选「复制并试用新版」，或从实例详情点击「试升级」，复制到隔离副本验证新版本，对照环境差异、会话和本次启动记录；不满意直接删除副本，源实例不受影响 |
| **日常与测试分开** | 创建或克隆实例，分别绑定 DSH 版本、Node 运行时和插件 |
| **管理模型与 API** | 维护全局供应商与模型配置；实例可继承全局、自选供应商，或不托管 |
| **下载与启动** | DSH / Node 下载支持校验、进度与取消；启动时检测端口，遇到问题查看日志 |
| **修改前备份** | 保存实例快照，需要时回滚；也可通过 Bundle 导出配置清单 |
| **接入与迁移** | 发现本机 DSH、复制对话，通过 `.phlpack` 导入或导出整合包 |
| **管理官方桌面端** | 发现本机安装的官方 DeepSeek Harness 桌面端（单例）：查看状态与版本、可启动，退出经确认后才强制 |
| **日常维护** | 查看磁盘占用、清理缓存与孤立目录，诊断问题或迁移数据目录 |
| **进程总览** | 在实例页切换「进程」，查看状态、PID、端口、主进程 CPU / RSS 内存、启动时间和日志，执行停止、重启或全部停止 |
| **后台驻留** | 在设置中选择关闭到托盘或登录时启动。托盘可恢复主窗口、打开进程总览或停止实例 |
| **插件库与矩阵** | 查看目录来源和版本通道，在插件详情跨实例批量启停同一插件，或将它更新到较新的稳定版 |

## 下载与安装

目前提供 **Windows 10/11 x64** 与 **macOS（Apple Silicon）** 的预览版，界面与数据格式仍可能调整。Linux 暂未提供安装包。

1. 打开 **[Releases 下载页](https://github.com/A7m0spHere/dsh-phl/releases)**，在所选预览版的 **Assets** 中下载对应平台的安装包与同名 `.sha256` 文件：Windows 为 `PHL_<version>_x64-setup.exe`，macOS 为 `PHL_<version>_aarch64.dmg`。
2. 在下载目录执行下方命令，与 `.sha256` 中的值核对一致后运行安装程序（macOS 挂载 DMG 后拖入「应用程序」）。
3. 打开 **PHL**，创建第一个实例。

```powershell
Get-FileHash .\PHL_*_x64-setup.exe -Algorithm SHA256
```

安装包尚未做代码签名：Windows 首次下载或运行可能出现 SmartScreen 提示，macOS 首次打开会被 Gatekeeper 拦下，处理方法见[安装说明](./docs/install-note.md)。桌面窗口在 Windows 上依赖 WebView2，系统缺失时安装器会联网安装。

已有可自动更新的版本，可在「**设置 → 关于**」检查更新、下载并安装（macOS 版暂无应用内更新），详见[应用内更新](./docs/auto-update.md)。

## 首次运行

首次打开且尚无实例时，会进入「一键装好」向导。确认推荐的 DSH 版本、匹配的 Node 与实例名称后，
PHL 会依次准备组件、创建实例、启动并打开 WebUI。每个阶段都有进度，失败后可重试，准备过程中可取消。
已安装的共享组件会复用，实例创建后的重试继续使用同一个实例。

向导支持跳过，空实例首页也可重新打开「一键装好」。需要自行配置时，选择「手动创建实例」并按以下步骤操作。

1. **选择 Node**。在「运行时」页下载运行时，或使用系统 Node。DSH `0.3.0-rc.2` 是候选版，要求 `^24.22.3 || >=26.13.1`。Node 24.22.2、25.x 和 26.13.0 都不满足要求。
2. **下载 DSH**。在「版本」页选择版本。安装依赖和启动时，PHL 会核对所选可执行文件的实际版本。原有实例保留自己的绑定。
3. **创建实例**：填写名称，选择 DSH 版本、运行时与端口。
4. **配置 API**：需要由 PHL 管理模型时，在「API」页配置供应商与模型，再在实例中选择配置来源并同步。
5. **启动使用**：在实例页点击「启动」，等待就绪后打开 WebUI。需要插件时，在「插件」页选定目标实例后安装。

DSH 0.1.7 起，PHL 将模型配置同步到实例的 `profiles/web/cordis.patch.yml`，早期版本沿用 `settings.yaml`。同步前请停止实例。若有上层配置覆盖、旧配置待迁移或文件在核对后被修改，PHL 会暂停写入。建议先在试升级副本中打开 DSH 核对迁移结果，保留 `settings.yaml.imported` 备份。

DSH 0.3.0-rc.2 会在启动时自行停用不兼容的插件条目。PHL 保留原有开关，插件声明可在详情中查看。遇到真正的启动或 WebUI 故障时，可以从错误提示进入实例详情，或选择「更多 → 故障排查 → 以安全模式启动」。这次启动使用所选 DSH 与 Node、随包提供的 Web profile 和独立的临时工作目录。停止后可修复原配置并重试普通启动。安全模式中的设置和会话会随临时目录清理。

已经有本机 DSH？从[本机发现与接入](./docs/adoption-and-migration.md)开始，按向导选择接入方式和需要迁移的对话。

常用快捷键：`Ctrl+K` 快速跳转 · `Ctrl+,` 打开设置 · `Esc` 返回。完整清单见「设置 → 快捷键」。

## 本地会话与用量

从「实例」侧栏进入「会话与用量」。先选范围，再主动读取索引或已记录用量；打开某条会话时才读取该条的有限正文。范围仅含受管实例，外部实例不读取。索引、扫描和正文有上限，超限或无法识别的数据不按零计算。可以复制不含正文、实例/项目/会话标识的格式摘要，也可以主动生成文本导出草稿，核对和编辑后再复制或请求下载。自动过滤不保证完整脱敏，超过读取上限的正文会标记为部分记录。继续对话须打开仍在运行的受管来源 WebUI，在 DSH 中手动选择，不自动启动实例或发送任务。

用量是本地日志中已记录的助手消息，不是全部调用。选择单一供应商和模型后可按手填单价估算已知小计，不等同账单；不读取凭据，不请求配额或余额接口。可以手填一条带时间的本页快照，关闭后不保留。

## 本地编排

实例侧栏的「本地编排」默认关闭，只在打开的页面内手动启用和运行。可选择受管实例，串行或并行读取 PHL 当前记录的状态，再汇总并查看步骤日志；未观测到的状态显示未知。它不是实时探活，不启动 DSH 任务，不访问网络，不修改实例或保存凭据、工作流与日志。

## 试升级、环境对比与回滚

升级 DSH 或 Node 前，不必在日常实例上直接冒险：

1. **选择目标版本**：在目标实例卡片的菜单选择「复制并试用新版」，或从实例详情的「运行环境」区点击「试升级」，选择目标 DSH 版本、Node 运行时、复制范围（仅环境配置或含会话）与工作目录策略。
2. **复制隔离副本并对比环境**：PHL 在锁定源实例的状态下向独立 `DSH_HOME` 复制环境，自动重定向内部链接，并列出与目标版本不一致的插件包。创建完成后可一键打开「比较环境」，逐项对照源实例与副本的版本、运行时、插件与配置差异。
3. **启动并核对结果**。打开副本 WebUI，按需生成升级报告。报告记录当前进程的端口、登录地址是否匹配、可读会话及链接或包版本问题。启动日志中的疑似错误会脱敏摘录，需人工判读。
   - DSH 明确记录停用插件或跳过 bundle 时，报告显示可展开的去重摘要。单独的跳过记录不会判定整次启动失败。
   - 没有跳过记录时不展示兼容性结论。请在 WebUI 中确认所需插件是否可用，再自行验证模型与实际对话。

复制失败或提交前取消，不保留半个副本；副本已提交后取消，则保留完整副本，只停止后续检查。事后删除副本不影响源实例的版本、配置、会话或插件。默认使用副本专用工作目录；如果选择共用原工作目录，试跑可能修改共享项目文件，删除副本并不会撤销这些修改。原地更新日常实例前，请先创建快照以备回滚。

## 社区整合包

整合包页可主动浏览 PackMarket。PHL 目前仅接入受支持的 profile 包子集（容器 v2/v3、manifest v4/v5），不自动打开或运行第三方内容。选中后核验大小、SHA-256 和归档身份，再走现有预览与明确安装流程；摘要只是内容完整性校验，不是发布者签名。缓存超限可在设置清理。自动准备依赖仅支持 npm 注册表来源，需要受管 Node 自带 npm 11.16.0 或更新稳定版；依赖准备可单独使用满足条件的受管 Node，不改变实例原本的运行时绑定。Git 依赖包可导入文件以检查，不会自动获取依赖。与本地 `.phlpack` 分享分开，不宣称支持所有社区包格式。

## 跨实例更新插件

打开「插件库」中的插件详情，展开「跨实例安装情况」，勾选已停止的受管实例，再点击「批量更新到」。确认框汇总将更新和暂缓的实例，列出暂缓原因及未验证项。已知与目标版本冲突的实例保留旧插件，写入前还会核对实际下载包的声明及适用的精确版本豁免。

每个实例更新前都会创建快照，插件原来的启停状态会保留。某个实例下载失败时，它会继续使用旧版本，其他实例仍可完成更新。[更新结果与快照回退](./docs/adoption-and-migration.md#跨实例更新插件与回退)

批量更新已合入源码主线，可从源码构建使用。公开安装包的功能见对应版本的发布说明。[插件批量更新 PR](https://github.com/A7m0spHere/dsh-phl/pull/38) · [发布记录](https://github.com/A7m0spHere/dsh-phl/releases)

## 隔离如何工作

**共享程序文件，分别保存实例状态。** DSH 版本与 Node 运行时集中存放，实例按需引用；每个受管实例拥有自己的 `DSH_HOME`、配置、插件、工作目录和端口。

<p align="center">
  <img src="./assets/readme/how-it-works.svg" width="100%" alt="受管实例隔离示意：共享的 DSH 版本库和 Node 运行时库供实例按需引用。日常实例与测试实例各自保存 DSH_HOME、配置、插件和工作目录，通过不同端口打开各自的 WebUI。">
</p>

这种隔离指环境与数据目录分离，不是操作系统级安全沙箱。启动时，PHL 注入对应实例的 `DSH_HOME`，用所选 Node 执行 `dsh web --port <端口> --no-open`，固定使用 `web` profile。

<details>
<summary>查看数据目录与备份范围</summary>

```text
<数据目录>/
├── versions/                   DSH 版本文件
├── runtimes/                   Node 运行时文件
└── instances/<实例 ID>/
    ├── instance.json           版本、运行时与端口等配置
    ├── dsh-home/               实例自己的 DSH_HOME
    │   └── profiles/web/       插件与 profile 配置
    ├── workspace/              工作目录
    └── logs/                   启动日志
```

- **快照**：保存实例的 `dsh-home` 并记录版本与运行时绑定。启动失败时可回滚环境与绑定，继续使用当前会话和附件。工作区、启动日志与系统凭据各自独立保存。
- **Bundle**：JSON 配置清单（**配置迁移**用途），记录实例配置与插件信息；不含插件文件、凭据值和机器本地环境变量，导入后需重新安装插件并配置凭据。
- **`.phlpack`**：整合包（**实例迁移**用途），可按导出选项携带插件文件与对话；具体内容和迁移范围见[接入与迁移](./docs/adoption-and-migration.md)。三者覆盖范围的逐项矩阵见该文档的「备份范围矩阵」一节。

</details>

## 从源码构建

前端使用 **React 18 · TypeScript · Vite 6**，桌面端使用 **Tauri 2 · Rust**。

Windows 开发需准备 **Node.js 22（与 CI 一致）、Rust stable / MSVC、Visual Studio C++ Build Tools 的「使用 C++ 的桌面开发」工作负载，以及 WebView2**；macOS（Apple Silicon）需 **Node.js 22、Rust stable 与 Xcode 命令行工具**。

```bash
git clone https://github.com/A7m0spHere/dsh-phl.git
cd dsh-phl
npm ci
npm run app:dev
```

也可双击 [`run-dev.cmd`](./run-dev.cmd) 检查环境并启动；首次编译 Rust 需要一些时间。

| 命令 | 用途 |
|---|---|
| `npm run dev` | 浏览器 UI 预览，使用 Mock 数据 |
| `npm run app:dev` | 启动桌面应用，连接真实 Rust 后端 |
| `npm run app:build:dev` | 构建可直接运行的调试版，不生成安装包 |
| `npm run app:build` | 构建 Windows 应用与 NSIS 安装包 |
| `npm run app:build:mac` | 构建 macOS 应用与 DMG（显式 `--bundles`） |
| `npm run test:real-dsh -- --03x` | 使用合规的 Node 联网安装并启动真实 DSH 0.3.0-rc.2，检查登录、重启、模型设置、插件跳过和端口释放 |
| `npm run icon` | 从仓库内母版生成应用图标 |

调试版输出到 `src-tauri/target/debug/dsh-phl.exe`；Windows 安装包输出到 `src-tauri/target/release/bundle/nsis/`，macOS 产物在 `bundle/dmg/` 与 `bundle/macos/`，也可双击 [`build-app.cmd`](./build-app.cmd) 构建并打开产物目录。浏览器预览不执行真实桌面操作。

<details>
<summary>开发检查与代码导航</summary>

```bash
npm run typecheck
npm run check:size
npm run bridge:check
npm test
npm run build
cargo fmt --manifest-path src-tauri/Cargo.toml --all -- --check
cargo clippy --manifest-path src-tauri/Cargo.toml --workspace --all-targets --all-features -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml --workspace
```

| 目录 | 内容 |
|---|---|
| [`src/pages/`](./src/pages/) / [`src/components/`](./src/components/) | 页面与 UI 组件 |
| [`src/services/`](./src/services/) / [`src/stores/`](./src/stores/) | Repository、桌面桥接与共享状态 |
| [`src/types/`](./src/types/) / [`src/data/`](./src/data/) | 领域模型与浏览器 Mock 数据 |
| [`src-tauri/src/`](./src-tauri/src/) | 下载、实例、插件、运行时、进程与磁盘操作 |
| [`src-tauri/crates/`](./src-tauri/crates/) | 共用 Pack Core 与 `phl-pack` CLI |

页面通过 Repository 接口访问数据，入口见 [`src/services/index.ts`](./src/services/index.ts)。开发约定以 [`AGENTS.md`](./AGENTS.md) 为准，完整检查流程见 [CI 配置](./.github/workflows/ci.yml)。

</details>

## 文档与反馈

| 你想了解 | 对应文档 |
|---|---|
| 安装、版本与更新 | [安装说明](./docs/install-note.md) · [发布记录](https://github.com/A7m0spHere/dsh-phl/releases) · [应用内更新](./docs/auto-update.md) |
| 接入已有环境、迁移对话 | [本机 DSH 接入与会话/整合包迁移](./docs/adoption-and-migration.md) |
| 集成整合包能力 | [Pack Core、CLI 与导出 Skill](./docs/adoption-and-migration.md#4-pack-corecli-与导出-skill原-p2) |
| 安全与数据处理 | [安全说明](./SECURITY.md) · [隐私说明](./docs/privacy.md) |

遇到问题或有建议，请[提交 Issue](https://github.com/A7m0spHere/dsh-phl/issues)，附上 PHL 版本、复现步骤与相关日志（移除凭据后）。

## 参考与许可

PHL 的产品模型与交互参考了 PCL、Prism Launcher、DSHBox。实现遵守[代码来源边界](./AGENTS.md#代码来源边界必须遵守)，不复制、移植或机械改写其他 Launcher 的代码，不使用其专有视觉资产。鲸鱼尾鳍标识来自仓库内的[独立母版](./src-tauri/icons/master/PROVENANCE.md)。

[MIT](./LICENSE) © 2026 A7m0spHere · [第三方许可](./THIRD_PARTY_NOTICES.md)
