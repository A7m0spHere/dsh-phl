# 代码签名（Code Signing）· 现状与政策

本文件说明 PHL 安装包的代码签名现状、工程接入方式，以及用于开源签名申请（如 [SignPath Foundation](https://signpath.org/)）的公开代码签名政策。

## 1. 现状

当前发布的安装包**未签名**：

- **Windows**：未签名的可执行文件会触发浏览器「通常不会下载 …」与 SmartScreen「Windows 已保护你的电脑」提示，源于缺少 Authenticode 签名与下载信誉。
- **macOS**：当前使用 ad-hoc 签名，未做 Developer ID 签名与公证，首次打开会触发 Gatekeeper 提示。

自签名证书对公众用户无效（会因不受信任根证书安装失败），仅用于本地测试。

## 2. 候选路径对比（Windows）

| 方案 | 成本 | 可用地区 | SmartScreen 表现 |
|---|---|---|---|
| SignPath Foundation（开源免费） | 免费 | 全球（需开源资格与声誉评审） | 需随下载量积累信誉 |
| Microsoft Store（MSIX） | 免费 | 全球 | 商店重签，无提示 |
| OV 证书 | ~$150–300/年 | 全球 | 需随下载量积累信誉 |
| EV 证书 | ~$400+/年 | 全球 | 自 2024 起不再即时绕过 SmartScreen |
| Azure Artifact Signing | ~$9.99/月 | 个人仅限美/加 | 需积累信誉 |

优先级：SignPath Foundation 开源签名 > Microsoft Store > OV 证书。

## 3. 工程接入（已预置、默认关闭）

- `src-tauri/tauri.conf.json` 中的 `bundle.windows.signCommand` 指向 `../scripts/sign-windows.ps1`（注意相对路径以 `src-tauri` 为工作目录，且必须使用 `-File` 而非 `-Command`，确保 `%1` 作为独立参数传入）。
- `scripts/sign-windows.ps1` 支持 `PHL_SIGN_PFX_BASE64` + `PHL_SIGN_PFX_PASSWORD`、`PHL_SIGN_PFX_PATH` 或 `PHL_SIGN_THUMBPRINT`，使用 `signtool` 签名并校验；未配置凭据时默认跳过，不影响本地构建。
- `.github/workflows/release.yml` 通过仓库变量 `WINDOWS_SIGNING=true` 开启发布签名：注入 Secrets（`WINDOWS_CERTIFICATE` / `WINDOWS_CERTIFICATE_PASSWORD`）并设置 `PHL_SIGN_REQUIRED=1`，凭据缺失时显式中止发布，不会静默产出未签名包。

启用步骤：配置上述 Secrets → 设置仓库变量 `WINDOWS_SIGNING=true` → 推送 `v*` 标签。

## 4. 代码签名政策 / Code Signing Policy

> 发布产物仅由公开仓库的标签触发并由 CI 构建，不接受本地手工上传。

### 4.1 项目与产物

- 项目：PHL（`dsh-phl`）—— DeepSeek Harness 实例与运行时管理器（Tauri 2 桌面应用）
- 仓库：<https://github.com/A7m0spHere/dsh-phl>（公开，[MIT](../LICENSE)，无商业双许可）
- 签名目标：`PHL_<version>_x64-setup.exe`（NSIS 安装程序）及其内嵌主程序
- 第三方许可与图标来源：见 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 与 [PROVENANCE.md](../src-tauri/icons/master/PROVENANCE.md)

### 4.2 可追溯构建与凭据隔离

1. 维护者推送 `v*` 标签触发 `.github/workflows/release.yml` 在 GitHub 托管 runner 上构建、运行全量校验与 RustSec 审计、签名（启用后）并生成 `.sha256` 清单与 Release。所有发布二进制均可从标签与工作流日志追溯到源码。
2. 采用 SignPath 时，私钥由 SignPath HSM 托管，项目方不接触私钥；使用自购证书时，PFX 仅以 base64 存于 GitHub Actions Secrets，在临时目录解码并在步骤结束后删除。仓库绝不包含任何私钥、口令或证书。

### 4.3 用户校验方式

```powershell
# 1) 核对下载完整性（对照 Release 中的同名 .sha256 文件）
Get-FileHash .\PHL_<version>_x64-setup.exe -Algorithm SHA256

# 2) 核对 Authenticode 签名（签名启用后 Status 应为 Valid）
Get-AuthenticodeSignature .\PHL_<version>_x64-setup.exe | Format-List Status, SignerCertificate
```
