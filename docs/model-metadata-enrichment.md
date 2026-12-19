# PHL 原生模型信息补全

PHL 内置 Rust 模型元数据解析器（灵感参考 [dsh-model-info-fill](https://github.com/11zld22/dsh-model-info-fill)，独立实现，不复制源码、也不向实例注入监听器）。补全结果写入全局 `config/api.json`，不直接修改实例文件，沿用既有保存、绑定与显式同步流程。

## 架构与入口

- **调用链**：`ModelEditor / apiConfigStore → PhlRepository.enrichModelMetadata → desktop.ts → Rust api_config::catalog → models.dev / OpenRouter / 本地缓存 / fallback → api.json`。
- **权限边界**：通过内嵌 Tauri 模块 `model-metadata` 暴露，仅向 `main` 窗口授权 `model-metadata:allow-enrich-model-metadata`。
- **三个触发入口**：从 `/models` 选择模型加入草稿时自动补全；手动编辑行/编辑器的「补全信息」；全局页「补全缺失模型信息」与「更新目录并补全」。请求期间编辑模型、切换供应商上下文或切换数据根目录会使旧响应作废；补全进行中保存按钮禁用，防止竞态提交。

## 匹配与字段映射

对照 DSH `llm-pi-ai` schema，支持字段为 `contextWindow`、`maxTokens`、`input`（仅 `text` / `image`）与 `reasoningEfforts`（`false` 或有效档位映射 `off/minimal/low/medium/high/xhigh/max`，仅 `off` 允许映射 `null`）。只依据明确声明映射，不靠 `attachment` 推测图片能力，也不在缺少档位列表时仅凭 `reasoning=true` 猜测档位。

匹配不区分大小写、不修改保存的模型 ID，按以下优先级逐级查找（歧义直接停止，不随目录顺序漂移）：

1. **完整 ID 精确匹配**；多候选时优先用供应商 `baseURL` 主机映射目录 provider ID（如 `api.openai.com → openai`、`openrouter.ai → openrouter`），显示名仅作最后兜底。
2. **显式 `provider/path` 限定**（最长路径优先，如 `openrouter/openai/gpt-5`）。
3. **逐级剥离前缀后精确匹配**（保留已识别的 provider 限定）。
4. **尾部 ID 唯一匹配**（需全局唯一或经 provider 提示唯一消歧）。
5. **规范化兜底匹配**：将 `_`/`.` 归一为 `-`，剥离日期快照段（6/8/10 位）、`-v<数字>` 与 `-latest/-preview/-exp/-chat/-beta`（保留 `-vision` 等能力词），同样要求唯一命中。

## 只补缺失字段与来源标记

- **只补缺失**：已有 `name`、`contextWindow`、`maxTokens`、`input`、`reasoningEfforts`（含显式 `false`、空串、空数组/映射）均保留。
- **来源追踪**：`metadataSources` 按字段记录 `models.dev`、`openrouter`、`fallback` 或 `manual`。来源信息不写入 DSH 配置文件，也不参与实例差异比较。
- **fallback 可修正**：带 `fallback` 标记的字段在后续目录收录真实数据时会被真实值覆盖；`manual` 与已命中的目录值保持不动。修改模型 ID 会清除旧来源标记，如需重查应先清空对应字段。

## 缓存与降级

- **主目录（models.dev）**：请求公开地址 `https://models.dev/api.json`（不发送 API Key、Base URL 或用户配置，超时 12 秒，上限 32 MiB），按数据根独立缓存在 `cache/models-dev.json`（TTL 24 小时，刷新失败退避 5 分钟，解析通过后原子替换）。打开「API」页会惰性触发一次到期刷新。
- **第二目录（OpenRouter）**：仅当模型 ID 含 `/` 或 `baseURL` 主机为 `openrouter.ai` 时请求公开 `https://openrouter.ai/api/v1/models`（只读、无密钥、≤16 MiB、内存日缓存），仅补齐 `models.dev` 缺失的 `contextWindow` 与 `input`，可在「设置 → 下载」关闭。
- **降级默认值**：无缓存且网络失败、未命中或歧义时，仅补默认兼容值 `contextWindow = 262144`、`maxTokens = 32768`、`input = ["text"]` 并标记为 `fallback`，不编造显示名与 `reasoningEfforts`。

## 验证与限制

- 真实公开目录探针（独立临时目录，不访问用户配置）：
  ```bash
  cargo test --manifest-path src-tauri/Cargo.toml api_config::catalog::tests::live_catalog_probe --lib -- --ignored --nocapture
  ```
- 浏览器预览模式下 resolver 为 mock no-op，不发起网络请求。
- 不做 DSH 版本专属 schema 协商，也不推测第三方网关自定义别名的能力。
