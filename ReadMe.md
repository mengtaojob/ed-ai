# 多品类∙电商 智能客服

本地课程 Demo，覆盖打印设备与耗材、家居用品两个品类。Mastra 编排 LAYA 意图识别、工具调用和售后 Workflow。Koa 提供模拟业务 API，模型推理、图谱和向量检索均在本机运行。Web、Studio、业务 API 及数据库服务均使用本机地址，Demo 沿用免认证范围。

[高清架构图](多品类电商-智能客服整体架构.png) · [可编辑架构图](多品类电商-智能客服整体架构.svg) · [课堂笔记](课堂笔记.md)

## 启动顺序

使用 Node.js 22.18+（22.x）或 24+。本轮使用 Apple Silicon 和 Node 26.13.1。以下命令从仓库根目录执行。

1. 安装依赖并准备 Ollama 模型。

   ```sh
   npm ci
   ollama pull qwen3.5:4b
   ollama pull qwen3-embedding:0.6b
   ```

2. 各开一个终端，启动 Koa、LAYA、Qdrant、ONNX 重排和 MLX-LM。安装细节见 [LAYA](model-services/laya/ReadMe.md)、[Qdrant 与重排](model-services/qdrant/ReadMe.md)、[物流 MLX 短训及产物](qlora/logistics-mlx.md)。

   ```sh
   npm run dev
   ./model-services/laya/start.sh
   ./model-services/qdrant/start.sh
   .local-rag/reranker-venv/bin/python model-services/reranker/server.py
   ./model-services/mlx/start.sh
   ```

   MLX 启动脚本使用 `qlora/output/mlx-logistics/` 下已训练的权重、适配器和虚拟环境。新工作区需按实跑记录准备这些本地文件。

3. 在 Docker 已运行的环境启动 Neo4j 5.26.0 Community。看到端口就绪后导入样例。

   ```sh
   ./model-services/neo4j/start.sh
   curl -fsS http://127.0.0.1:7474/
   NEO4J_URL=bolt://127.0.0.1:7687 npm run knowledge:import
   ```

4. 启动 Web 演示和 Studio。两条 npm 命令分别运行。

   ```sh
   export NEO4J_URL=bolt://127.0.0.1:7687
   export MLX_LOGISTICS_BASE_URL=http://127.0.0.1:8011/v1
   export AUTO_BLOCK_EXTERNAL_PROVIDERS=true
   npm run dev:web
   npm run dev:agent
   ```

   [Web 演示](http://127.0.0.1:4120) 走完整对话、售后和人工接管流程。[Mastra Studio](http://127.0.0.1:4111) 提供只读 Agent 对话、工具调用和 Workflow 调试。取消设置 `MLX_LOGISTICS_BASE_URL` 并重启 Web 或 Studio，物流回到 Ollama `qwen3.5:4b`。取消设置 `NEO4J_URL` 时仍可用 Qdrant 原文和关系投影，调试显示 `graphStatus: disabled`。

## 演示步骤

| 演示 | 输入与预期 |
|---|---|
| 物流适配器 | 「我的快递现在到哪里，傍晚前能送到吗？」→ 补「DEMO-1002」→ 到达配送站，等待派送。工具缺少 ETA 时明确说明。调试区模型为 MLX-LM 别名 `default_model`。 |
| 模拟退款 | 「请帮我申请退款」→「DEMO-1001」→ 展示 999 元方案 →「确认」→ 返回 `RF-DEMO-1001`。随后可独立问「帮我查询申请 RF-DEMO-1001 的状态」。 |
| 模拟保价 | 「请帮我申请 DEMO-1001 的保价」→ 展示 100 元方案 →「确认」→ 返回 `PP-DEMO-1001`。回复「取消」结束尚未提交的方案。 |
| 多意图查询 | 「查订单 DEMO-1002，再查物流」或「查 DEMO-1002 的订单和物流」。调试分别展示两个子请求的意图、模型与工具结果。 |
| 图谱问答 | 「打印机 A 该买哪款墨盒？」和「打印机 A 报 E03 怎么办？」。调试区可展开 `graphHits`、`hydratedArticleIds`、重排分数和证据。 |
| 独立商品品类 | 「保温杯 C 可以放进洗碗机吗？」。答复引用 `[MUG-C]` 家居用品手册。 |
| 投诉与人工 | 「我要投诉 DEMO-1002 配送延误」→ 取得 `CMP-DEMO-…`。发送「转人工」，再点「接管会话」。此后用户消息进入记录，坐席可手动回复。 |
| 反馈回流 | 坐席接管后填写可复用知识标题和正文，点「直接入库」。新会话查询对应问题，回复可引用 `FEEDBACK-…` 原文。 |

### 售后与接管边界

- Mock 规则时钟固定在 2026-11-25 09:00（北京时间）。退款计算已签收、七天内和商品配件齐全，预估金额取订单实付。保价计算下单七天内同渠道同款差价。金额以分计算。Koa 的 `GET /api/v1/orders/:id/after-sales/:kind/quote` 给出方案。
- Workflow 用 Mastra 的 suspend/resume 收集订单号和确认。确认后调用 Koa，提交时重新校验资格及金额，成功再通过 GET 核实结果。申请按「订单 + 类型」幂等，同一进程内的并发提交共享同一笔 Mock 申请。报价不可用时可回复「重试」。已确认但提交结果未知时，「重试」核实或补交同一笔。
- 进入等待人工或人工接管状态时，Web 聊天入口暂停 AI 回复和操作。已暂停的售后流程保持原状态。当前 Demo 的 Web 会话、Workflow 进度、Koa 申请及投诉记录在内存中，服务重启会重置对应数据。Qdrant 和 Neo4j 的知识独立持久化。

### 资料导入与删除

`knowledge:import` 默认导入五篇短资料和六条关系。也支持单个 JSON 对象或数组。每篇需要 `id`、`title`、`content`、`source`。短资料正文上限 1500 字符，ID 使用大写字母、数字和连字符。可附 `relations` 数组，每项包含 `id`、`subject`、`predicate`、`object` 和可选的匹配词 `terms`。导入时赋予关系原文的 `articleId`，同 ID 可覆盖和重导。

```sh
NEO4J_URL=bolt://127.0.0.1:7687 npm run knowledge:import -- --file ./新增资料.json
NEO4J_URL=bolt://127.0.0.1:7687 npm run knowledge:import -- --delete ARTICLE-ID
```

实际检索合并 Qdrant 原文和关系向量、原文关键词及 Neo4j 图命中。Neo4j 路径为实体 → 关系 → 对象 → 资料 ID。所有图命中通过 `articleId` 回查 Qdrant 原文，去重后由 ONNX 重排，最多 3 条证据发给模型。引用处理器只接受本轮证据 ID，并补上实际出处。关键词分支扫描小型 Demo 语料的 Qdrant payload。资料变更横跨两个存储，出现异常可用同一条命令重试。

## 实跑记录 · 2026-12-04

| 阶段 | 实跑通过 | 证据位置 |
|---|---|---|
| 物流 QLoRA | 实际 Mastra API 上追问、补号后执行 `lookup_logistics`、无 ETA 如实说明、Koa 停止时明确告知查询失败。关闭 MLX 配置后实际两步请求均走 Ollama。 | `mlx-missing-order.json`、`mlx-supplied-order.json`、`mlx-without-eta.json`、`mlx-unavailable.json`、`ollama-switch.json` |
| 退款、保价 | 真实对话等待确认时 Koa 查询返回 404。退款报价中断可重试。模拟 Koa 已提交但响应丢失，重试返回原记录和创建时间。重复确认返回同一申请。保价验证取消、重开、提交与核实。 | `workflow.json` |
| Neo4j 与回归 | 两个目标路径和政策关系真实命中 Neo4j，Qdrant 回查与重排通过。9 个 Agent 回归用例覆盖知识、证据不足、重排、物流及按单查询。 | `rag-summary.json` 及原始 `rag-*.json` |
| Web 与回流 | 多意图、第二品类、投诉登记与重复请求、待确认状态人工接管、人工回复、反馈入库及新会话引用、带关系资料导入和删除通过。Chrome 桌面验证真实 E03 及图命中，390px 检查接管操作与页面宽度。 | `web.json` |

报告在本机 `.local-rag/acceptance/`。其中图谱和引用的两个实测实例：

| 问题 | 实际图关系 | 最终引用 |
|---|---|---|
| 打印机 A 该买哪款墨盒？ | 打印机 A（PRINTER-A）→ 使用 → 墨盒 B（INK-B）→ `PRINTER-A` | `[PRINTER-A]` Demo 产品手册 · 耗材规格 |
| 打印机 A 报 E03 怎么办？ | E03 故障 → 排查 → 关机后检查进纸口和出纸口是否卡纸 → `PRINTER-A-E03`，另命中取出卡纸后重启步骤 | `[PRINTER-A-E03]` Demo 产品手册 · 常见故障 |

实际加载使用 **MLX-LM 0.32.2 / MLX 0.32.5**。底座是 `mlx-community/Qwen3.5-4B-MLX-4bit` 固定 revision `32f3e8ecf65426fc3306969496342d504bfa13f3`，适配器为 MLX 原生 `adapter/adapters.safetensors`（LoRA r8）。`default_model` 绑定 MLX-LM 启动参数里的底座和适配器。实际响应包含结构化 `lookup_logistics({"recordId":"DEMO-1002"})` 工具调用。底座和适配器 SHA-256 如下。

```text
5fb9acd0246866381cf8c5c354c6db1019f6498eec4ccb4f5edcc71ffeacb2db  model/model.safetensors
4aea94641a2eae161895eadc245aeb64e50c88919a7bb8377409d7bb1f87ef6f  adapter/adapters.safetensors
```

### 复跑验收

```sh
npm run check
npm test
npm run demo -- logistics
npm run logistics:acceptance
REQUIRE_NEO4J=1 npm run knowledge:acceptance
npm run workflow:acceptance
NEO4J_URL=bolt://127.0.0.1:7687 npm run web:acceptance
```

- 工作流脚本自己启动临时 Koa、HTTP 故障注入和 Web 实例，使用全新的申请记录。
- 要复跑物流工具故障，在自己启动的 Koa 终端暂停 `npm run dev`，保持 MLX 和 Studio 运行，执行 `npm run logistics:acceptance -- --failure`，随后恢复 Koa。
- Web 验收使用主 Koa 的新 Mock 实例，确保保价申请还未提交。测试生成的反馈和临时资料在结束时删除。
- Neo4j 初次拉取 `docker pull neo4j:5.26.0` 时出现 `short read … unexpected EOF`，同命令重试成功。首次容器刚启动时 Bolt 尚未就绪，等 7474 返回健康信息后导入即通过。宿主机 `java -version` 缺少 JRE，使用 Docker 镜像内运行时。
- 待验证：CUDA LLaMA-Factory / NF4 路线、其他意图的适配器泛化。跨进程与重启恢复、开放文本的任意多意图拆分、反馈驱动的再训练属于后续范围。
