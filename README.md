<p align="center">
  <img src="./assets/readme/hero.png" width="100%" alt="PHL — DeepSeek Harness 实例与运行时管理器。一个桌面，各自的 DSH 环境：日常使用、插件测试、版本尝鲜。">
</p>

<p align="center">
  <a href="https://github.com/A7m0spHere/dsh-phl/releases"><img src="https://img.shields.io/github/v/release/A7m0spHere/dsh-phl?include_prereleases&sort=semver&label=release" alt="最新版本（预览版）"></a>
  <a href="https://github.com/A7m0spHere/dsh-phl/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/A7m0spHere/dsh-phl/ci.yml?branch=main&label=CI" alt="CI"></a>
  <img src="https://img.shields.io/badge/platform-Windows%2010%2F11%20x64%20%7C%20macOS%20Apple%20Silicon-informational" alt="Windows 10/11 x64 与 macOS（Apple Silicon）">
  <a href="./LICENSE"><img src="https://img.shields.io/github/license/A7m0spHere/dsh-phl" alt="MIT 开源"></a>
</p>

<p align="center">
  <a href="#下载与安装"><strong>下载安装 →</strong></a> &nbsp; · &nbsp;
  <a href="#核心能力">核心能力</a> &nbsp; · &nbsp;
  <a href="#快速上手">快速上手</a> &nbsp; · &nbsp;
  <a href="#隔离如何工作">隔离原理</a> &nbsp; · &nbsp;
  <a href="#从源码构建">源码构建</a> &nbsp; · &nbsp;
  <a href="#文档与反馈">文档</a>
</p>

<p align="center">
  <strong>简体中文</strong> &nbsp; · &nbsp; <a href="./README.en.md">English</a>
</p>

# PHL

**在同一台机器上隔离运行多个 DeepSeek Harness（DSH）环境。** 为日常使用、插件测试与版本尝鲜创建独立实例，各自固定 DSH 版本、Node 运行时、插件、配置与工作目录，互不干扰。

PHL 是基于 **Tauri 2 + Rust** 的独立开源桌面应用，与 DeepSeek 官方无隶属关系。

> 界面默认使用简体中文。点击标题栏的语言图标，或在 **设置 → 通用 → 界面语言** 选择 **English**，切换后立即生效并记住选择。首次选择数据目录和新建实例时也可以切换语言。

<p align="center">
  <img src="./assets/readme/app.png" width="100%" alt="PHL 桌面端「实例」主页：多版本 DSH 与 Node 隔离共存、运行状态、官方桌面端卡片、侧栏视图切换与底部快捷启动栏。">
</p>

<details>
<summary>查看更多界面截图（进程总览 / 版本管理）</summary>

<p align="center">
  <img src="./assets/readme/processes.png" width="100%" alt="PHL 进程总览：实时展示各实例运行状态、PID、端口、CPU 与 RSS 内存占用及启停/日志操作。">
</p>

<p align="center">
  <img src="./assets/readme/versions.png" width="100%" alt="PHL DSH 版本管理：多版本共存、Node 兼容要求与已绑定实例数一目了然。">
</p>

</details>

## 核心能力

- **多版本与运行时隔离** — 同时管理多个 DSH 版本与托管 Node 运行时（也可使用系统 Node），每个实例拥有独立的 `DSH_HOME`、端口与工作目录；提供「安全模式启动」用于排查配置或插件导致的启动故障。
- **试升级、快照与安全回滚** — 升级前可从现有实例创建隔离副本「试升级」，逐项对比环境差异并生成启动报告，不满意直接删除副本；日常实例变更前自动建立快照，可回滚配置与插件并保留现有会话。
- **插件库与跨实例矩阵** — 聚合多源插件目录与版本通道，支持在插件详情页跨实例批量启停，或一键批量更新到较新稳定版（逐实例校验 DSH 兼容性、保留原有启停状态并自动先建快照，失败保留旧版）。
- **模型、API 与系统凭据** — 集中维护全局供应商与模型配置（支持从公开目录自动补全上下文与能力字段），API Key 存入操作系统凭据管理器，实例按需继承或显式同步。
- **接入本机与整合包迁移** — 自动发现并接入本机已有 DSH（支持托管复制或只读外部登记），支持按会话迁移、Bundle 配置清单导出、`.phlpack` 整合包打包，以及浏览安装 PackMarket 社区整合包。
- **进程总览、托盘与本地工具** — 在「进程」视图查看运行状态、PID、端口、CPU / RSS 内存与实时日志；支持系统托盘驻留、开机自启、官方 DSH 桌面端状态管理（单例启停），以及查看受管实例的本地会话和 Token 用量。

<details>
<summary>使用边界与兼容性说明</summary>

- **DSH 0.3 兼容**：DSH `0.3.0-rc.2` 要求 Node `^24.22.3 || >=26.13.1`（安装依赖与启动时 PHL 会校验实际 Node 版本）。启动时 DSH 若停用不兼容插件，PHL 会保留原开关并在详情与试升级报告中呈现摘要。
- **模型配置同步**：DSH 0.1.7 起同步至实例的 `profiles/web/cordis.patch.yml`（更早版本沿用 `settings.yaml`）；检测到未迁移配置或并发修改时会暂停写入，避免覆盖手改内容。
- **安全模式**：使用所选 DSH 与 Node、随包默认 Web profile 与独立临时目录启动，停止后自动清理，不影响原实例文件。
- **本地会话与用量**：可在「实例 → 工具」中按需读取受管实例的本地会话、导出经人工核对的脱敏文本草稿，或查看本地日志中已记录的 Token 用量；实际计费以供应商账单为准。
- **社区整合包（PackMarket）**：目前仅支持受控 profile 包子集（容器 v2/v3、manifest v4/v5），安装前核验大小、SHA-256 与归档结构（摘要仅校验完整性，非发布者签名）；自动安装依赖仅支持 npm 来源（需受管 Node 自带 npm ≥ 11.16.0）。
- **平台边界**：当前仅提供 Windows（x64）与 macOS（Apple Silicon）预构建包；Linux 可从源码构建，但系统凭据管理器与官方桌面端管理暂不可用。

</details>

## 下载与安装

当前提供 **Windows 10/11 x64** 与 **macOS（Apple Silicon）** 预览版（Linux 暂未提供安装包，可从源码构建）。

1. 前往 **[GitHub Releases](https://github.com/A7m0spHere/dsh-phl/releases)** 下载对应安装包及同名 `.sha256` 文件：
   - Windows：`PHL_<version>_x64-setup.exe`
   - macOS：`PHL_<version>_aarch64.dmg`
2. 核对 SHA-256 与 `.sha256` 文件一致后安装（macOS 挂载 DMG 拖入「应用程序」）：

```powershell
# Windows (PowerShell)
Get-FileHash .\PHL_*_x64-setup.exe -Algorithm SHA256
```

```bash
# macOS
shasum -a 256 PHL_*_aarch64.dmg
```

安装包尚未做商业代码签名，Windows SmartScreen 或 macOS Gatekeeper 首次拦截属于预期，处理方式见[安装说明](./docs/install-note.md)。Windows 支持在「设置 → 关于」内自动更新，macOS 暂为检查提示 + 手动下载更新，详见[应用内更新](./docs/auto-update.md)。

## 快速上手

1. 在「实例」页选择「新建实例」。首次使用且没有实例时，PHL 会自动打开这个窗口。
2. 确认名称和 DSH 版本。PHL 会自动匹配 Node 并复用已安装的组件。展开「高级设置」可手动选择 Node、指定端口、调整标识色和备注，或关闭全局模型配置继承。
3. 选择「创建并启动」打开 WebUI，或「仅创建」留待稍后启动。缺少的组件会自动下载，失败可以重试。
4. 在「环境」页管理 DSH 和 Node 版本，在「模型」页配置供应商和默认模型。进入「插件」页可以搜索插件，也可以点「随便看看」探索插件库。

已有环境可通过「导入 / 接入」[接入本机 DSH](./docs/adoption-and-migration.md)，或导入模板、Bundle 和整合包。实例卡片的「更多操作 → 复制实例」提供原环境复制和试升级两种选择。「导出实例」可选择配置与插件记录、可复用模板或含可选会话的整合包。

常用快捷键：`Ctrl/⌘+K` 快速跳转 · `Ctrl/⌘+,` 打开设置 · `Esc` 返回（完整列表见「设置 → 快捷键」）。

## 隔离如何工作

**共享程序文件，实例状态分离。** DSH 版本与 Node 运行时集中存放、按需引用；每个受管实例拥有各自的 `DSH_HOME`、配置、插件、工作目录与端口。

<p align="center">
  <img src="./assets/readme/how-it-works.svg" width="100%" alt="受管实例隔离示意：共享 DSH 版本库与 Node 运行时库，实例各自维护独立的 DSH_HOME、插件、工作目录与 WebUI 端口。">
</p>

这里的隔离指环境与数据目录分离（并非 OS 级安全沙箱）。启动时 PHL 注入实例专属 `DSH_HOME`，调用所选 Node 执行 `dsh web --port <端口> --no-open`，固定使用 `web` profile。

<details>
<summary>查看数据目录结构与备份范围</summary>

```text
<数据目录>/
├── versions/                   共享 DSH 版本库
├── runtimes/                   共享 Node 运行时库
└── instances/<实例 ID>/
    ├── instance.json           版本、运行时与端口绑定
    ├── dsh-home/               实例专属 DSH_HOME
    │   └── profiles/web/       插件与 profile 配置
    ├── workspace/              实例工作目录
    └── logs/                   启动日志
```

- **快照（环境恢复）**：备份 `dsh-home` 及版本/运行时绑定，回滚配置与插件时保留现有会话与附件。
- **Bundle（配置迁移）**：JSON 配置清单，记录绑定与插件列表，不含插件文件与凭据值。
- **`.phlpack`（实例迁移）**：可携带插件文件与可选会话的整合包，逐项范围对比见[备份范围矩阵](./docs/adoption-and-migration.md#5-备份范围矩阵)。

</details>

## 从源码构建

技术栈：**React 18 · TypeScript · Vite 6 · Tauri 2 · Rust**。

- **Windows**：Node.js 22+、Rust stable（MSVC）、Visual Studio C++ Build Tools、WebView2
- **macOS（Apple Silicon）**：Node.js 22+、Rust stable、Xcode Command Line Tools

```bash
git clone https://github.com/A7m0spHere/dsh-phl.git
cd dsh-phl
npm ci
npm run app:dev
```

Windows 也可直接运行 [`run-dev.cmd`](./run-dev.cmd) 或 [`build-app.cmd`](./build-app.cmd)。

| 命令 | 用途 |
|---|---|
| `npm run dev` | 浏览器 UI 预览（Mock 数据，不读写真实磁盘） |
| `npm run app:dev` | 启动 Tauri 桌面窗口，连接真实 Rust 后端 |
| `npm run app:build:dev` | 构建调试版桌面二进制（不打包安装器） |
| `npm run app:build` | 构建 Windows 应用与 NSIS 安装包 |
| `npm run app:build:mac` | 构建 macOS `.app` 与 `.dmg` |
| `npm run icon` | 从母版重新生成全套应用图标 |

<details>
<summary>测试校验命令与代码目录</summary>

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

| 目录 | 说明 |
|---|---|
| [`src/pages/`](./src/pages/) · [`src/features/`](./src/features/) · [`src/components/`](./src/components/) | 页面、业务模块与通用 UI |
| [`src/services/`](./src/services/) · [`src/stores/`](./src/stores/) | Repository 抽象、Tauri IPC 桥接与共享状态 |
| [`src/types/`](./src/types/) · [`src/data/`](./src/data/) | 领域类型与浏览器 Mock 数据 |
| [`src-tauri/src/`](./src-tauri/src/) | 版本、运行时、实例、插件、进程与安全存储后端 |
| [`src-tauri/crates/`](./src-tauri/crates/) | `phl-pack-core` 核心库与 `phl-pack` CLI |

开发约定见 [`AGENTS.md`](./AGENTS.md)，CI 流程见 [`.github/workflows/ci.yml`](./.github/workflows/ci.yml)。

</details>

## 文档与反馈

| 主题 | 文档 |
|---|---|
| 安装、校验与更新 | [安装说明](./docs/install-note.md) · [应用内更新](./docs/auto-update.md) · [发布记录](https://github.com/A7m0spHere/dsh-phl/releases) |
| 接入、迁移与整合包 | [本机接入、会话迁移与 `.phlpack`](./docs/adoption-and-migration.md) · [导出 Skill](./docs/skills/phl-export/SKILL.md) |
| 模型补全与边界研究 | [模型信息补全](./docs/model-metadata-enrichment.md) · [DSH 会话格式](./docs/research/dsh-session-integration.md) · [官方桌面端边界](./docs/research/official-desktop-boundary.md) |
| 安全、隐私与签名 | [安全说明](./SECURITY.md) · [隐私声明](./docs/privacy.md) · [代码签名政策](./docs/code-signing.md) |

遇到问题或有建议，欢迎[提交 Issue](https://github.com/A7m0spHere/dsh-phl/issues)，请附上 PHL 版本、复现步骤及脱敏日志。

## 致谢与许可

产品模型与交互思路参考了 PCL、Prism Launcher 与 DSHBox；全部源码与视觉资产均遵循[代码来源边界](./AGENTS.md#代码来源边界必须遵守)独立实现，应用标识来源于仓库内[独立母版](./src-tauri/icons/master/PROVENANCE.md)。

[MIT License](./LICENSE) © 2026 A7m0spHere · [第三方开源许可](./THIRD_PARTY_NOTICES.md)
