# TokenFlow

**AI API 用量工作台。** 一个零依赖的 Node.js 24 反向代理，加上一块响应式用量面板：把任意 AI SDK 的 BaseURL 前面拼上 `http://localhost:8787/`，请求原样发往上游，TokenFlow 在旁边记下 token、缓存、延迟与媒体用量。

- 代理默认监听 `127.0.0.1:8787`，只对本机开放，避免携带 API Key 的流量进入局域网。
- 面板默认监听 `0.0.0.0:8788`，同一局域网里的手机、平板也能打开；如果通过隧道或反向代理映射到公网，**访问控制必须在隧道/反向代理层完成**，TokenFlow 自身没有登录系统。
- 明细保留 **24 小时**；累计账本按字符串精确累加并长期保留。
- 不保存 prompt、completion、图片/音频内容，也不保存 API Key；URL 查询串不落库。
- 无 npm 依赖、无 CDN、无外链资源，面板静态资源离线可用。需要 **Node.js 24 或更高版本**。

> TokenFlow 是观测工具，不会修改请求体，也不会替你注入或替换密钥。它只读取上游响应中已经返回的 usage 字段。

> **AI 生成声明**：本项目的代码、测试与文档主要由 AI 编程工具生成，经维护者审阅、运行与迭代。AI 生成内容可能包含错误或过时描述，投入生产使用前请自行审查，详见 [AI 生成说明](#ai-生成说明)。

---

## 目录

- [它解决什么问题](#它解决什么问题)
- [24 小时明细与长期累计](#24-小时明细与长期累计)
- [隐私边界](#隐私边界)
- [Windows 快速开始](#windows-快速开始)
- [客户端如何接入](#客户端如何接入)
- [支持的用量解析](#支持的用量解析)
- [面板指标与操作](#面板指标与操作)
- [配置项](#配置项)
- [安全建议](#安全建议)
- [数据、备份与重置](#数据备份与重置)
- [Windows 开机自启](#windows-开机自启)
- [HTTP API](#http-api)
- [故障排查](#故障排查)
- [项目结构](#项目结构)
- [已知限制](#已知限制)
- [AI 生成说明](#ai-生成说明)
- [许可证](#许可证)

---

## 它解决什么问题

AI API 的账单通常要等到月底才能看见，而缓存命中、推理 token、图片张数、音频时长这些细节，往往分散在不同厂商的响应结构里。TokenFlow 把这些问题收敛到一处：

1. **按 URL 前缀转发。** 客户端访问 `http://localhost:8787/https://api.openai.com/v1/...`，TokenFlow 把后半段当作真实上游地址转发。
2. **从响应中提取 usage。** 支持 OpenAI、Anthropic、Gemini/Vertex、DeepSeek、Cohere、Bedrock、Ollama、llama.cpp/vLLM、Jina/Voyage 等常见字段，也覆盖流式 SSE 与 NDJSON。
3. **在本地归档。** 每次调用写入 SQLite；24 小时内可查明细，累计账本永久保留并按十进制字符串精确累加。
4. **在面板中阅读。** 输入、输出、缓存读取、缓存写入、缓存命中率、请求数、延迟、媒体用量，以及页面访问次数。

它适合个人开发者和小团队在开发机、内网工作站上做成本观测。它不是计费系统，也不替代厂商账单。

---

## 24 小时明细与长期累计

TokenFlow 有意区分两个时间尺度：

| 数据 | 保存位置 | 保留时间 | 用途 |
| --- | --- | --- | --- |
| 请求明细 | `usage_records` 表 | 最近 **24 小时**，每 5 分钟清理一次 | 请求表格、搜索、24 小时图表 |
| 每日汇总 | `daily_stats` 表 | **永久**，不随明细清理 | 按日统计、历史归档；所有累计字段也用十进制字符串 |
| 累计账本 | `lifetime_stats` 表 | **永久**，每次请求以字符串竖式进位累加 | 全时段累计 token / 请求 / 媒体总量 |
| 页面访问 | `web_visits` 表 | 永久保存原始访问；面板同时显示近 24 小时与累计 | 区分“有人看面板”和“有 API 调用” |

因此：

- 24 小时窗口之外的单条请求会消失，但它对当日累计的贡献已经写入 `daily_stats` 与 `lifetime_stats`，不会丢。
- “累计档案”中的数字不会因为 24 小时清理而回退。
- `daily_stats` 与 `lifetime_stats` 的累计整数一律以十进制字符串保存，避免超过 `Number.MAX_SAFE_INTEGER` 后丢精度；24 小时窗口仍使用普通数字（极端超过 2⁵³ 时不保证逐位精确，但不影响永久累计账本）。
- 累计加法不是 `Number` 相加，而是按 9 位一段做带进位的竖式加法（等价于小学竖式，只是每列 9 位），因此 `daily_stats` 和 `lifetime_stats` 都可以精确累计到极大的 token 数。
- `RETENTION_HOURS` 固定为 24，**不能**通过环境变量改长。需要更长的逐条记录，请自行在 24 小时内接入外部归档。

小时图表固定返回 24 个桶，按本机时区对齐到整点。日汇总的 `day` 标签按写入时的本地日期保留；小时图表则会在查询时按当前本地时区重新分桶。跨时区或修改系统时区后，两者的表现可能不同。

---

## 隐私边界

TokenFlow 的目标是“看见用量，不看见内容”。

**不会持久化：**

- 请求体与响应体（prompt、completion、messages、图片 base64、音频字节等）。
- `Authorization`、`x-api-key`、`x-goog-api-key`、Cookie 等凭据或请求头。
- 完整 URL 的查询串。
- 任何 API Key。

**会写入 SQLite 的元数据：**

- 时间、提供商、模型名、HTTP 方法、上游主机、路径（不含查询串）。
- 状态码、是否流式、耗时、首字节时间、响应字节数。
- 归一化后的 token / 缓存 / 推理计数，以及图片张数、音频毫秒、视频毫秒、字符数。
- 客户端 IP、User-Agent、请求 ID（用于对应一次调用）。
- 无法识别 usage 时的 `usageNote`，以及错误摘要。
- 面板访问的时间、IP、User-Agent；仅用于访问计数，不在 API 中展示访问明细。

**关于查询串：** 查询串不会被当作字段写入数据库，也不会出现在面板或正常的代理访问日志里；但它会照常转发给上游。像 Gemini 的 `?key=...`、Azure 的 `?api-version=...` 都能工作，只是上游仍然会看到这个参数。如果你的密钥只放在查询串里，请自行评估上游与中间网络的可信度。

TokenFlow 自身不发送遥测，不访问任何外部服务；面板 HTML/CSS/JS 全部来自本地 `public/`。

**聊天页的唯一例外：** `/chat` 页面的对话内容默认只存在浏览器本地。只有当你显式点击"上传云端"时，这段对话（含每条消息的 token 用量）才会写入服务端 SQLite 的 `chat_records` 表——这是 TokenFlow 唯一保存对话内容的地方，带 10 分钟–7 天的到期时间，到期即删，且凭 16 位标识符即可读取。不想要这个能力，不上传即可。

---

## Windows 快速开始

### 获取代码

```bat
git clone https://github.com/LinlinMou/tokenflow.git
cd tokenflow
```

没有 git 时，也可以在仓库页面点击 **Code → Download ZIP** 下载后解压。项目没有任何第三方依赖，无需联网安装。

### 前置条件

- Windows 10/11。
- **Node.js 24 或更高版本**。在终端确认：

```bat
node -v
```

应输出 `v24.x.x` 或更高。建议使用官方安装包或 `winget install OpenJS.NodeJS.LTS`（以实际提供的版本为准）。

- **不需要** `npm install`。项目没有第三方依赖，SQLite 使用 Node 内置的 `node:sqlite`。

### 方式 A：前台启动（推荐日常使用）

双击项目根目录的 `start.cmd`，或在终端执行（以下命令均在项目根目录执行）：

```bat
start.cmd
```

脚本会：

1. 切换到项目目录，切到 UTF-8 代码页。
2. 检查 `node` 是否存在，以及主版本是否至少为 24。
3. 前台运行 `node src/server.js`。
4. 服务退出后保留窗口，方便查看错误。

看到类似输出即表示启动成功：

```text
  TOKENFLOW  ·  AI API 流水记录
  ─────────────────────────────────────────────
  代理入口   http://localhost:8787/
  用量面板   http://localhost:8788/
  监听地址   代理 127.0.0.1:8787 · 面板 0.0.0.0:8788
  明细保留   24 小时（累计账本长期保留）
  数据库     .\data\tokenflow.db
```

打开 **<http://localhost:8788/>** 查看面板。停止服务时在该窗口按 `Ctrl+C`；Node 会收到 `SIGINT`，关闭数据库连接后退出。

### 方式 B：后台隐藏启动

双击 `start-hidden.vbs`。它会在后台执行：

```bat
cmd /c node .\src\server.js >> .\data\tokenflow.log 2>&1
```

没有控制台窗口，日志追加到 `data\tokenflow.log`。适合配合开机自启，或不想保留终端窗口时使用。

停止时双击 `stop.cmd`（见下文）。由于没有窗口可按 `Ctrl+C`，`stop.cmd` 会定位由本项目启动、监听 `8787` / `8788` 的 Node 进程并结束它们；其他程序会跳过。

### 方式 C：手动运行

以下命令均在项目根目录执行：

```bat
node .\src\server.js
```

这是最透明的方式，适合排障。也可以在 PowerShell 中运行：

```powershell
node .\src\server.js
```

### 方式 D：双击打开面板

直接访问 <http://localhost:8788/>，或把该地址保存为浏览器书签。需要常驻时使用上面的隐藏启动方式。

### 停止服务

```bat
stop.cmd
```

它会用 `Get-NetTCPConnection` 查找只监听在 8787 或 8788 上的进程，再检查命令行是否包含 `TokenFlow` 或 `src\server.js`；匹配才结束，其他监听者会显示“skipped”。没有可停止的进程时安全退出，不会询问确认。

> 如果控制台窗口还在，优先按 `Ctrl+C`，这是优雅关闭路径。`stop.cmd` 是隐藏启动或窗口丢失时的兜底方式；它会强制结束进程，SQLite 的 WAL 机制通常可以恢复，但仍建议优先优雅停止。

### 首次启动会做什么

- 自动创建 `data\` 目录与 SQLite 数据库。
- 初始化表结构，并执行一次 WAL checkpoint。
- 每 5 分钟清理超过 24 小时的明细。
- 如果端口被占用，会打印具体错误并以状态码 1 退出，不会带着半启动状态继续运行。

---

## 客户端如何接入

### 核心规则：URL 前缀网关，不是路径重写

在完整上游 URL 前面加上 **`http://localhost:8787/`**：

```text
http://localhost:8787/ + https://api.openai.com/v1/chat/completions
= http://localhost:8787/https://api.openai.com/v1/chat/completions
```

TokenFlow 会转发到：

```text
https://api.openai.com/v1/chat/completions
```

它不是这样工作的：

- 不会把 `/openai` 映射成 `api.openai.com`。
- 不会自动补 `/v1`。
- 不会改写路径、方法、请求体或认证头。
- 上游路径和查询串按原样转发；`x-tokenflow-*` 控制头会在转发前移除。

所以，**SDK 的 BaseURL 应该包含“代理前缀 + 完整上游 BaseURL”**。下面所有例子都遵循这个规则。

### 协议转发（OCC / ORS / AMS / GGC）

需要把客户端使用的协议转换为另一种上游协议时，在目标 BaseURL 前加协议代号：

| 前缀 | 上游协议 |
| --- | --- |
| `/occ/` | OpenAI Chat Completions |
| `/ors/` | OpenAI Responses |
| `/ams/` | Anthropic Messages |
| `/ggc/` | Google Gemini `generateContent` |

客户端仍使用自己协议的 SDK/BaseURL；TokenFlow 根据追加的 `/v1/chat/completions`、`/v1/responses` 或 `/v1/messages` 识别客户端协议，再改写到前缀指定的上游端点。例如，OpenAI Chat 客户端请求 Anthropic Messages：

```text
客户端 BaseURL: http://localhost:8787/ams/https://api.anthropic.com/v1
客户端追加:     /v1/chat/completions
实际请求:       http://localhost:8787/ams/https://api.anthropic.com/v1/v1/chat/completions
上游请求:       https://api.anthropic.com/v1/messages
```

重复的 `/v1` 会在操作端点之前折叠，原 BaseURL 中的其他服务前缀和查询参数会保留。反向也可用，例如 `/occ/https://api.openai.com/v1` 可接收 Anthropic Messages、Responses 或 Gemini 客户端请求，并转换为 Chat Completions。GGC 目标从请求体的 `model` 字段读取模型名，并自动生成 `:generateContent` / `:streamGenerateContent` 路径；客户端 API Key 的 Bearer 头也会映射为 Anthropic/Gemini 对应密钥头。

JSON 请求体中的消息、工具调用、常见图片内容、token 上限、stream 标记以及 reasoning/thinking 内容会按目标协议映射；未知字段会尽量保留。协议适配请求体最多 32 MiB，超出会明确返回 413，而不会把错误协议的 body 静默发给上游。协议桥接主要覆盖文本对话、工具调用和常见图片，不等同于各厂商全部 API 的完整实现；音频、视频、文件等专有功能仍建议使用同协议透传。

浏览器里的本地 Web 应用也可以直接调用代理：TokenFlow 会处理 `OPTIONS` 预检并返回 CORS 头，但只信任来自 loopback（`localhost` / `127.0.0.1` / `::1`）的 Origin；其他网站会被 403 拒绝，浏览器直接导航到上游地址也会被拒绝。仍不要把长期 API Key 嵌进前端代码；浏览器场景应使用你自己的后端或短期令牌。

### OpenAI SDK / 任意 OpenAI 兼容客户端

```js
import OpenAI from 'openai';

const client = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
  baseURL: 'http://localhost:8787/https://api.openai.com/v1',
});

const response = await client.chat.completions.create({
  model: 'gpt-4.1-mini',
  messages: [{ role: 'user', content: '用一句话解释缓存命中。' }],
});
```

SDK 会在 baseURL 后追加 `/chat/completions`，最终请求：

```text
http://localhost:8787/https://api.openai.com/v1/chat/completions
```

OpenAI 兼容的第三方服务同理，只需替换后半段，例如：

```js
baseURL: 'http://localhost:8787/https://api.deepseek.com/v1'
```

### Anthropic SDK

```js
import Anthropic from '@anthropic-ai/sdk';

const client = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
  baseURL: 'http://localhost:8787/https://api.anthropic.com/v1',
});

const message = await client.messages.create({
  model: 'claude-sonnet-4-5',
  max_tokens: 512,
  messages: [{ role: 'user', content: '解释一下 prompt caching。' }],
});
```

Anthropic 的 `cache_creation_input_tokens` 与 `cache_read_input_tokens` 会单独记录，并计入总输入；面板里的缓存命中率不会把这两部分重复相加。

### Gemini / Vertex AI

Python 的 `google-genai` 可以通过 `http_options.base_url` 指向代理：

```python
import os
from google import genai
from google.genai import types

client = genai.Client(
    api_key=os.environ["GEMINI_API_KEY"],
    http_options=types.HttpOptions(
        base_url="http://localhost:8787/https://generativelanguage.googleapis.com",
    ),
)

response = client.models.generate_content(
    model="gemini-2.5-flash",
    contents="用一句话解释 usageMetadata。",
)
```

如果使用 Vertex AI 的区域端点，把后半段换成对应主机，例如：

```text
http://localhost:8787/https://us-central1-aiplatform.googleapis.com
```

使用 Vertex AI 时，SDK 还需要按官方要求设置 `vertexai=True`、`project` 与 `location`；TokenFlow 只负责转发，不会替这些参数做转换。

使用 REST 或 curl 时，查询串会被转发，但不会落库：

```bash
curl "http://localhost:8787/https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=$GEMINI_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"contents":[{"parts":[{"text":"用一句话解释 usageMetadata。"}]}]}'
```

### Ollama（本地模型）

Ollama 原生接口：

```bash
curl http://localhost:8787/http://localhost:11434/api/generate \
  -H "Content-Type: application/json" \
  -d '{"model":"qwen3:8b","prompt":"用一句话解释 KV cache。","stream":false}'
```

Ollama 的 OpenAI 兼容接口：

```js
const client = new OpenAI({
  apiKey: 'ollama', // Ollama 不校验，但 SDK 需要一个非空值
  baseURL: 'http://localhost:8787/http://localhost:11434/v1',
});
```

TokenFlow 会从 `prompt_eval_count` / `eval_count` 读取输入输出；目标主机是 `localhost:11434` 时会自动标记为 `Ollama`。

### 图片生成

以 OpenAI Images 为例：

```bash
curl -X POST "http://localhost:8787/https://api.openai.com/v1/images/generations" \
  -H "Authorization: Bearer $OPENAI_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-image-1","prompt":"黄昏时分的山间观测站","size":"1024x1024","n":1}'
```

- 如果响应里有 `data[]`、`images[]`、`artifacts[]`、Gemini 的 `candidates[].content.parts[]` 等图片对象，TokenFlow 会统计返回的图片张数。
- 如果上游直接返回 `image/*` 二进制，TokenFlow 会计为 1 张图片。
- 图片接口通常不返回 token usage；此时 token 列可能为 0，但媒体用量仍然有值。

### 音频转写

```bash
curl -X POST "http://localhost:8787/https://api.openai.com/v1/audio/transcriptions" \
  -H "Authorization: Bearer $OPENAI_API_KEY" \
  -F "file=@meeting.mp3" \
  -F "model=whisper-1" \
  -F "response_format=verbose_json"
```

- 从 `usage.seconds`、`duration`、`duration_ms` 等字段读取音频时长；有字符计数时也会记录字符数。
- 大于 `MAX_BODY_BYTES`（默认 8 MiB）的上传不会被整体缓冲，而是边读边转发；TokenFlow 只嗅探前 64 KiB 用于识别 `model` / `stream`。usage 仍从响应中解析。
- 二进制音频响应没有 JSON usage 时，会记录 `usageNote`，但请求仍会完整转发。

### Rerank / Embedding

Jina Rerank（返回 `usage.total_tokens`）：

```bash
curl -X POST "http://localhost:8787/https://api.jina.ai/v1/rerank" \
  -H "Authorization: Bearer $JINA_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"jina-reranker-v2-base-multilingual","query":"本地用量观测","documents":["TokenFlow 是反向代理","今天天气不错","缓存命中率很重要"],"top_n":2}'
```

OpenAI Embeddings：

```bash
curl -X POST "http://localhost:8787/https://api.openai.com/v1/embeddings" \
  -H "Authorization: Bearer $OPENAI_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"text-embedding-3-small","input":["第一段文本","第二段文本"]}'
```

只返回 `total_tokens` 而没有输入/输出拆分的接口，TokenFlow 会把总量计入输入，输出为 0。Voyage、Jina 等 rerank/embedding 服务同理。

### 原始 curl 示例

先确认代理与上游连通：

```bash
curl http://localhost:8787/https://api.openai.com/v1/models \
  -H "Authorization: Bearer $OPENAI_API_KEY"
```

带流式与 usage 的 Chat Completions：

```bash
curl -N http://localhost:8787/https://api.openai.com/v1/chat/completions \
  -H "Authorization: Bearer $OPENAI_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-4.1-mini",
    "stream": true,
    "stream_options": { "include_usage": true },
    "messages": [{ "role": "user", "content": "用一句话解释 TokenFlow。" }]
  }'
```

PowerShell 中 `curl` 可能是 `Invoke-WebRequest` 的别名，建议写 `curl.exe`；JSON 引号需按 PowerShell 规则转义。

### URL 编码与查询串

路径中的目标 URL 也可以整体百分号编码：

```text
http://localhost:8787/https%3A%2F%2Fapi.openai.com%2Fv1%2Fmodels
```

代理会解码一次。如果路径里的 `%` 编码无效，会返回 400。某些 HTTP 客户端会规范化路径里的 `//` 或拒绝带 `https://` 的 baseURL，这时可以用请求头指定上游：

```bash
# 路径只写上游路径，主机由头指定
curl http://localhost:8787/v1/models \
  -H "x-tokenflow-upstream: https://api.openai.com" \
  -H "Authorization: Bearer $OPENAI_API_KEY"

# 头里直接给出完整目标（优先级最高）
curl http://localhost:8787/any/local/path \
  -H "x-tokenflow-target: https://api.openai.com/v1/models" \
  -H "Authorization: Bearer $OPENAI_API_KEY"
```

或者设置 `DEFAULT_UPSTREAM`，让只写 `/v1/...` 的客户端也有默认上游：

```env
DEFAULT_UPSTREAM=https://api.openai.com
```

此时 `http://localhost:8787/v1/models` 等价于 `http://localhost:8787/https://api.openai.com/v1/models`。

查询串处理：

- `http://localhost:8787/https://api.openai.com/v1/models?limit=10` 会把 `?limit=10` 转发给上游。
- 查询串不会作为字段写进数据库、面板或正常的代理访问日志。
- 如果目标 URL 本身已经包含 `?`，代理不会重复追加。

---

## 支持的用量解析

TokenFlow 归一化为以下核心字段：

| 字段 | 含义 |
| --- | --- |
| `input` | **总输入**，包含缓存读取与缓存写入部分 |
| `output` | 输出 token，包含厂商计入输出的 thinking/reasoning token |
| `cacheRead` | 缓存命中/读取的输入 token（可能是 `input` 的子集） |
| `cacheWrite` | 缓存创建/写入 token（属于输入） |
| `reasoning` | 推理 token 元数据，通常已包含在 `output` 中，不重复相加 |
| `total` | `input + output` |

缓存命中率统一为：

```text
cacheRead / input        （input > 0 时；否则为 0）
```

### 缓存 token 的口径：子集还是并列

不同提供商对"缓存 token"的计数逻辑截然不同，TokenFlow 按各字段家族的官方口径归一化，核心口诀是：**先判断缓存字段是"子集"还是"并列"，再决定是相减还是相加。**

- **子集式（OpenAI / DeepSeek / Gemini）。** `prompt_tokens` 已包含缓存 token（`prompt_tokens = 非缓存输入 + cached_tokens`）。`input` 直接取该总量，**绝不把 `cached_tokens` 再加一遍**，否则输入会翻倍。按全价计费的非缓存输入可由 `input - cacheRead` 得出。
- **并列式（Anthropic / Bedrock）。** `input_tokens` 不含任何缓存，缓存读/写是独立加项：`input = input_tokens + cache_creation_input_tokens + cache_read_input_tokens`。Bedrock Converse 的 `inputTokens` 同理——AWS 官方文档明确其只含非缓存部分，总输入 = `inputTokens + cacheReadInputTokens + cacheWriteInputTokens`。
- **防重复相加。** 若同一份 usage 同时出现 `prompt_tokens` 家族总量与 Anthropic/Bedrock 风格的缓存加项（网关做 OpenAI→Anthropic 格式转换时常见），一律按子集处理，不把缓存加项再加到总量上。
- **优先信任 `total_tokens`。** 上游返回了 `total_tokens` 时，用它仲裁：若"相加读法"与 total 矛盾、而"子集读法"恰好与 total 吻合，则说明缓存已含在基数里，不再相加；若 total 证实了相加读法（如 Bedrock Converse 的 `totalTokens`），则保持相加。没有 total 的载荷按各家族默认口径处理。

> 典型案例：New API 旧版在把 OpenAI 格式响应转换为 Anthropic `/v1/messages` 格式时，未从 `prompt_tokens` 中扣除缓存部分就赋给 `input_tokens`，随后又单独带上 `cache_read_input_tokens`，导致输入统计翻倍（已由官方 PR #5850 修复）。TokenFlow 的口径规则可以拦住"混合词汇"与"total 矛盾"两种形态；但若转换后的响应只输出 Anthropic 字段且不含 `total_tokens`，双倍统计无法从字段上自动区分，请以升级网关为根本解法。

### 已知字段

| 上游 / 接口 | 读取的字段 | 备注 |
| --- | --- | --- |
| OpenAI Chat Completions | `prompt_tokens`、`completion_tokens`、`prompt_tokens_details.cached_tokens` | 流式需 `stream_options.include_usage: true` 才有最终 usage |
| OpenAI Responses | `input_tokens`、`output_tokens`、`input_tokens_details.cached_tokens` | 支持 `response.completed.response.usage` |
| OpenAI Embeddings | `usage.prompt_tokens`、`total_tokens` | 计入输入 |
| OpenAI Images | 返回的图片对象 / `image/*` 响应 | 统计图片张数；token usage 有则一并记录 |
| Anthropic Messages | `input_tokens`、`output_tokens`、`cache_creation_input_tokens`、`cache_read_input_tokens` | 缓存 token 是独立加项，会计入总输入；支持 5m/1h 缓存拆分字段 |
| Gemini / Vertex | `usageMetadata.promptTokenCount`、`candidatesTokenCount`、`cachedContentTokenCount`、`thoughtsTokenCount`、`totalTokenCount` | `cachedContentTokenCount` 是 prompt 的子集，不重复加；输出含 thoughts |
| DeepSeek | `prompt_cache_hit_tokens`、`prompt_cache_miss_tokens`、`prompt_tokens`、`completion_tokens` | 缓存命中作为 cacheRead 子集 |
| Cohere | `tokens.input_tokens`、`tokens.output_tokens`，并参考 `billed_units` | 优先使用真实 token 计数，避免把计费单位当 token |
| Amazon Bedrock | `inputTokens`、`outputTokens`、`cacheReadInputTokens`、`cacheWriteInputTokens`（含 `inputTokenCount` 等 `*TokenCount` 调用指标变体） | JSON 响应；二进制 event stream 不解析，缓存字段为加项，`totalTokens` 用于佐证相加口径 |
| Ollama | `prompt_eval_count`、`eval_count` | 原生接口与兼容接口均可 |
| llama.cpp / vLLM | `tokens_evaluated` / `tokens_predicted`，或 `prompt_n` / `predicted_n` | 本地推理常见命名 |
| Jina / Voyage rerank | `usage.total_tokens` | 无输入/输出拆分时计入输入 |
| 音频 | `usage.seconds`、`duration`、`duration_ms`、`durationSeconds`、`characters` 等 | 时长与字符数分别记录，同一响应取最大值避免重复 |
| 视频 | 视频对象的 `duration`、`duration_seconds`、`seconds` | 只有上游返回时长时才记录 |
| 图片 | `data`、`images`、`artifacts`、`output`、`candidates` 等 | 统计实际返回的张数，不按请求参数 `n` 猜 |
| 流式响应 | SSE `data:`、NDJSON 行 | 逐个 usage 块按字段取最大值合并；不会把重复的累积块求和 |

### 识别不到 usage 时

TokenFlow **不会因为识别不到 usage 而拒绝或改写请求**。上游响应仍会完整转发给客户端；同时调用记录会：

- 保留状态码、耗时、字节数、模型、提供商等元数据；
- 将 `usageFound` 设为 `false`，token 数字为 0；
- 在 `usageNote` 中写明原因，例如：
  - `未识别到 usage，已原样转发`
  - `二进制图片响应，未返回 usage`
  - `二进制音频响应，未返回 usage`
  - `二进制视频响应，未返回 usage`

如果响应只有图片、音频、视频或字符计数，记录仍会保留这些媒体字段，但 `usageFound` 保持 `false`，因为不存在 token usage。

`usageNote` 会出现在 24 小时明细 API 的 `usageNote` 字段，也会在控制台日志中以警告形式出现。零 token 请求不会进入 WebUI 调用日志。这通常意味着：

- 该接口本来就不返回 usage（例如部分图片/音频接口）；
- 流式响应没有请求 usage（OpenAI Chat 常见）；
- 上游错误响应没有 usage；
- 该厂商使用了 TokenFlow 尚未识别的字段名。

---

## 面板指标与操作

打开 <http://localhost:8788/>（或你的隧道地址）。面板是单页应用，数据来自 TokenFlow API 与 SSE，不依赖外部资源。

### 24 小时概览

- **输入 token**：总输入，包含缓存读取与缓存写入。
- **输出 token**：模型输出。
- **缓存读取**：缓存命中/读取的输入 token。
- **缓存命中率**：`cacheRead / input`。
- **请求数**：24 小时内的代理请求总数，包括错误请求；卡片同时给出错误数与平均/P95 延迟。
- **延迟**：流式请求的延迟包含到响应结束的时间，首字节时间单独入库。

`/api/overview` 还返回 `cacheWrite`、`reasoning`，以及 `images`、`audioMs`、`videoMs`、`characters`（无媒体活动时为 0）；`/api/requests` 同样保留这些字段。面板主卡片聚焦 token、缓存读取、命中率、请求与延迟。

当 24 小时内出现任何媒体产出时，概览下方会展开一条**媒体用量**条带，显示图片产出（张）、音频时长、视频时长与字符数；全部为 0 时该条带完全不占版面。时长按 `mm:ss` 或 `1h 02m` 格式化。

24 小时图表按本机时区的整点分桶，固定 24 个桶。为了不重复计算，图表把缓存读取从输入中单列，显示为“输入（缓存外）+ 缓存读取 + 输出”的堆叠；概览卡片里的“输入”仍是总输入。

### 累计档案

来自 `lifetime_stats` 的长期汇总，不受 24 小时清理影响：

- 累计 Token 总量、累计请求数与错误数、累计缓存命中率；
- **页面访问**：近 24 小时与累计访问次数，和 API 请求数分开统计；
- 累计媒体计数与 cacheWrite 同样用字符串精确累计，可通过 `/api/overview` 的 `totals` 读取。
- `/api/overview.totals` 的整数计数均是十进制字符串（如 `"18000000000000043"`），只有 `cacheRatio` 是 0–1 的数字。

### 提供商与模型

- 提供商按 24 小时 token 总量排序，显示请求数、输入/输出/缓存与占比；token 消耗为 0 的项不会显示。
- 模型榜按 `提供商 + 模型` 分组；同一个模型跨不同提供商会分别统计。
- 提供商直接使用上游 BaseURL 的主机名（含非默认端口），例如 `api.openai.com`、`token.sensenova.cn`、`127.0.0.1:11434`；不再根据 `model` ID 猜测供应商。

### 24 小时请求明细

表格显示时间、提供商/模型、端点（方法、主机、路径）、输入、输出、缓存读取、总量、延迟与状态。错误摘要会在状态列中提示。

`usageNote`（例如上游未返回 usage）显示为状态旁的**琥珀色感叹号**，点击可查看原文；它与 HTTP 状态无关，绝不被渲染成 4xx/5xx 那样的失败。首字节时间、响应字节数、图片张数、音频/视频时长、字符数等更细的字段可在 `/api/requests` 中读取。

操作：

- **搜索**：匹配提供商、模型、主机、路径；不搜索查询串，因为查询串根本不入库。
- **状态筛选**：全部 / 成功（`< 400`）/ 错误（`>= 400`）。
- **分页**：API 默认每页 20 条，最大 2000 条；WebUI 在前端按每页 5 条分页，提供商、热门模型、调用日志均可跳页。

### 媒体记账页（/media）

主界面下方（提供商/模型榜与请求日志之间）有一张**媒体记账**入口卡片，整张卡片可点击直达；页面读取 `GET /api/media`，与主界面同一套样式与主题：

- **24 小时媒体卡片**：图片产出（张）、音频时长、视频时长、字符数，以及带媒体产出的请求数及其占全部请求的比例；每张卡片标注该维度出现的小时段数。
- **累计媒体账本**：来自 `lifetime_stats` 的长期累计，整数为十进制字符串，不受 24 小时清理影响。
- **24 小时媒体节律**：按小时柱形展示媒体请求数，悬停查看该小时的图片/音频/视频/字符构成。
- **媒体来源分布**：按媒体请求数排序的提供商榜，附产出构成摘要。
- **每日媒体账本**：来自 `daily_stats` 的按日归档，最近 30 天、新账在上；只列出当天确有媒体产出的日子，长期保留。
- **媒体请求明细**：24 小时内带媒体产出的请求逐条列出，媒体产出以彩色标签区分类型；`usageNote` 同样显示为琥珀色感叹号。
- 页面底部有一张**用量总览**返回卡片，整卡可点击回到主界面；实时刷新与主界面共用同一条 SSE 事件流。

### 实时刷新

面板通过 `GET /api/events` 建立 SSE 连接，收到事件后按类型防抖刷新：

- 有新请求入库时收到 `kind: "usage"`，刷新概览与请求日志；
- 有页面访问时收到 `kind: "visit"`，刷新概览中的访问计数；
- 每 25 秒发送一次心跳注释，避免中间设备断开空闲连接；
- 页面隐藏时暂停数据请求，回到前台后立即补一次刷新；
- SSE 断开时前端自动重连，并临时降级为 9 秒轮询兜底；
- 连接中断时面板会提示，并保留上次数据。

9 秒轮询仅作为 SSE 不可用时的兜底，正常 SSE 连接期间不会再定时轮询。

### 刷新动效

数据刷新带轻量动效，全部用 Web Animations API / rAF 实现，零依赖、无构建：

- **数字滚动**：总 Token、五张指标卡、累计档案与页面访问的数值从上一个值滚动到新值（easeOut 640ms）；累计 Token 是十进制字符串，最后一帧始终以精确文本渲染，不丢精度；
- **潮汐波入**：主图 24 根柱从**最左**（最早一小时）开始逐根立起，波峰向右扫过；"小时流量"迷你曲线默认完整显示，入场时曲线像**卷轴一样从左到右描出**（stroke 滚入），峰值数值随曲线一起滚动。**入场动画只在首次进入站点时播放一次**，之后的刷新直接原地更新数据（柱体按上次高度平滑变形）；
- **刷新过渡**：之后每次刷新不再重播入场，柱体按上次高度平滑变形，迷你曲线仅在形状变化时重新描入；
- 以上动效全部遵循系统"减弱动态效果"（`prefers-reduced-motion`）设置，开启后直接呈现最终数值与终态图表。


---

## AI 聊天页（/chat）

面板页尾跳转卡进入 `http://localhost:8788/chat/`——按 chat.deepseek.com 的界面与交互复刻的对话页（界面文案经其官方前端 bundle 逐一核对）：

- **首次进入弹出连接设置**：填 BaseURL 与 API Key、选协议（OpenAI 兼容 / Anthropic / Gemini），一键拉取模型列表并标注**最大上下文长度**与**多模态能力**（识图、音频）。顶栏 ☀/🌙 一键切换深浅色，与主站同一开关、跨标签页实时同步。
- **侧栏**：开启新对话、**搜索对话内容**、按 今天/昨天/7 天内/30 天内/更早 分组、悬停 **重命名**、删除需**二次确认**（点 ✕ → 红色「确认删除」→ 再点）。
- **流式对话**：Markdown 实时渲染（标题/列表/引用/代码块带语言标签与"复制"），思考型模型的**思考过程**像 DeepThink 一样先展开流式显示、出答案后自动折叠为"已深度思考（用时 X 秒）"，点击可展开。
- **每条回复下方有操作行**：复制、重新生成、继续生成、更加简洁、更加详细、👍/👎，以及 TokenFlow 特有的**用量徽章**（点开单条明细弹窗；顶栏"用量"看整段对话总量，含被重新生成/编辑替换掉的轮次）。
- **修改重发**：点击已发送的消息（或悬停"修改"）→ 气泡原地变成输入框 → 发送后其后的回复重新生成分支，原分支的消耗保留在用量统计里。长消息自动折叠（展开消息/收起消息）。
- **聊天记录存本地**：上限 50 段；**云端备份（可选）**：生成 16 位标识符、凭标识符跨设备加载、可更新内容与到期时间，本机留有标识符历史；保存时长 10 分钟–7 天，到期由服务端清理。
- **响应式 + 动效**：桌面侧栏/手机抽屉、消息入场、思考微光、发送键 ⇄ 停止键形变等动效均遵循 `prefers-reduced-motion`。登录/账号类功能不做；附件上传（仅识别文字）与语音朗读为后续占位。

聊天页是**纯浏览器客户端**：模型调用由浏览器直连你填写的 BaseURL，不经过 TokenFlow 服务端、**不计入用量面板**，即使 8787 / 8788 服务不可用，已打开的页面仍可继续对话。直连要求上游允许跨域（CORS）；Anthropic 已自动带上浏览器直连头。配置、对话与角色卡保存在 localStorage，只有显式"上传云端"才会访问 `/api/chat/sync`（独立限流 `CHAT_SYNC_PER_MIN`，默认 20/分钟，并拒绝跨站请求）。

---

## 8787 本机管理页

直接打开 `http://localhost:8787/`（路径上不附加任何上游 URL）即可进入代理管理页。它只接受**本机回环 peer + 回环 Host + 同源请求**，无需密码，也不会对局域网或公网开放；带 `x-tokenflow-upstream` / `x-tokenflow-target` 的请求仍按普通代理请求处理。

- **请求头覆盖**：可覆盖 `User-Agent`，或添加任意上游请求头；值为空表示删除该头。`host`、`content-length`、`connection`、`transfer-encoding`、`cookie`、`accept-encoding` 与 `x-tokenflow-*` 由代理控制，不允许覆盖。网关如果要求专用用量请求头，直接在这里添加即可。
- **用量捕获**：默认对 OpenAI 兼容的流式 `/chat/completions` 请求自动补上请求体字段 `stream_options.include_usage`（这是 OpenAI 的请求体字段，不是请求头）。如果客户端自己没要求 usage，代理仍会解析这个额外事件写入账本，但**不会把 usage-only SSE 事件回传给客户端**；客户端显式要求 `include_usage: true` 时则原样保留。
- **错误自动重试**：上游出现临时错误时会自动重试，默认首次失败后再试 5 次；可在页面上按状态码配置重试白名单与每类错误的重试策略（次数、时长、间隔），见下。
- 配置保存在 SQLite `meta` 表，保存后立即生效，无需重启。

### 错误自动重试

管理页的“错误自动重试”区可以整体关闭重试、调整全局参数，并按状态码逐条配置重试策略（页面按秒/毫秒填写，配置接口统一按毫秒读写）：

| 字段 | 范围 | 默认 | 说明 |
| --- | --- | --- | --- |
| `retryEnabled` | 开 / 关 | 开 | 是否启用自动重试。 |
| `retryRules` | 规则列表 | `408,425,429,500-599,!501` 一条 | 重试白名单：未命中任何规则的状态码不会重试。规则按从上到下的顺序匹配，先命中先用。 |
| `retryMaxRetries` | `-1` 或 0–10 | `5` | 全局默认的追加重试次数，最多共 6 次尝试；规则未单独填次数时使用；`-1` 表示不限次数。 |
| `retryTotalTimeoutMs` | `-1` 或 5000–3600000 | `300000`（300 秒） | 总重试预算，从首次尝试开始计，包含所有等待时间；**任何规则自己的时长上限都不能超过它**；`-1` 表示不限总时长。 |
| `retryAttemptTimeoutMs` | `-1` 或 5000–600000 | `60000`（60 秒） | 单次尝试超时，只覆盖连接与等待响应头；`-1` 表示不限单次时长；流式正文继续受 `STREAM_IDLE_TIMEOUT_MS` 空闲看门狗约束。 |

每条状态码规则（`retryRules[]`，最多 32 条）可以单独覆盖以下部分，留空即继承全局：

| 字段 | 范围 | 说明 |
| --- | --- | --- |
| `statuses` | 状态码 / 区间列表 | 例如 `503`、`500-599`、`408,425,429,500-599,!501`。`!` 表示从该规则中排除；只写排除项时从默认白名单里扣除（如 `!503`）；`499` 永远不可重试。 |
| `maxRetries` | 留空 / `-1` / 0–10 | 该规则自己的最多重试次数；`-1` 不限。每个请求按规则分别计数。 |
| `maxElapsedMs` | 留空 / `-1` / 5000–3600000 | 该规则自己的最长重试时长（从首次尝试开始计），用来决定是否再发起下一次重试；会被全局总预算截短，不会反过来突破总预算；已经发出的单次尝试仍受单次尝试超时约束。 |
| `delayExpr` | 最长 128 字符 | 间隔表达式，单位毫秒；`{n}` 表示第几次重试（首次为 1），支持 `+ - * / % ^`/`**` 与括号，例如 `500*2^{n-1}`。留空使用默认退避。 |
| `minDelayMs` / `maxDelayMs` | 留空 / 0–600000 | 对表达式（或默认退避）算出的等待做最小/最大钳制；上游 `Retry-After` 不受这两项影响。 |

这些配置随其余管理配置保存在 SQLite `meta` 表，保存即生效，无需重启；**没有环境变量入口**，只能在本页配置。

重试规则：

- **白名单**：状态码规则表就是重试白名单，未命中任何规则的状态码立即原样返回。默认规则是 `408,425,429,500-599,!501`，也就是历史上会重试的临时错误集合；想重试 `400` 等确定性错误，把它加进某条规则即可。
- **只重试临时错误**：默认规则下 HTTP 408、425、429 与 500–599（501 除外）会被重试；401/403/400/404/422 等确定性错误立即原样返回，不重试。**499（客户端已断开）永不重试**：它是代理自己记录的“客户端在响应完成前断开”，上游若真的返回 499 也按确定性错误处理，写进规则也不会生效。
- **临时多模态错误（独立例外）**：流式保活模式下，上游对图片下载/处理超时这类**明确标注为 temporary 的 4xx**（例如 `Temporary multimodal download failure: timeout`）可以被重放，最多额外 2 次，且不受 `-1`（不限次数）影响；其他 400/422 仍然原样下发。实现上只读取 4xx 错误体做一次窄匹配，不重放校验、鉴权或参数错误。
- **网络层错误**：连接被拒绝、域名解析失败、连接超时、TLS 握手失败时，请求肯定还没到上游，任何方法都会重试；已建立连接后由底层报告的中断（`ECONNRESET`、socket 提前关闭）只重试幂等方法（GET/HEAD/OPTIONS/PUT/DELETE/TRACE），避免 POST 生成请求被重复计费。**单次尝试超时对所有方法都会重试**：60 秒内没拿到响应头说明上游大概率卡住了，这也是“单次超时 60s”对慢 POST 仍然可用的前提；如果上游恰好在超时后仍完成了那次生成，存在重复计费的可能，可调大单次超时或关闭重试规避。
- **退避**：默认从 500ms 起指数增长，上限 8s，±25% 抖动；规则里的 `delayExpr` 会直接算出间隔（再被最小/最大间隔钳制）。上游返回 `Retry-After`（秒或 HTTP 日期）时按其等待，上限 30 秒，且不能超出该规则剩余预算与全局预算。
- **预算或次数用尽**：最后一次若拿到上游错误响应就原样转发；若一直是网络错误则返回 502（超时返回 504），错误信息里带“已重试 N 次”。规则自己的次数或时长用尽时，只停止该规则的重试，不会突破全局总时限。
- **可重放才重试**：只有可重放的缓冲请求体会重试；超过 `MAX_BODY_BYTES` 的流式上传体只发一次。客户端断开立即停止重试；已经向客户端写出响应头的请求不再重试。
- **无限模式（`-1`）**：全局三个参数与规则里的次数/时长都可填 `-1` 表示该维度不设上限。次数与两个时长都放开后，请求不再有任何时间/次数中断，**只能靠客户端主动断开**（明细记录为 499）结束；此时 `PROXY_TIMEOUT_MS` 也不再生效。8787 的流式保活心跳仍会继续，适合“上游极慢但最终一定能出结果”的场景。

### 流式保活（提前 200）

下游客户端如果对“等响应头”有严格超时（例如 DSH 的 15 秒排队限制），打开本开关后，代理收到**流式请求**会立刻返回 `200` 和 `text/event-stream` 响应头，不等待上游；在等待上游首字（TTFT）期间每隔“心跳间隔”发送一条 SSE 注释帧（`: tokenflow keep-alive`）保活，上游首字到达后心跳自动停止，后续字节原样转发。

| 字段 | 范围 | 默认 | 说明 |
| --- | --- | --- | --- |
| `holdEnabled` | 开 / 关 | 开 | 是否启用流式保活。 |
| `holdHeartbeatMs` | 1000–60000 | `3000`（3 秒） | 等待首字期间的心跳间隔，页面按秒填写。 |

- 只对 `stream: true`、`Accept: text/event-stream` 或路径含流式标记的请求生效；**非流式请求不受影响**，仍等上游返回后按真实状态码响应。
- 上游彻底失败（重试次数/预算用尽、连接失败、超时、4xx/5xx）时，HTTP 状态码已经发出，代理改为在同一条流里写一条 `data: {"error":{...}}` 事件，再写 `data: [DONE]` 并正常关闭；明细里仍记录上游真实状态码，并用 `usageNote` 标注“已提前返回 200”。
- 上游返回非流式 JSON 时，代理会把 JSON 包成一条 `data:` 事件再结束，客户端拿到的仍是合法 SSE。
- 心跳是 SSE 注释帧，任何合规的 SSE 解析器都会忽略；它只用于保活，不会进入对话内容。

---

## 配置项

TokenFlow 在启动时读取项目根目录的 `.env`（通过 Node 内置的 `process.loadEnvFile`），也支持系统环境变量。复制 `.env.example` 为 `.env` 后修改，重启生效。格式错误的 `.env` 不会阻止服务启动。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PROXY_HOST` | `127.0.0.1` | 代理监听地址。默认仅回环，最安全；改为 `0.0.0.0` 才能让局域网设备使用代理。 |
| `DASH_HOST` | `0.0.0.0` | 面板监听地址。兼容旧变量 `HOST`；改为 `127.0.0.1` 可只允许本机访问。 |
| `PROXY_PORT` | `8787` | 代理端口，范围 1–65535。 |
| `DASH_PORT` | `8788` | 面板端口，范围 1–65535。 |
| `PROXY_PUBLIC_URL` | 空 | `/api/config` 返回的对外代理地址。反向代理、端口映射或从其他机器访问时设置，例如 `http://192.168.1.10:8787`；末尾斜杠会自动去掉。面板不展示该地址。 |
| `DEFAULT_UPSTREAM` | 空 | 默认上游 BaseURL。客户端只写 `/v1/...` 时使用，例如 `https://api.openai.com`；末尾斜杠会自动去掉。 |
| `DB_PATH` | `data/tokenflow.db` | SQLite 路径。相对路径基于项目根目录；目录不存在会自动创建。 |
| `RETENTION_HOURS` | `24`（固定） | **不是环境变量**。明细保留时间硬编码为 24 小时；设置该变量不会生效。 |
| `PROXY_TIMEOUT_MS` | `600000` | 上游请求总超时，默认 10 分钟；允许 5000–3600000 毫秒。超时返回 504。重试的单次尝试超时由 8787 管理页控制，默认 60 秒；本变量仍是整个请求（含流式转发）的总上限。单次与总重试时长都设为 `-1` 时本变量不生效。 |
| `MAX_BODY_BYTES` | `8388608`（8 MiB） | **请求体缓冲阈值**。小于该值时缓冲并解析 `model`/`stream`；更大的上传（音频、视频、multipart）边读边转发。允许 65536–536870912。 |
| `MAX_CAPTURE_BYTES` | `33554432`（32 MiB） | 响应捕获上限，用于解析 JSON usage。超过后继续原样转发，但不再累积解析。允许 65536–134217728。 |
| `CHAT_MAX_BYTES` | `262144`（256 KiB） | 聊天页云端记录单条上限。允许 1024–8388608。 |
| `CHAT_ROW_CAP` | `10000` | `chat_records` 表行数上限，超出按创建时间淘汰最旧。允许 100–1000000。 |
| `CHAT_RELAY_PER_MIN` | `60` | 兼容保留：`/api/chat/relay` 端点每客户端每分钟预算（聊天页已改为浏览器直连，不再使用该端点）。允许 1–600。 |

数值变量超出范围会被夹到边界；无法解析时使用默认值。上游自动重试的开关与参数不在上表：它们只通过 8787 本机管理页配置，随管理配置保存在 SQLite `meta` 表。

示例 `.env`：

```env
PROXY_HOST=127.0.0.1
DASH_HOST=0.0.0.0
PROXY_PORT=8787
DASH_PORT=8788
# PROXY_PUBLIC_URL=http://192.168.1.10:8787
# DEFAULT_UPSTREAM=https://api.openai.com
DB_PATH=data/tokenflow.db
PROXY_TIMEOUT_MS=600000
MAX_BODY_BYTES=8388608
MAX_CAPTURE_BYTES=33554432
```

几个实际影响：

- **大文件上传**：超过 `MAX_BODY_BYTES` 后不会整体进内存；超大 multipart 通常只嗅探前 64 KiB，`model` 可能识别不到，提供商仍可按主机判断。
- **大响应**：超过 `MAX_CAPTURE_BYTES` 的 JSON 响应仍完整转发，只是末尾的 usage 可能来不及捕获。
- **长流式响应**：`PROXY_TIMEOUT_MS` 覆盖整个请求生命周期，默认 10 分钟；超长推理或视频生成可以适当调大。
- **需要本机代理（Clash / VPN 等）**：Node 24 不会自动使用系统代理。可在启动前设置 `NODE_USE_ENV_PROXY=1` 和 `HTTPS_PROXY=http://127.0.0.1:7890`（按实际端口修改），必要时设置 `NO_PROXY=localhost,127.0.0.1`。这些变量需在启动 Node 前生效，写在 `.env` 里对 Node 自身不生效。
- **公开地址**：`/api/config` 的 `proxyBase` 使用 `PROXY_PUBLIC_URL`；未设置时根据当前访问的主机名和 `PROXY_PORT` 推断。该地址仅供 API 调用方读取，面板上不再展示或复制。

---

## 安全建议

**面板没有登录，也没有权限系统。** 任何能访问 8788 的人都能看到用量元数据（提供商、模型、路径、延迟等），但看不到 prompt、响应内容或密钥；客户端 IP 与 User-Agent 只写入本地数据库，不通过 Web API 展示。

默认配置的取舍：

- **代理绑定 `127.0.0.1`**：因为代理会转发 `Authorization` 等凭据，默认只允许本机使用。
- **面板绑定 `0.0.0.0`**：方便在局域网手机上查看用量；它不接触 API Key。
- **面板通过隧道映射到公网**：TokenFlow 本身不做账号登录、权限分级或速率限制。拿到公网地址的人可以查看用量元数据，因此必须在隧道或反向代理层启用认证（Cloudflare Access、Tailscale Funnel 认证、Basic Auth 等）和 TLS。

### 通过 Cloudflare Tunnel 公网暴露时

`cloudflared` 从本机回环连到面板，这条链路有几个和局域网直连不同的结论：

1. **把 `DASH_HOST` 改为 `127.0.0.1`。** 隧道连的是 `localhost:8788`，不需要绑定 `0.0.0.0`；继续绑全部网卡等于在隧道之外多留一个直连入口，`open-firewall.ps1` 的防火墙规则也可以删掉。
2. **只隧道 8788，永远不要隧道 8787。** 代理是能访问任意上游的开放转发器，公网化后可被用于探测内网或滥用出口。
3. **在 Cloudflare Zero Trust 给域名加 Access 策略**（邮箱 OTP / SSO），否则任何拿到 `tf.example.com` 的人都能读你的用量。
4. **访问来源会变成真实访客 IP。** 面板访问与请求明细优先取 Cloudflare 的 `CF-Connecting-IP`（其次 `X-Forwarded-For`），仅在 TCP 对端是本机回环时才信任这两个头；直连局域网设备仍然记录 socket 地址，无法伪造。
5. **SSE 可用。** `/api/events` 每 25 秒一条心跳注释，低于 Cloudflare 约 100 秒的空闲超时，长连接不会被掐断。
6. **`PROXY_PUBLIC_URL` 语义不变。** 它描述的是 8787 代理的对外地址；只有当你把代理也另行暴露（或做了端口映射）时才设置它，仅隧道面板时保持为空。

请遵守以下边界：

1. **只公网暴露 8788，不要暴露 8787。** 面板没有登录；代理则是可以访问任意 HTTP(S) 上游的开放转发器，暴露后可能被用于探测内网（SSRF）或滥用你的网络。
2. **公网访问面板时启用隧道层认证。** 如果隧道层无法加认证，应改用 VPN、SSH 隧道或带认证/TLS 的反向代理，并只暴露面板。
3. **不要把 `PROXY_HOST` 改为 `0.0.0.0`**，除非你明确需要局域网设备直接调用代理，并且理解密钥会经过该网络。即使如此，也应配合防火墙限制来源。
4. **只想本机看面板**：设置 `DASH_HOST=127.0.0.1`。
5. **查询串不落库，但会转发。** 不要把“不落库”误解为“不会离开本机”；Gemini/Azure 等把密钥放在查询串里的请求仍会正常到达上游。
6. **数据库未加密。** 其中包含路径、IP、User-Agent 等元数据；如需更强隐私，限制文件系统访问，或定期重置数据库。
7. **代理会跟随有限次数的安全重定向**：跨源重定向会移除 `Authorization`，指向自身、云元数据或链路本地地址的重定向会被拒绝；请求中的 Cookie 不会转发给上游，上游 `Set-Cookie` 也不会透传。只把请求发给你信任的上游。
8. **自指回环防护（防刷量）**：把 `http://localhost:8787/…` 叠在路径前面当"上游"，会让代理转发给自己——每一层都解析并记录一遍同样的 usage，一次请求就把累计账本乘以叠加层数。除字面写法外（`localhost`、`127.0.0.1`、`127.1`、`2130706433`、`0x…`、`[::1]` 均会被 URL 解析器规范化后识别），目标端口是 8787/8788 时还会做 DNS 解析：**任何解析回本机的域名**（hosts 条目、`localtest.me`、`*.nip.io` 之类）都会被 508 拒绝且不落库，重定向链每一跳同样受检。指向其他端口的本机服务不受影响（例如本机 Ollama）。


面板静态资源带有 CSP、`nosniff`、`frame-ancestors 'none'` 等安全响应头；JSON API 响应使用 `cache-control: no-store`，SSE 使用 `no-cache, no-transform`。这些不能替代网络层的访问控制。

### 内置防护

针对公网暴露场景，面板进程自带以下措施（均可用环境变量调整，见 `.env.example`）：

- **限速**：每个客户端每分钟一个总预算（默认 240 次，覆盖 `/api/*` 与静态资源），写端点 `POST /api/visit` 单独一个更紧的预算（默认 30 次）。超限返回 `429` 并带 `Retry-After`。限速按客户端 IP 分桶——经隧道取 Cloudflare 校验过的访客 IP，直连取 socket 地址（客户端伪造不了）；桶数量有上限，海量的伪造地址只会互相挤占，不会耗尽内存。
- **可选认证**：设置 `DASH_AUTH=用户名:密码` 后，除 `/api/health` 外全部要求 Basic 认证（401 + `WWW-Authenticate`）。`/api/health` 保持开放，因为 `launch.vbs` 和 `start.cmd` 靠它判断服务是否在运行。凭据比较使用 SHA-256 归一化后的常数时间比较，不受时序侧信道影响。
- **写面收敛**：8788 上唯一能写库的端点是 `POST /api/visit`，且只能追加 `web_visits` 一行——无法修改或删除任何既有记录。所有查询都使用预编译参数绑定，筛选值（`q`、`provider`）与记录字段（`provider`、`path` 等）即使包含 SQL 片段也按字面文本处理，并有测试覆盖注入尝试。
- **访问表有界**：`web_visits` 曾会无限增长；现在超过保留窗口的行随清理删除，超出 `VISIT_ROW_CAP` 的洪水记录也会被裁掉，同时用基线计数保证累计访问总数精确。24 小时窗口的访问统计改走 `ts` 索引，不再全表扫描。
- **慢速连接限制**：面板服务要求请求在 30 秒内完整到达（`requestTimeout`），首部 10 秒（`headersTimeout`），拖慢握手的连接会被掐断；SSE 响应不受影响。
- **SSE 上限**：`/api/events` 最多 50 个并发客户端，超出直接关闭，防止连接堆积。

仍需注意：限速与认证都在 TokenFlow 进程内，挡不住针对隧道本身的攻击；第一道防线应当是 Cloudflare Access 这类边缘认证。

---

## 数据、备份与重置

### 数据位置

默认数据库：

```text
.\data\tokenflow.db
```

SQLite 使用 WAL 模式，运行时可能同时存在：

```text
data\tokenflow.db
data\tokenflow.db-wal
data\tokenflow.db-shm
```

隐藏启动的日志：

```text
data\tokenflow.log
```

`data/` 下的数据库与日志已在 `.gitignore` 中忽略，不会误提交。

### 备份

推荐先停止服务，再复制整个 `data` 目录（以下命令均在项目根目录执行）：

```bat
stop.cmd
xcopy data data-backup\ /E /I /Y
```

如果必须在运行中备份，至少同时复制 `.db`、`.db-wal`、`.db-shm` 三个文件；只复制 `.db` 可能丢失最近的 WAL 内容。更稳妥的方式仍是短暂停机。

### 重置

停止服务后删除数据库文件，下次启动会自动重建（以下命令均在项目根目录执行）：

```bat
stop.cmd
del data\tokenflow.db
del data\tokenflow.db-wal
del data\tokenflow.db-shm
node .\src\server.js
```

这会同时清空 24 小时明细、长期累计和页面访问计数。若只想清理日志，可在停止后删除或清空 `data\tokenflow.log`。

### 优雅启动与停止

- **启动**：`start.cmd` 或 `node src/server.js`。启动时按代理、面板的顺序监听；任一端口失败都会关闭数据库并以状态码 1 退出。
- **优雅停止**：在控制台按 `Ctrl+C`。Node 收到 `SIGINT` 后停止接收新请求、关闭 SSE 连接、执行 WAL checkpoint 并关闭数据库。
- **强制停止**：`stop.cmd`。按端口定位由本项目启动的监听进程（命令行匹配 `TokenFlow` / `src\server.js`）并结束，其他程序跳过；适合隐藏启动。由于是强制结束，建议仅在需要时使用。
- **不要同时运行多个实例**：两个实例会争抢 8787/8788；后启动的会报端口占用并退出。开机自启与手动启动只选一种。

### 端口冲突

查看谁占用了端口：

```powershell
Get-NetTCPConnection -LocalPort 8787,8788 -State Listen |
  Select-Object LocalAddress,LocalPort,OwningProcess

Get-Process -Id <PID> | Select-Object Id,ProcessName,Path
```

或：

```bat
netstat -ano | findstr ":8787 :8788"
```

处理方式：

1. 双击 `stop.cmd`，它会停止命令行匹配 TokenFlow 的监听进程；如果占用者是其他程序，会显示 skipped；
2. 或修改 `.env` 中的 `PROXY_PORT` / `DASH_PORT` 后重启；
3. 如果改了端口，`stop.cmd` 仍只认 8787/8788，需要手动结束新端口上的进程，或按需修改脚本。

启动失败时控制台会显示类似：

```text
Proxy 无法监听 127.0.0.1:8787：listen EADDRINUSE: address already in use 127.0.0.1:8787
```

---

## Windows 开机自启

`scripts/` 下提供两个 PowerShell 脚本，安装的是**当前用户的登录触发任务**，不需要管理员权限，也不会修改系统级策略。

### 安装

在项目根目录打开 PowerShell：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-autostart.ps1
```

`-ExecutionPolicy Bypass` 只对这一次 `powershell` 进程生效，不会永久降低系统策略。它用于绕过“此系统上禁止运行脚本”的默认限制；执行完即失效。

脚本会：

1. 校验 `src\server.js`、`start-hidden.vbs` 和 `node` 是否存在，并检查 Node 主版本至少为 24。
2. 以当前用户身份创建（或更新）名为 **`TokenFlow`** 的计划任务。
3. 触发条件为**当前用户登录时**；操作使用项目根目录下的 `start-hidden.vbs`：

```text
wscript.exe //B //Nologo ".\start-hidden.vbs"
```

4. 工作目录设为项目根目录；`start-hidden.vbs` 再用隐藏窗口启动 Node，并把输出追加到 `data\tokenflow.log`。
5. 重复运行不会创建第二个任务；同名任务会被更新。

验证：

```powershell
Get-ScheduledTask -TaskName TokenFlow | Format-List TaskName,State
```

立即测试启动（不必注销）：

```powershell
Start-ScheduledTask -TaskName TokenFlow
```

然后打开 <http://localhost:8788/>，或查看日志：

```powershell
Get-Content .\data\tokenflow.log -Tail 30 -Wait -Encoding UTF8
```

### 卸载

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\uninstall-autostart.ps1
```

脚本会注销 `TokenFlow` 计划任务；如果任务恰好处于运行状态，会先停止该任务。任务不存在时安全退出。卸载自启**不会**删除数据库或日志，也不保证结束已经由 VBS 启动的 Node 进程；需要停止当前服务时再运行 `stop.cmd`。

### 注意事项

- 计划任务在用户登录后启动；如果开机后无人登录，它不会运行。这是“用户级自启”，不是 Windows 服务。
- 如果杀毒软件或组策略禁止创建计划任务，脚本会打印错误并以非零状态退出；此时需要管理员或安全策略放行。
- 自启使用 `start-hidden.vbs`，因此日志在 `data\tokenflow.log`，没有控制台窗口。排查启动失败时先看这个文件。
- 自启实例已在运行时，不要再双击 `start.cmd`，否则第二个实例会因端口占用退出。

---

## HTTP API

面板服务监听 `8788`。`/api/*` 主要返回 JSON（SSE 除外）；JSON 带 `cache-control: no-store`，SSE 带 `no-cache, no-transform`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/overview` | 24 小时汇总、累计、访问数、24 个小时桶、提供商与模型排行、健康信息 |
| `GET` | `/api/requests` | 24 小时内有 token 输入或输出的明细，支持分页、搜索、状态与提供商筛选，可用 `sinceId` 增量拉取 |
| `GET` | `/api/media` | 媒体账本一次取全：24 小时媒体汇总、按小时节律、来源分布、最近 30 天每日归档与媒体请求明细（`limit`/`offset` 分页） |
| `POST` | `/api/visit` | 记录一次面板访问，返回 `{ last24h, total }` |
| `GET` | `/api/events` | SSE 实时事件流；事件名 `update`，数据 `{ kind: "usage" \| "visit", at }`；25 秒心跳 |
| `GET` | `/api/health` | `{ ok, uptime, version, dbBytes, retentionHours }` |
| `GET` | `/api/config` | `{ proxyBase, retentionHours, version }` |

### `GET /api/overview`

```json
{
  "generatedAt": 1760000000000,
  "window": { "hours": 24, "from": 1759913600000, "to": 1760000000000 },
  "summary24h": {
    "requests": 42, "errors": 1, "usageRequests": 39,
    "input": 12000, "output": 3400, "cacheRead": 5000, "cacheWrite": 0,
    "total": 15400, "cacheRatio": 0.4167,
    "images": 0, "audioMs": 0, "videoMs": 0, "characters": 0,
    "avgLatency": 812, "p95Latency": 2200
  },
  "totals": {
    "requests": "900", "errors": "4", "usageRequests": "880",
    "input": "1200000", "output": "300000", "cacheRead": "450000",
    "cacheWrite": "0", "total": "1500000", "cacheRatio": 0.375,
    "images": "12", "audioMs": "93000", "videoMs": "0", "characters": "2000"
  },
  "visits": { "last24h": 7, "total": 28 },
  "hourly": [
    { "start": 1759913600000, "requests": 3, "input": 500, "output": 100,
      "cacheRead": 200, "cacheWrite": 0, "total": 600, "errors": 0 }
  ],
  "providers": [
    { "name": "api.openai.com", "requests": 20, "input": 5000, "output": 1200,
      "cacheRead": 3000, "cacheWrite": 0, "total": 6200, "share": 0.62 }
  ],
  "models": [
    { "name": "gpt-4.1", "provider": "api.openai.com", "requests": 8,
      "input": 1000, "output": 200, "cacheRead": 400, "total": 1200 }
  ],
  "health": { "uptime": 120, "dbBytes": 28672, "retentionHours": 24, "version": "1.7.0" }
}
```

`hourly` 始终包含 24 个桶，最旧在前，按本机时区整点对齐。

### `GET /api/requests`

查询参数：

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `limit` | `20` | 每页条数，夹在 1–2000 |
| `offset` | `0` | 偏移量 |
| `q` | 空 | 搜索提供商、模型、主机、路径，最多 100 字符 |
| `status` | `all` | `all` / `success` / `error` |
| `provider` | `all` | 提供商名称，或 `all` |
| `sinceId` | `0` | 只返回 id 大于该值的行，用于增量拉取 |

响应包含 `items`、`total`、`limit`、`offset`、`hasMore`、`maxId`、`sinceId`。每条明细含 `usageFound`、`usageNote`、`images`、`audioMs`、`videoMs`、`characters`、`cacheRatio` 等字段。

`sinceId` 只收窄返回的行，`total` 始终是符合筛选条件的整个 24 小时窗口条数，因此增量刷新期间计数不会跳变。面板的实时刷新使用这个游标：收到 `usage` 事件时只取 `id > maxId` 的新行并合并到现有列表，避免每次事件都重新下载整个窗口。

明细表只显示**错误请求**与**有可计量产出**（token 或媒体任一非零）的成功请求；成功的零产出调用仍然计数，但不会出现在表格里。

```bash
curl "http://localhost:8788/api/requests?limit=10&status=error&q=openai"

# 增量：只要比上次 maxId 更新的行
curl "http://localhost:8788/api/requests?sinceId=1024"
```

### 其他端点

浏览器打开 <http://localhost:8788/api>（或 `/api/`）可以看到 **API 介绍页**：每个端点的方法、参数、响应结构与 curl 示例，样式与面板一致，示例地址会自动跟随当前访问的主机与端口。

```bash
# 记录一次面板访问（POST，无请求体要求）
curl -X POST http://localhost:8788/api/visit

# 媒体账本：汇总 + 节律 + 来源 + 每日归档 + 明细
curl "http://localhost:8788/api/media?limit=50"

# 实时事件（保持连接）
curl -N http://localhost:8788/api/events

# 健康检查
curl http://localhost:8788/api/health

# 面板配置
curl http://localhost:8788/api/config
```

代理服务自身还有几个本机端点：

- `GET http://localhost:8787/health` 或 `/healthz`：返回 `{ ok, service: "tokenflow-proxy", version }`。
- `GET http://localhost:8787/`：本机管理页（请求头覆盖、UA 覆盖、用量捕获开关、错误自动重试）。
- `GET|PUT http://localhost:8787/__tokenflow/admin/config`：管理页使用的 JSON 配置接口。
- 管理页及其接口只接受本机回环 peer、回环 `Host` 和同源请求；带 `x-tokenflow-upstream` / `x-tokenflow-target` 的请求仍走普通代理。

---

## 故障排查

### 端口被占用

**现象：** 启动后立即退出，提示 `listen EADDRINUSE`。

**处理：**

```bat
stop.cmd
```

或查看占用：

```powershell
Get-NetTCPConnection -LocalPort 8787,8788 -State Listen |
  Select-Object LocalPort,OwningProcess
```

若是其他程序，改 `.env` 里的端口；若 `stop.cmd` 提示拒绝访问，说明进程属于其他用户或系统账户，需要管理员权限处理。

### Node 版本过低

**现象：** `start.cmd` 提示需要 Node.js 24；或 Node 启动时报 `node:sqlite` 不可用。

**处理：**

```bat
node -v
```

升级到 Node.js 24+。TokenFlow 不依赖 npm 包，升级 Node 后无需重新安装依赖。

### 目标 URL 无法解析 / 400

**常见原因：**

- 只写了 `/v1/chat/completions`，没有带完整上游，也没有设置 `DEFAULT_UPSTREAM`。
- BaseURL 少了 `https://`，或写成了 `http://localhost:8787/api.openai.com/...`。
- 客户端把路径中的 `https://` 规范化或编码破坏。
- 百分号编码非法。

**处理：**

```text
正确：http://localhost:8787/https://api.openai.com/v1
错误：http://localhost:8787/v1
错误：http://localhost:8787/api.openai.com/v1
```

使用 `x-tokenflow-upstream` 头或 `DEFAULT_UPSTREAM` 可以绕开某些客户端的 URL 规范化。若目标又指回 TokenFlow 自己的 8787/8788，会返回 508（检测到代理回环），请检查 BaseURL 是否写错。

### 上游 401 / 403

**现象：** 面板里出现 401，客户端收到上游原始错误。

TokenFlow 不注入密钥。检查：

1. 请求确实发给了本地代理（BaseURL 以 `http://localhost:8787/` 开头）。
2. SDK 的 API Key 环境变量已设置，且请求头被原样转发。
3. 后半段上游地址与密钥匹配（OpenAI key 不能发到 Anthropic 主机）。
4. Anthropic 的 `x-api-key`、`anthropic-version` 由 SDK 自动带上；Azure 的 `api-key` 与 `?api-version=` 也要齐全。
5. 某些 SDK 在浏览器环境会拒绝直接使用密钥；这属于 SDK 行为，不是代理问题。

代理会完整转发上游错误响应体，状态码保持上游值；记录里同时保留错误摘要。

### 上游临时错误（5xx / 429 等）

上游偶发的 5xx / 429 等临时错误会自动重试（默认白名单为 `408,425,429,500-599,!501`，可在管理页按状态码增删规则），面板明细里记录的是**最终**状态，不是每一次中间失败；重试过程会在日志里留下告警行。重试范围、次数、预算、每条规则的时长与间隔表达式见 [8787 本机管理页](#8787-本机管理页) 的“错误自动重试”一节。预算或次数用尽后，最后一次的错误响应会原样转发；若一直是网络错误则返回 502（超时 504）。401/403/400/404/422 等确定性错误默认不重试（把它们加进规则即可显式开启）；另有一个独立例外：上游明确标注为 temporary 的多模态抓取/处理失败（400/408/422/429），保活模式下最多额外重放 2 次。

### 面板有请求，但没有 usage

按可能性排查：

1. **接口不返回 usage。** 图片、音频、部分 rerank 接口本来就没有 token 计数；媒体计数仍会记录。
2. **OpenAI Chat 流式未请求 usage。** 加 `stream_options: { "include_usage": true }`。
3. **请求失败。** 4xx/5xx 错误响应没有 usage，记录会显示错误状态。
4. **响应太大。** 超过 `MAX_CAPTURE_BYTES` 后不再解析末尾的 usage；可调大该值。
5. **厂商字段未支持。** 看 `usageNote` 与 `usage_found`；请求仍原样转发，不影响业务。
6. **HEAD / 204 / 304。** 这类响应没有可解析的 body。

### SSE 流式响应被缓冲

**现象：** 客户端要等很久才一次性收到全部内容，或面板首字节时间正常但流式体验差。

TokenFlow 对识别为 SSE 的响应设置：

```http
cache-control: no-cache, no-transform
x-accel-buffering: no
```

并逐块写出。若仍然卡顿，检查中间层：

- Nginx：`proxy_buffering off;`，并适当增大 `proxy_read_timeout`。
- 其他反向代理/CDN：关闭响应缓冲或压缩转换。
- 客户端：确认使用流式模式，例如 OpenAI SDK `stream: true`；用 `curl -N` 直连代理对比。
- 企业代理/杀毒软件可能拦截长连接，尝试本机直连。

### 流式输出中途停住

两种情况需要区分：

- **上游确实静默**（LLM 长时间思考、厂商排队、网络挂起）：代理对识别为流的响应有"输出停滞"看门狗——连续 `STREAM_IDLE_TIMEOUT_MS`（默认 5 分钟）没有任何字节送达客户端，就会中断该流并在明细里记录错误（`流式输出停滞超过空闲上限`），不会无限期挂起。经 Cloudflare 隧道时，隧道自身约 100 秒的字节空闲上限更严格，会更早表现为连接被掐断。
- **客户端停止读取但保持连接**（标签页冻结、隧道假死）：旧版本会在这里永久挂起——不报错、不落库、上游连接一直占着。现在同样由看门狗兜底中断并落库。
- 中断的流按实际已收到的字节计 `bytesOut`，token 计数以已解析到的部分为准。

### 局域网无法打开面板

1. 确认 `DASH_HOST=0.0.0.0`（默认值），且没有改成 `127.0.0.1`。
2. 用 `ipconfig` 找到本机 IPv4 地址，访问 `http://<局域网IP>:8788/`。
3. **如果本机访问 `http://<局域网IP>:8788/` 正常、其他设备却连接超时，通常就是 Windows 防火墙。** 双击项目根目录的 `open-firewall.cmd`，在 UAC 窗口点“是”。它会添加一条范围很窄的规则：仅 `node.exe`、TCP 8788、专用网络、本地子网。等效命令：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File ".\scripts\open-firewall.ps1"
```

   移除规则：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File ".\scripts\open-firewall.ps1" -Remove
```

   如果使用组策略/第三方安全软件，请按同样范围放行。规则只覆盖 Private 配置文件；网络被 Windows 识别为 Public 时需要切换为专用网络或自行调整。

4. 手机与电脑需在同一网段；公司/访客 Wi-Fi 可能启用客户端隔离（AP isolation）。能 ping 通本机但 8788 超时，优先查防火墙；完全 ping 不通则查路由器隔离或网段。
5. **只开放 8788，不要为了远程使用而开放 8787。** 代理默认只监听回环，这是有意的安全设计。

### 隐藏启动失败

查看日志：

```powershell
Get-Content .\data\tokenflow.log -Tail 50 -Encoding UTF8
```

常见原因：Node 不在计划任务的 PATH 中、端口被占用、项目被移动导致 VBS 路径失效。重新运行安装脚本会更新任务路径。

### 时间/日期看起来不对

面板按**本机时区**生成日汇总标签与小时桶。`daily_stats` 的日期在写入时确定，小时图表在查询时重新分桶；跨时区旅行、修改系统时区或夏令时切换后，两者的分组可能与你预期不同。数据库中的时间戳本身是毫秒 UTC 时间。

---

## 项目结构

```text
.\
├─ src\
│  ├─ server.js          # 启动两个 HTTP 服务、保留策略、优雅关闭
│  ├─ config.js          # 环境变量与默认值
│  ├─ proxy.js           # URL 前缀解析、转发、响应 usage 捕获
│  ├─ retry.js           # 上游错误分类、状态码重试规则、间隔表达式与预算
│  ├─ usage.js           # 各厂商 token 字段归一化
│  ├─ media.js           # 图片/音频/视频/字符计数
│  ├─ decimal.js         # 十进制字符串竖式加法与比率
│  ├─ store.js           # node:sqlite 表结构、写入、累计、清理
│  ├─ dashboard.js       # 面板静态资源与 /api/* 路由
│  ├─ admin-config.js    # 8787 本机管理页的配置读写
│  ├─ rate-limit.js      # 面板访问限流（固定窗口 + LRU）
│  ├─ event-hub.js       # SSE 广播与心跳
│  └─ util.js            # JSON/文本响应、IP、时区、局域网地址
├─ public\
│  ├─ index.html         # 面板骨架
│  ├─ chat.html          # /chat AI 聊天页
│  ├─ chat.js            # 聊天页交互（经 8788 转发到 8787 代理）
│  ├─ media.html         # /media 媒体记账页（复用 styles.css）
│  ├─ media.js           # 媒体记账页交互（读取 /api/media）
│  ├─ api.html           # /api 端点参考页（复用 styles.css）
│  ├─ styles.css         # 响应式样式与主题
│  ├─ app.js             # 面板交互、图表、表格、SSE
│  ├─ 404.html           # 独立 404 页面，跟随系统/浅色/深色
│  ├─ favicon.ico        # 品牌图标（16–256 px）
│  └─ robots.txt         # noindex，避免面板被搜索引擎收录
├─ assets\
│  ├─ proxy-admin.html   # 8787 本机代理管理页模板
│  └─ tokenflow.ico      # 窗口与快捷方式图标
├─ test\                 # node:test 测试
├─ scripts\
│  ├─ install-autostart.ps1
│  ├─ uninstall-autostart.ps1
│  ├─ create-desktop-shortcut.ps1
│  └─ open-firewall.ps1  # 局域网放行 8788（需 UAC）
├─ docs\
│  └─ CONTRACT.md        # 内部接口契约
├─ data\                 # 运行时生成（已被 .gitignore 忽略）：tokenflow.db、WAL、日志
├─ .env.example          # 环境变量示例
├─ launch.vbs            # 启动服务（若未运行）并打开面板
├─ open-firewall.cmd     # 一键请求 UAC 并放行局域网面板
├─ start.cmd             # 前台启动，检查 Node 版本
├─ start-hidden.vbs      # 无窗口启动，日志写入 data\
├─ stop.cmd              # 停止本项目的 8787/8788 监听进程
├─ restart.cmd           # 一键重启 8787/8788；纯 ASCII，避免 cmd 中文乱码
├─ package.json
├─ LICENSE               # MIT 许可证
├─ .gitignore            # 忽略 data\、.env、日志
├─ .gitattributes        # 统一换行符（cmd/vbs 保持 CRLF）
└─ README.md
```

`package.json` 只定义 `start`、`dev`、`test` 脚本和 Node 版本要求，没有运行时依赖。

`restart.cmd` 用于一键重启 8787/8788；脚本刻意保持纯 ASCII 编码，避免 cmd 的代码页把中文渲染成乱码、导致执行失败。

```bat
npm start        # 等价于 node src/server.js
npm run dev      # node --watch src/server.js
npm test         # node --test
```

即使没有 `npm install`，`npm start` 也可用，因为不存在依赖安装步骤。

---

## 已知限制

- **只代理普通 HTTP(S)。** WebSocket、OpenAI Realtime 等需要协议升级的端点不会被转发；SSE、NDJSON 和普通流式 HTTP 响应正常支持。需要 WebSocket 时请使用专门的网关。
- **只读取上游响应中的 usage。** TokenFlow 不根据文本估算 token，也不会修改请求去强制上游返回 usage。
- **24 小时明细固定。** 不能通过环境变量延长；长期数据只有按日聚合，不保留逐条记录。
- **全时段累计按日写入。** 删除数据库会同时清空累计和访问计数；备份请复制整个 `data` 目录。
- **面板无认证。** 默认面向可信局域网；若通过隧道映射到公网，请在隧道/反向代理层启用认证与 TLS，且只暴露面板，不暴露 8787。
- **代理无上游白名单、无限流。** 默认回环绑定是主要安全边界，请勿随意改为 `0.0.0.0`。
- **不解析查询串。** 查询串会转发但不入库，因此也无法在面板里按查询参数搜索。
- **媒体用量取决于上游返回值。** 图片张数按返回对象计数；音频/视频时长只有在响应里出现时才能记录。
- **日志不自动轮转。** 隐藏启动的 `data\tokenflow.log` 会持续增长，长期运行请定期清理或自行配置轮转。
- **单进程单实例。** 两个实例不能共享同一组端口；同时启动时后一个会失败。
- **无法修复上游已写错的数据。** TokenFlow 按各字段家族的官方口径计算（子集式不重复相加、并列式相加、有 `total_tokens` 时以其仲裁），能拦住网关转换 Bug 的"混合词汇"与"total 矛盾"形态；但若网关（如旧版 New API）转换后只输出 Anthropic 字段且无 `total_tokens`，双倍统计无法从字段上自动识别，请升级网关。TokenFlow 是观测工具，不会改写请求，也不会替上游纠错。

---

TokenFlow 的定位很简单：**让 token 的流向可见，同时尽量少碰你的数据。** 如果你的上游返回了新的 usage 字段，欢迎在 `src/usage.js` 的字段映射中补充，并为它加一条测试。

---

## AI 生成说明

TokenFlow 是一个 **AI 生成项目**。`src/`、`public/`、`test/`、脚本与本文档的主体内容由 AI 编程助手（大语言模型）生成，项目维护者负责提出需求、审阅代码、实际运行并迭代修补。

因此请把以下几点放在心上：

- AI 生成的代码可能存在逻辑错误、遗漏的边界条件、过时的描述，或并非最优的安全默认值。
- 仓库中的测试同样由 AI 生成；**测试全部通过不等于实现正确**。用于生产环境、或涉及真实计费与真实 API Key 的场景前，请自行审查与评估。
- 本项目按 MIT 协议"原样"提供，不对任何由 AI 生成内容导致的问题作担保（详见下方 [许可证](#许可证)）。
- 欢迎通过 issue 或 pull request 指出问题，维护者会以人工审查的方式处理合并。

---

## 许可证

本项目以 [MIT License](LICENSE) 协议开源：

- **版权**：Copyright (c) 2026 LinlinMou
- 你可以自由地使用、复制、修改、合并、发布、分发、再许可和/或销售本软件的副本。
- **唯一要求**：在所有副本或软件的实质部分中保留上述版权声明与本许可声明。
- **免责**：本软件按"原样"提供，不附带任何明示或暗示的担保，包括但不限于适销性、特定用途适用性与非侵权担保。作者或版权持有人不对因本软件或本软件的使用而产生的任何索赔、损害或其他责任负责。
