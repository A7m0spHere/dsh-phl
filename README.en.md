<p align="center">
  <img src="./assets/readme/hero.en.png" width="100%" alt="PHL — Instance &amp; Runtime Manager for DeepSeek Harness. One desktop, isolated DSH environments for daily use, plugin testing, and version trials.">
</p>

<p align="center">
  <a href="https://github.com/A7m0spHere/dsh-phl/releases"><img src="https://img.shields.io/github/v/release/A7m0spHere/dsh-phl?include_prereleases&sort=semver&label=release" alt="Latest release (preview)"></a>
  <a href="https://github.com/A7m0spHere/dsh-phl/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/A7m0spHere/dsh-phl/ci.yml?branch=main&label=CI" alt="CI status"></a>
  <img src="https://img.shields.io/badge/platform-Windows%2010%2F11%20x64%20%7C%20macOS%20Apple%20Silicon-informational" alt="Windows 10/11 x64 and macOS (Apple Silicon)">
  <a href="./LICENSE"><img src="https://img.shields.io/github/license/A7m0spHere/dsh-phl" alt="MIT License"></a>
</p>

<p align="center">
  <a href="#download-and-install"><strong>Download &amp; Install →</strong></a> &nbsp; · &nbsp;
  <a href="#core-features">Core Features</a> &nbsp; · &nbsp;
  <a href="#quick-start">Quick Start</a> &nbsp; · &nbsp;
  <a href="#how-isolation-works">How Isolation Works</a> &nbsp; · &nbsp;
  <a href="#build-from-source">Build from Source</a> &nbsp; · &nbsp;
  <a href="#documentation-and-feedback">Docs</a>
</p>

<p align="center">
  <a href="./README.md">简体中文</a> &nbsp; · &nbsp; <strong>English</strong>
</p>

# PHL

**Run multiple isolated DeepSeek Harness (DSH) environments side by side on the same machine.** Create separate instances for daily work, plugin experiments, and version trials—each pinned to its own DSH version, Node runtime, plugins, configuration, and workspace without interfering with the rest.

PHL is an independent, open-source desktop app built with **Tauri 2 + Rust**, and is not affiliated with DeepSeek.

> **Switch to English** using the language icon in the title bar or **Settings → General → Language** (`设置 → 通用 → 界面语言`). PHL starts in Simplified Chinese and remembers your choice. The first-run folder prompt and New Instance dialog also offer an **English** button. Some backend messages, logs and third-party descriptions may remain in their original language.

<p align="center">
  <img src="./assets/readme/app.png" width="100%" alt="PHL Instances view showing isolated DSH versions and Node runtimes, live status, Official Desktop card, sidebar navigation, and quick-launch dock.">
</p>

<details>
<summary>More screenshots (Processes / Versions)</summary>

<p align="center">
  <img src="./assets/readme/processes.png" width="100%" alt="PHL Processes overview showing live status, PID, port, CPU and RSS memory usage, and start/stop/log controls.">
</p>

<p align="center">
  <img src="./assets/readme/versions.png" width="100%" alt="PHL DSH Version Manager showing multiple coexisting versions, Node compatibility requirements, and bound instance counts.">
</p>

</details>

## Core Features

- **Multi-Version &amp; Runtime Isolation** — Manage multiple DSH versions alongside managed Node runtimes (or your system Node). Every instance keeps its own `DSH_HOME`, port, and workspace, with a **Safe Mode** launch option to isolate config or plugin startup issues.
- **Trial Upgrades, Snapshots &amp; Safe Rollback** — Clone an existing instance into an isolated trial copy before upgrading, inspect environment diffs and a startup report, and discard the copy if anything breaks. Routine changes automatically create snapshots so you can roll back config and plugins while keeping existing sessions intact.
- **Plugin Catalog &amp; Cross-Instance Matrix** — Aggregate multi-source plugin catalogs and release channels, toggle plugins across instances in bulk from the detail view, or batch-update to newer stable versions (checking DSH compatibility per instance, preserving enabled/disabled state, taking an automatic snapshot first, and keeping the previous version on failure).
- **Models, APIs &amp; OS Credentials** — Maintain global providers and model definitions in one place (with optional metadata enrichment for context windows and capabilities from public catalogs). API keys are stored in the OS credential store and inherited or explicitly synced per instance.
- **Local Adoption &amp; Pack Migration** — Discover and adopt existing local DSH setups (as a managed copy or read-only external registration), migrate selected sessions, export JSON Bundle manifests, package `.phlpack` archives, and browse/install community packs from PackMarket.
- **Process Monitor, Tray &amp; Local Tools** — Inspect live status, PID, port, CPU / RSS memory, and real-time logs in the Processes view; minimize to the system tray, enable launch at login, manage the official DSH desktop app (singleton start/stop), and inspect local sessions and recorded token usage for managed instances.

<details>
<summary>Boundaries &amp; Compatibility Notes</summary>

- **DSH 0.3 compatibility**: DSH `0.3.0-rc.2` requires Node `^24.22.3 || >=26.13.1` (PHL verifies the actual Node version during dependency installation and launch). If DSH disables incompatible plugins at startup, PHL preserves your toggles and surfaces a summary in instance details and trial upgrade reports.
- **Model config sync**: Starting with DSH 0.1.7, PHL syncs into `profiles/web/cordis.patch.yml` (older versions continue to use `settings.yaml`). If an unmigrated config or concurrent manual edit is detected, writes pause automatically to avoid overwriting your changes.
- **Safe Mode**: Launches the selected DSH and Node with the bundled default `web` profile inside an isolated temporary directory, then cleans up automatically on stop without touching the original instance files.
- **Local sessions &amp; usage**: Available on demand under **Instances → Tools** (`实例 → 工具`). Read sessions, export manually reviewed redacted text drafts, or view token usage recorded in local logs of managed instances. Actual billing is always determined by your provider's invoices.
- **Community packs (PackMarket)**: Currently supports a controlled profile-pack subset (container v2/v3, manifest v4/v5). Before installation, PHL verifies size, SHA-256 checksum, and archive layout (checksums verify integrity, not publisher signatures); automatic dependency installation supports npm sources only (requiring managed Node with npm ≥ 11.16.0).
- **Platform boundaries**: Prebuilt installers are currently provided for Windows (x64) and macOS (Apple Silicon). Linux can be built from source, but OS credential manager integration and official desktop app management are not yet available on Linux.

</details>

## Download and Install

Prebuilt preview packages are currently available for **Windows 10/11 x64** and **macOS (Apple Silicon)** (Linux users can build from source).

1. Download the installer for your platform along with its matching `.sha256` file from **[GitHub Releases](https://github.com/A7m0spHere/dsh-phl/releases)**:
   - Windows: `PHL_<version>_x64-setup.exe`
   - macOS: `PHL_<version>_aarch64.dmg`
2. Verify that the SHA-256 hash matches the `.sha256` file before installing (on macOS, mount the DMG and drag PHL into **Applications**):

```powershell
# Windows (PowerShell)
Get-FileHash .\PHL_*_x64-setup.exe -Algorithm SHA256
```

```bash
# macOS
shasum -a 256 PHL_*_aarch64.dmg
```

Installers are not yet commercially code-signed, so first-run warnings from Windows SmartScreen or macOS Gatekeeper are expected; see the [Installation Note](./docs/install-note.md) for walkthrough steps. Windows supports in-app auto-updates under **Settings → About** (`设置 → 关于`), while macOS checks for updates and links to manual DMG downloads; see [In-App Updates](./docs/auto-update.md).

## Quick Start

1. Open **Instances** (`实例`) and click **New Instance** (`新建实例`). On first launch with no instances, PHL opens this dialog automatically.
2. Confirm the instance name and DSH version. PHL automatically matches a compatible Node runtime and reuses already installed components. Expand **Advanced Settings** (`高级设置`) to pick a Node runtime manually, assign a port, set an accent color or note, or opt out of global model config inheritance.
3. Choose **Create &amp; Launch** (`创建并启动`) to open the WebUI right away, or **Create Only** (`仅创建`) to start later. Missing components download automatically and can be retried if interrupted.
4. Manage DSH versions and Node runtimes under **Environment** (`环境`), configure providers and default models under **Models** (`模型`), and search or explore plugins with **Feeling Lucky** (`随便看看`) under **Plugins** (`插件`).

To bring in an existing setup, use **Import / Adopt** (`导入 / 接入`) to [adopt a local DSH installation](./docs/adoption-and-migration.md) or import templates, Bundles, and `.phlpack` archives. From an instance card's **More Actions → Copy Instance** (`更多操作 → 复制实例`), you can clone the environment as-is or run a trial upgrade; **Export Instance** (`导出实例`) lets you export config &amp; plugin records, a reusable template, or a pack with optional sessions.

Handy shortcuts: `Ctrl/⌘+K` Quick Switcher · `Ctrl/⌘+,` Settings · `Esc` Back (see **Settings → Shortcuts** / `设置 → 快捷键` for the full list).

## How Isolation Works

**Shared binaries, isolated instance state.** DSH versions and Node runtimes live in shared stores and are referenced on demand; every managed instance gets its own `DSH_HOME`, configuration, plugins, workspace, and port.

<p align="center">
  <img src="./assets/readme/how-it-works.en.svg" width="100%" alt="Managed instance isolation diagram: shared DSH version store and Node runtime store, with each instance maintaining its own DSH_HOME, plugins, workspace, and WebUI port.">
</p>

Isolation here means environment and data-directory separation—not an OS-level security sandbox. On launch, PHL injects the instance's `DSH_HOME` and invokes the selected Node runtime with `dsh web --port <port> --no-open`, fixed to the `web` profile.

<details>
<summary>Data directory layout &amp; backup scopes</summary>

```text
<data-root>/
├── versions/                   Shared DSH version store
├── runtimes/                   Shared Node runtime store
└── instances/<instance-id>/
    ├── instance.json           Version, runtime, and port binding
    ├── dsh-home/               Instance-specific DSH_HOME
    │   └── profiles/web/       Plugins and profile configuration
    ├── workspace/              Instance workspace directory
    └── logs/                   Startup logs
```

- **Snapshot (environment recovery)**: Backs up `dsh-home` along with version/runtime bindings; rolling back config and plugins preserves existing sessions and attachments.
- **Bundle (config migration)**: A JSON manifest recording bindings and plugin entries, without plugin files or credential values.
- **`.phlpack` (instance migration)**: A portable archive that can carry plugin files and optional sessions; see the [Backup Scope Matrix](./docs/adoption-and-migration.md#5-备份范围矩阵) for a detailed comparison.

</details>

## Build from Source

Tech stack: **React 18 · TypeScript · Vite 6 · Tauri 2 · Rust**.

- **Windows**: Node.js 22+, Rust stable (MSVC), Visual Studio C++ Build Tools, WebView2
- **macOS (Apple Silicon)**: Node.js 22+, Rust stable, Xcode Command Line Tools

```bash
git clone https://github.com/A7m0spHere/dsh-phl.git
cd dsh-phl
npm ci
npm run app:dev
```

On Windows, you can also run [`run-dev.cmd`](./run-dev.cmd) or [`build-app.cmd`](./build-app.cmd) directly.

| Command | Purpose |
|---|---|
| `npm run dev` | Browser UI preview (mock data; does not read/write disk or spawn processes) |
| `npm run app:dev` | Launch the Tauri desktop window connected to the real Rust backend |
| `npm run app:build:dev` | Build a debug desktop binary without installer bundling |
| `npm run app:build` | Build the Windows app and NSIS installer |
| `npm run app:build:mac` | Build the macOS `.app` bundle and `.dmg` image |
| `npm run icon` | Regenerate the full icon set from master assets |

<details>
<summary>Verification commands &amp; repository layout</summary>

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

| Path | Description |
|---|---|
| [`src/pages/`](./src/pages/) · [`src/features/`](./src/features/) · [`src/components/`](./src/components/) | Pages, feature modules, and shared UI components |
| [`src/services/`](./src/services/) · [`src/stores/`](./src/stores/) | Repository abstraction, Tauri IPC bridge, and state stores |
| [`src/types/`](./src/types/) · [`src/data/`](./src/data/) | Domain types and browser mock seed data |
| [`src-tauri/src/`](./src-tauri/src/) | Rust backend for versions, runtimes, instances, plugins, processes, and credential storage |
| [`src-tauri/crates/`](./src-tauri/crates/) | `phl-pack-core` library and `phl-pack` CLI |

See [`AGENTS.md`](./AGENTS.md) for development conventions and [`.github/workflows/ci.yml`](./.github/workflows/ci.yml) for CI checks.

</details>

## Documentation and Feedback

> Most detailed documents below are currently written in Simplified Chinese.

| Topic | Documents |
|---|---|
| Installation, checksums &amp; updates | [Install Note](./docs/install-note.md) · [Auto-Update](./docs/auto-update.md) · [Releases](https://github.com/A7m0spHere/dsh-phl/releases) |
| Adoption, migration &amp; packs | [Adoption, Session Migration &amp; `.phlpack`](./docs/adoption-and-migration.md) · [Export Skill](./docs/skills/phl-export/SKILL.md) |
| Model metadata &amp; boundary research | [Model Metadata Enrichment](./docs/model-metadata-enrichment.md) · [DSH Session Format](./docs/research/dsh-session-integration.md) · [Official Desktop Boundary](./docs/research/official-desktop-boundary.md) |
| Security, privacy &amp; signing | [Security Policy](./SECURITY.md) · [Privacy Notice](./docs/privacy.md) · [Code Signing Policy](./docs/code-signing.md) |

Found a bug or have a suggestion? Please open an [Issue](https://github.com/A7m0spHere/dsh-phl/issues) with your PHL version, reproduction steps, and redacted logs.

## Acknowledgements &amp; License

Product model and UX patterns take inspiration from PCL, Prism Launcher, and DSHBox. All source code and visual assets are independently implemented in accordance with the [Code Provenance Boundary](./AGENTS.md#代码来源边界必须遵守), and the application mark is generated from this repository's [independent master assets](./src-tauri/icons/master/PROVENANCE.md).

[MIT License](./LICENSE) © 2026 A7m0spHere · [Third-Party Notices](./THIRD_PARTY_NOTICES.md)
