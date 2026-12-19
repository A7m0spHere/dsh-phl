# 安装说明

## Windows（x64）

从 GitHub Releases 下载 `PHL_<version>_x64-setup.exe` 与同名 `.sha256` 文件。安装包**尚未做代码签名**，浏览器与 SmartScreen 会因缺少签名和下载信誉提示拦截——**这不是检测到病毒**。

1. **继续下载**：Edge / Chrome 在下载栏点击该条目右侧 `⋯` →「保留」。
2. **核对 SHA-256（推荐）**：确认输出与 `.sha256` 文件一致后再运行。
   ```powershell
   Get-FileHash .\PHL_*_x64-setup.exe -Algorithm SHA256
   ```
3. **运行安装**：若出现「Windows 已保护你的电脑」，点「更多信息」→「仍要运行」。

签名现状与政策见 [docs/code-signing.md](./code-signing.md)。

## macOS（Apple Silicon）

- 下载 `PHL_<version>_aarch64.dmg` 与 `.sha256`，用 `shasum -a 256 PHL_*_aarch64.dmg` 核对一致后挂载并拖入「应用程序」。当前仅提供 Apple Silicon 构建。
- 应用使用 ad-hoc 签名，**未做 Developer ID 签名与公证**，首次打开被 Gatekeeper 拦下属于预期：
  在 Finder 中对 PHL **右键 →「打开」→ 再点「打开」**；若仍被拦截，前往「系统设置 → 隐私与安全性」底部点「仍要打开」。
- 若旧版构建提示「PHL 已损坏，无法打开」，核对 SHA-256 一致后可执行以下任一命令（推荐直接下载最新 DMG）：
  ```bash
  xattr -dr com.apple.quarantine /Applications/PHL.app
  # 或补做 ad-hoc 签名（权限不足时加 sudo）
  codesign --force --deep --sign - /Applications/PHL.app
  ```
- macOS 版暂无应用内自动更新，升级请手动下载最新 DMG 覆盖；应用内「检查更新」仅提示新版本并提供下载入口。

## 反馈

问题与建议请提交至 <https://github.com/A7m0spHere/dsh-phl/issues>（附版本号、复现步骤及脱敏日志）。当前仍为预览版，界面与数据格式可能调整。
