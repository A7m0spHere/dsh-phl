# PHL 性能与可访问性基线

更新日期：2026-09-07。对应路线图 **O-14**：先建立可复现的测量，再决定是否虚拟列表 /
细化选择器 / 调整分包。本文件是**基线记录**，不是达标判定——多数交互耗时需在真机上用
固定设备与样本采集，这里给出方法与占位，未测项一律标 `待采`。

采集环境：`win32 10.0.22631 x64`，本机开发构建。所有命令在项目根目录执行，取多次运行的中间值。

## 1. 构建与静态体积（自动可复现）

| 指标 | 测量命令 | 本轮值 | 说明 |
|---|---|---|---|
| `npm run build` 总耗时 | `Measure-Command { npm run build }` | 14.32 s（热缓存） | 含 tsc + vite 全量 |
| 前端单测 | `npm test` | 8.47 s | 13 文件 / 73 项通过 |
| Rust 测试 | `cargo test --offline --workspace --all-targets --all-features` | 5.35 s 构建 + 6.44 s 测试 | 268 通过 / 5 忽略 |
| Tauri release + NSIS | `npm run app:build` | Rust release 8 min 09 s | 产物 2,880,367 B；LTO + 单 codegen unit |
| 主 JS 分包 | `dist/assets/index-*.js` | 503.75 kB（gzip 158.69 kB） | React + 依赖 + 共享逻辑；仍有 500 kB 警告 |
| 主 CSS | `dist/assets/index-*.css` | 46.04 kB（gzip 9.12 kB） | 全站样式 |
| 页面懒加载分包 | 各 `*Page-*.js` | Plugins 40.90 kB / ApiConfig 40.26 kB / Settings 33.26 kB / InstanceDetail 34.54 kB / Create 25.06 kB / Versions 15.54 kB / Runtimes 5.60 kB | 路由级 code-split 生效 |

主 JS 体积不等于安装包体积，也不能据此推断首屏耗时。上述时间是本机热缓存单次结果，不能与 CI
或冷构建横向比较。

## 2. `.phlpack` 流式 I/O 前后对比（R6）

脚本：`scripts/pack-benchmark.ps1`。基线为远端提交 `f17030e` 的 release `phl-pack`（大文件使用
`read_to_end` / `Vec`），当前版为固定 64 KiB 缓冲的流式构建、完整性校验与解包。数据集为一个
64 MiB 不可压缩文件 + 1000 个 4 KiB 小文件，共 71,204,904 B；每项独立进程运行 3 次取中位数，
每 10 ms 采样 Working Set。系统：Windows 11 `10.0.22631 x64`。

| 操作 | 基线耗时 | 当前耗时 | 变化 | 基线峰值 | 当前峰值 | 变化 |
|---|---:|---:|---:|---:|---:|---:|
| build | 8,454.33 ms | 5,232.38 ms | -38.1% | 133.59 MiB | 6.20 MiB | -95.4% |
| validate | 4,102.73 ms | 503.15 ms | -87.7% | 130.57 MiB | 5.33 MiB | -95.9% |
| unpack | 14,993.72 ms | 7,239.35 ms | -51.7% | 128.29 MiB | 5.33 MiB | -95.8% |

这是工程基准，不是用户机器承诺：样本偏向单个大文件，Windows 文件缓存会影响耗时，10 ms 采样也可能
漏掉极短峰值。内存数量级下降与实现边界一致；后续修改 Pack I/O 时应复跑同一脚本。

## 3. 桌面启动与交互（真机项，方法已定，值待采）

测量方法：固定同一台 Windows 机器、同一数据根、冷启动，重复 ≥5 次取 p50/p95；`performance.now()`
或外部计时。同条件回归超过 10% 时分析原因。PHL 自身启动与 DSH 就绪分开统计。

| 指标 | 方法 | 基线 |
|---|---|---|
| PHL 冷启动（进程起 → 窗口可见 `app_ready`） | 在 `desktop.ready()` 前后打点 | 待采 |
| 实例列表首屏可交互 | `load()` 完成到列表渲染 | 待采 |
| 50 / 200 实例列表滚动与筛选 | 造样本数据根，测 p50/p95 帧时间与可操作延迟 | 待采 |
| 500 插件列表 | 市场页大数据渲染 | 待采 |
| 大日志查看 | 有界 tail 已实现（256 KiB 窗口）；测尾部读取内存峰值上限 | 待采 |
| 内存占用 | 运行 5 实例后 PHL 常驻 RSS | 待采 |

已确定的开销收敛（本轮）：目录占用 15 s memo（`instance_disk_usage`），启动日志尾读 256 KiB 上限 +
每实例仅保留最近 10 个日志，诊断仅在打开该分区时生成，任务中心轮询在窗口隐藏时暂停。

## 4. 浏览器 Mock 交互与可访问性预检

2026-09-07 使用本地 Vite + Chromium 检查：设置 8 个分区连续切换、创建 Mock 实例、插件搜索、详情、
安装、启停与更新页均可操作，控制台无 warning/error；插件搜索从输入到“共 1 个插件”约 91 ms。
检查发现并修复创建页/插件卡的嵌套 `<button>` 与 Toast `popLayout` 缺少 ref，复查 `button button = 0`。
这些结果证明浏览器渲染链路，没有覆盖 Tauri IPC、原生对话框或真实 DSH 进程。

## 5. 可访问性验收（手动，逐项目测）

| 项 | 期望 | 状态 |
|---|---|---|
| 键盘焦点：主操作 Tab 可达、焦点环可见 | 所有 `IconButton`/`Button`/列表项有可见焦点 | 待测 |
| 弹层关闭：Esc / 点击外部关闭任务中心、对话框、菜单 | 已实现外部点击 + Esc（Dialogs）；任务中心外部点击关闭 | 部分 |
| 125% / 150% 缩放不破版 | 标题栏、任务中心浮层、设置分区无溢出 | 待测 |
| 精简动效 | `useMotion` 的 reduced/off 路径在任务中心/诊断已走 `t()` | 待测 |
| 屏幕阅读器标签 | 标题栏/任务中心按钮有 `aria-label`，图标按钮 `label` 必填 | 已布点，待测 |

## 6. 记录规约

- 只有实现合入且对应验收通过才在路线图勾选；本表数值是测量，不是承诺。
- 新增可测量的性能改动时，在同条件复采并在此文件追加一行「日期 / 变更 / 前值 / 后值」。
- 任何「比预期慢」的结论必须附具体数字与设备说明，不接受感觉判断。

## 2026-12-16 · DSH 0.3 适配期间的性能复测

对照版本为 `9906416`。Linux x86_64 云环境，Xeon Platinum 8573C，2 个 CPU 配额，Node 24.22.3，Rust 1.100.1，Chromium 156.0.8078.79。下表单位为毫秒，每格为 p50 / p95。各行测量范围不同，不能相加推算桌面启动时间。

| 范围 | 样本 | 原版 | 修改后 |
|---|---|---:|---:|
| 读取并解析导入记录与 Cordis 补丁 | 50 个实例 | 25.71 / 50.44 | 12.97 / 24.44 |
| 同上 | 200 个实例 | 88.03 / 137.48 | 45.55 / 128.06 |
| 热目录查找 | 500 个目录项，50 个已装 | 0.1691 / 0.3285 | 0.0056 / 0.0178 |
| 同上 | 500 个目录项，200 个已装 | 0.7411 / 1.0426 | 0.0270 / 0.0832 |
| 搜索输入至匹配行出现后下一帧 | 500 个目录项，50 个已装 | 17.6 / 18.2 | 17.6 / 19.6 |
| 同上 | 500 个目录项，200 个已装 | 17.7 / 19.0 | 17.4 / 19.2 |

- 文件读取用独立 Rust 测试程序调用两版导入记录读取函数和相同的 Cordis 解析函数。每个实例均有 ready 记录和 10 行插件声明，其中 5 项停用。串行扫描，热缓存，交替运行两版，预热 5 次后各采 30 次，取 4 轮对应分位数的中位数。200 个实例对这两个文件的读取请求由 800 次降至 400 次。未计入扫描其他文件、IPC 或渲染。
- 200 实例首轮 p95 从 117.77 增至 173.58。另三轮分别为 149.19 → 100.63、125.78 → 107.00、263.01 → 149.13。共享环境下尾部波动较大，暂不据此断言最慢请求也有稳定改善。
- 运行 `node scripts/plugin-lookup-benchmark.mjs` 复测查找。npm 和 GitHub 来源各占一半，两版返回同一对象。预热后各取 60 组，每组 20 次遍历，索引构建成本不计入热查询。
- 搜索测试采用 Vite 生产构建的临时副本，向浏览器模拟数据注入 500 个 npm 条目。关闭首次引导，固定 1440 × 900 和减少动效，交替输入两个仅命中一行的完整包名。预热 10 次，采样 60 次，用动画帧近似呈现时间。50 项两版均无长任务，200 项由 0 次变为 1 次。保留首次引导的探索轮中，两版 p50 均约 47 至 48 毫秒。页面响应暂未见稳定提速。
- Windows 与 macOS 的桌面冷启动、完整列表首屏、真实 WebView 绘制和 macOS 多进程采样仍待真机验证。

## 2026-12-19 · macOS 真机基线与全链路验收

基线提交：`06eb4a7`（合并 #36–#44 后，含托盘、进程采样、自启、DSH 0.3 适配与整合包市场），并附带修复 `src-tauri/src/acceptance/real_runtime.rs` 在 Unix 下的进程路径探测与 `bin/node` 路径比对。采集环境：macOS 27.2（`26B123`，`arm64`，Apple A18 Pro），主机系统 Node `v26.3.0`（fnm），Rust `1.95.0`。

### 构建与离线单测

| 项 | 命令 | 结果 | 耗时 |
|---|---|---|---:|
| 前端类型检查与构建 | `npm run typecheck && npm run build` | 通过（主 JS 652.74 kB / gzip 204.57 kB，CSS 48.55 kB / gzip 9.67 kB） | vite 2.53 s |
| 前端单测 | `NODE_OPTIONS=--localstorage-file=… npm test` | 50 文件 / 351 项通过 | 3.02 s |
| Rust 静态门禁 | `cargo fmt --all -- --check` + `cargo clippy --workspace --all-targets --all-features -- -D warnings` | 零警告通过 | 18.56 s |
| Rust workspace 单测 | `cargo test --workspace` | 主 crate 688 通过 / 16 忽略；`phl-pack-cli` 4 通过；`phl-pack-core` 39 通过（含 `process_monitor` 与 macOS `libproc` 真实进程探针） | 4.78 s |
| 仓库守卫 | `npm run check:size` / `npm run bridge:check` / `node scripts/check-public-boundary.mjs` | 全部通过（104 IPC 调用 / 111 注册 / 0 缺失） | — |

### 隔离临时目录真实链路验收（无真实用户数据写入）

| 验收项 | 覆盖链路 | 结果 | 耗时 |
|---|---|---|---:|
| `real_https_catalogs_and_updater_feed` | GitHub Releases API、npm registry、Tauri updater `latest.json`（`0.1.1-alpha.2`）HTTPS 校验 | 通过 | 1.77 s |
| `plugins::deps::tests::dependencies_stay_inside_the_plugin_and_scripts_do_not_run` | 真实插件依赖安装目录隔离与禁止执行安装脚本 | 通过 | 1.52 s |
| `finder_launch_still_resolves_the_system_node` | 模拟 Finder/launchd 窄 PATH 下发现 fnm 系统 Node `v26.3.0` | 通过 | 0.03 s |
| `real_dsh_02x_compatibility_matrix` | 真实 DSH `0.2.1-rc.5` 9 步矩阵：目录 → 安装/依赖树 → 创建实例 → 启动与 token URL 握手（`303 → 200`，无 Cookie `401`）→ 会话读取 → 插件扫描与启停往返 → 试升级预览 → macOS `libproc` 接管身份判定 → 停止与端口 `:1024` 释放 | 9/9 通过 | 70.44 s |
| `real_runtimes_host_real_dsh_side_by_side` | 从 `nodejs.org/dist` 真实下载校验并安装 `node-22.24.0` 与 `node-24.24.0`，分别托管真实 DSH `0.1.7-rc.2` 同时监听 `:1024` / `:1025`，macOS `libproc` 验证独立 Node 可执行路径并优雅停止释放端口 | 通过 | 104.12 s |
| 桌面 UI 启动（`npm run app:dev`） | Tauri debug 窗口拉起、单实例 Unix socket 创建、托盘初始化、UI 常规交互与实例删除任务，退出码 0 | 通过 | — |

### 本轮未覆盖边界

- 主机系统 Node 为 `v26.3.0`，不满足 DSH `0.3.0-rc.2` 的 `^24.22.3 || >=26.13.1` 约束，因此本轮未在主机系统 Node 下执行 `real_dsh_03x_compatibility_matrix`。
- 本轮未执行 `.app` / `.dmg` 正式打包、macOS 签名/公证、开机自启真机重启验证与官方桌面端 macOS 全链路验收；冷启动与大列表帧率采点仍待补齐。
