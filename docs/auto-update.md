# 应用内自动更新

## 工作机制

PHL 使用 Tauri updater 插件检查更新：

1. 启动后 8 秒静默读取更新清单（可在「设置 → 关于」关闭）；
2. 清单包含最新版本号、发布说明、安装包地址与 minisign 签名；
3. 客户端使用内置公钥（`src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey`）验签，验证失败拒绝下载；
4. 有新版本时弹出提示，仅在用户确认「下载并安装」后执行下载与替换重启。

minisign 签名用于保证更新包确实由本仓库签发，与操作系统的 Authenticode 下载信誉签名相互独立。

## 清单地址

```text
https://raw.githubusercontent.com/A7m0spHere/dsh-phl/updates/latest.json
```

打 `v*` 标签时，发布流水线将 `latest.json` 推送至 `updates` 分支（该分支仅保存此文件），以便 prerelease 版本也能稳定拉取；同时作为 Release 资产附带，方便人工核对。

## 密钥管理

| 用途 | 位置 |
|---|---|
| 公钥 | `src-tauri/tauri.conf.json` → `plugins.updater.pubkey`（公开） |
| 私钥 | 仅存于 GitHub Secrets：`TAURI_SIGNING_PRIVATE_KEY`（及可选密码 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`） |

私钥不可提交或外传。若更换密钥，旧版本内置旧公钥，无法验证新密钥签发的更新包，需要用户手动安装新包过渡。重新生成命令：

```powershell
npx tauri signer generate -w $env:USERPROFILE\.phl\updater.key --ci
```

## 发版注意事项

1. `docs/release-notes.md` 的内容会直接写入更新提示正文（`update.body`）。
2. 缺少 `TAURI_SIGNING_PRIVATE_KEY` Secret 时，发布流水线不会生成 `latest.json` 与 `.sig`。
3. Windows 更新清单指向带 minisign 签名的原始 NSIS `.exe`（已关闭旧式 `.exe.zip` / `.msi.zip` 兼容路径）。CI 与发布流程共用 RustSec 审计并以 `--locked` 构建。

## 已知限制

- 安装包尚未做 Authenticode 签名，首次下载运行仍有 SmartScreen 提示（见 [code-signing.md](./code-signing.md)）。
- 更新包直连 GitHub Releases 下载，暂未接入自定义下载镜像。
- **macOS 及其他非 Windows 平台暂无应用内自动更新**：当前清单仅包含 `windows-x86_64` 条目。非 Windows 平台由 PHL 直接读取同一份清单提示新版本并提供 Releases 下载入口，安装需手动下载覆盖（见 [install-note.md](./install-note.md)）。
