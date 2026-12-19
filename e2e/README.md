# e2e/ — 桌面端冒烟与链路测试

无头核心测试（`release_e2e`）位于 `src-tauri/src/release_e2e/`，通过 `cargo test --workspace -- --ignored release_e2e --test-threads=1` 运行。本目录提供真实窗口与 Windows 安装器级别的自动化验证。

## 脚本一览

| 文件 | 用途 |
|---|---|
| `install-smoke.mjs` | Windows 安装器冒烟：静默安装 `/S` → 版本元数据 → WebView2 CDP 首启与 `list_instances` IPC 往返 → 异常捕获 → 更新清单校验 → 覆盖升级 → 静默卸载 → 用户数据保留检查（支持 `--installer` 全模式 / `--exe` 仅运行模式）。 |
| `cdp-spike.mjs` | WebView2 CDP + Tauri IPC 连通性最小探针。 |
| `lib/tauri-cdp.mjs` | 共用 raw-CDP 客户端、页面等待助手与 IPC 请求录制器（捕获 `POST http://ipc.localhost/<cmd>`）。 |
| `trial-copy-cdp.mjs` | 试升级页面端到端链路验证：在隔离 `PHL_ROOT` 中预置版本/运行时/源实例，驱动 UI 完成复制与打开副本并录制 `preview_trial` / `create_trial` IPC。 |
| `dependency-retry-cdp.mjs` | 依赖重试失败路径验证：覆盖待补依赖失败保持状态（`pending`）与损坏记录跳转重导整合包（`corrupt`）。 |
| `process-panel-cdp.mjs` | 进程总览真实窗口验证：覆盖 CPU/RSS 采样、505 实例分页、启停/重启父子进程、异常退出、日志、端口冲突与启动中取消。 |

常用入口：

- `npm run test:e2e:smoke -- --installer=<setup.exe> --expect-version=<V>`
- `npm run test:trial-cdp` / `npm run test:dep-retry` / `node e2e/process-panel-cdp.mjs`（支持 `--exe`、`--out`、`--keep`、`--no-vite`）

## 真实上游验收（Rust，opt-in）

`src-tauri/src/acceptance/` 中的真实联网验收用例默认忽略，需显式开启环境变量运行：

```bash
# 真实 DSH 兼容性矩阵（或传 --03x / --with-runtime）
npm run test:real-dsh

# 单独跑双托管 Node 运行时共存验收
PHL_REAL_DSH=1 cargo test --manifest-path src-tauri/Cargo.toml --lib real_runtime -- --ignored --nocapture --test-threads=1

# 在线目录与更新源 HTTPS 校验
PHL_REAL_HTTPS=1 cargo test --manifest-path src-tauri/Cargo.toml --lib real_https -- --ignored --nocapture
```

## 注意事项

- **仅在一次性环境运行 `--installer` 全模式**：该模式会执行真实安装与静默卸载，避免在日常开发机上误卸已安装版本；仅运行模式请使用 `--exe`。
- debug 构建默认加载 `devUrl`，冒烟脚本需配合 `tauri build --no-bundle` 或 release 产物；`trial-copy-cdp.mjs` / `dependency-retry-cdp.mjs` 会自动拉起并回收 Vite（可用 `--no-vite` 关闭）。
- 本目录利用 WebView2 的 `--remote-debugging-port` 与 Node 内建 `WebSocket` / `fetch` 驱动页面，零额外测试框架依赖。报告输出至 `--out`（CI 默认上传 `e2e-report/`）。
