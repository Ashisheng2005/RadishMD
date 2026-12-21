# 侧边 AI 实施方案

## 1. 目标

在编辑器右侧加一个默认关闭的对话栏。用户用已保存的 OpenAI 兼容接口聊天，回答用现有 Markdown 渲染，默认流式输出。思考过程默认折叠。用户在文档里选中一段再点输入框时，发送内容带上选区和位置，界面只显示 `[文件名:起始行-结束行]`。模型需要更多上下文时，调用工具读取已打开文档。

本方案只做这一条路径。不做对话历史持久化、多会话列表、图片上传、联网搜索、改文档的工具、向量索引。

## 2. 必须守住的现有约束

这些不是建议，漏了会直接坏。

- 网页视图的 CSP 没有 `connect-src`，`default-src` 只有 `'self'`。前端 `fetch` 打不到用户填的 baseUrl。所有模型 HTTP 都走 Rust `reqwest`。不要改 CSP 去放行任意地址。
- `npm run dev` 没有 Rust。对话、保存配置、测试连接都用 `isTauriRuntime()` 拦住。Vite 里面板能打开，发送和测试提示「需要桌面版」。
- API key 不进 `localStorage`，不进 `session.json`，不进 `AppSettings`。`writeSettingsCache()` 会把设置字段写进本地缓存，密钥不能走那条路。
- 设置文件和会话文件是两套。对话开关是界面状态，不写入 session。默认关闭，重启后仍关闭。
- 新的 `invoke` 名字必须加进 `src-tauri/src/lib.rs` 的 `generate_handler!`。
- 文档正文以编辑器内存为准。未保存的修改不在磁盘上。读文档的工具在前端执行，不在 Rust 里读文件。
- 分屏预览文字可选；所见即所得的渲染块是 `user-select: none`，只有点进 textarea 才能选中。选区采集必须按这个限制做，不要去改全局 `user-select`。
- 标题栏和 `index.tsx` 有全局快捷键。`Ctrl+Shift+Z` 切侧栏，`Ctrl+Shift+X` 切大纲。对话输入框只处理自己的 Enter / Ctrl+Shift+Enter，并 `stopPropagation`，不要注册新的全局快捷键。
- 章节轨是 `fixed` 贴在窗口右缘（`section-rail.tsx`）。对话栏打开时必须把它右移，否则轨会盖在对话上。

## 3. 数据

配置单独放在 `{exe_dir}/data/ai.json`，读写方式和 `settings.json` 一样：复用现有的 `load_storage_file` / `save_storage_file`，新增两个命令 `load_ai_config`、`save_ai_config`。不要把这份 JSON 塞进 `AppSettings`。

```json
{
  "version": 1,
  "activeId": "配置 id 或 null",
  "profiles": [
    {
      "id": "uuid",
      "baseUrl": "https://api.openai.com/v1",
      "modelName": "gpt-4.1",
      "apiKey": "sk-..."
    }
  ]
}
```

- `baseUrl` 原样使用，去掉末尾斜杠。用户自己带上 `/v1`。程序不自动补 `/v1`。
- `activeId` 只决定对话栏下拉的默认项。删除当前项时改指向列表第一项，列表空了就设为 null。
- 缺文件、版本不是 1、字段类型不对：当成空配置，不弹「打开失败」。
- 保存仍走前端调用命令，不从网页直接写文件。

厂商不单独做表单字段。发请求时按下面顺序判断，只影响思考参数，不影响 URL：

1. `modelName` 以 `deepseek` 开头，或 `baseUrl` 主机名包含 `deepseek` → DeepSeek。
2. `modelName` 以 `qwen` 开头，或主机名包含 `dashscope` / `aliyuncs` → Qwen。
3. 其余 → OpenAI。

## 4. 界面

### 4.1 标题栏按钮

在 `title-bar.tsx` 右侧控件里，大纲按钮左边加一个对话按钮。图标用 lucide 的 `MessagesSquare`。`aria-label` 为「对话」。打开时按钮保持按下样式。点击只切换本地状态 `aiPanelOpen`，不进 store 的会话字段。

### 4.2 对话栏

挂在 `index.tsx` 编辑器横排的最右边，大纲之后：

```text
TitleBar
[文件树][编辑区][大纲?][对话栏?]
StatusBar
```

对话栏 `w-[22rem]`、`h-full`、`border-l`、`flex flex-col`、`shrink-0`。关闭时不挂载。打开时给编辑器根节点设置 `--ai-panel-width: 22rem`，章节轨的 `right` 用这个变量，关闭时为 `0px`。

结构：

- 顶：标题「对话」。
- 中：消息列表，可滚动。
- 底：模型下拉、思考档位、输入框、发送按钮。

没有保存任何配置时，输入框和发送按钮禁用，底部显示「去设置添加模型」，点击打开现有设置弹窗并切到「模型」页。

消息气泡：

- 用户：输入的文字，上面可以有一枚选区标签。
- 助手：可选的思考折叠条，下面是正文。正文用现有 `renderMarkdownToHtml()` 再 `renderMathInHtml()`，不要新开 worker，不要再写一套 Markdown 解析。

### 4.3 输入

- Enter 发送。输入框为空且没有选区标签时不发送。
- Ctrl+Shift+Enter 插入换行。需求里的「ctrl+shift 换行」指这个组合，单独按 Ctrl+Shift 不插入字符。
- 发送中按钮变成「停止」。停止后保留已收到的文字，不再续写。

### 4.4 思考档位

四个互斥状态：关、低、中、高。默认关。从关切到开时落在「中」。这一档只活在当前页面状态里，不写入 `ai.json`。

关：DeepSeek 传 `thinking.type: disabled`，Qwen 传 `enable_thinking: false`。认不出的接口不传这些字段。
开：按第 6 节映射。思考条默认折叠，标题为「思考」。没有收到思考文本时不渲染这条。用户点开后看原文，不做 Markdown 渲染。

### 4.5 设置页

`settings-dialog.tsx` 增加分区「模型」，放在「编辑」和「关于」之间。

列表显示已保存的 `modelName` 和截断的 `baseUrl`。每条有「测试」「删除」。表单字段只有 baseUrl、modelName、apiKey。apiKey 用密码框。保存时生成 id 并设为 `activeId`。测试结果写在该条旁边：成功写「可用」，失败写状态码和响应正文的前 200 字。测试不把 key 打进 console。

## 5. 滚动

消息列表是唯一滚动容器。

助手消息一旦出现第一段正文（不是思考文本），把该正文容器滚到滚动区顶部，`block: "start"`，只做这一次。后续 token 不再自动滚动。用户自己滚走之后不要拉回来。思考条展开或折叠也不要改滚动位置。

这是「停留在正文第一行」，不是常见聊天的贴底。

## 6. 协议

Rust 新增 `src-tauri/src/ai.rs`，在 `lib.rs` 里 `mod ai` 并注册命令。HTTP 用现有 blocking `reqwest`，放在后台线程读响应体，按 SSE 的 `data:` 行解析。不要为这件事改前端 CSP，也不要让网页直接请求。

命令：

- `load_ai_config` / `save_ai_config`：读写 `ai.json`。
- `ai_probe_provider`：`GET {baseUrl}/models`，头 `Authorization: Bearer {apiKey}`，超时 10 秒。2xx 为可用。
- `ai_chat_stream`：开始一次补全。参数是 `requestId`、`profile`、`messages`、`thinking`（`off | low | medium | high`）、`tools`。
- `ai_chat_cancel`：按 `requestId` 置取消标记。读循环每行检查一次。

同一时间只允许一个流。新的 `ai_chat_stream` 先取消上一个。

事件名 `radishmd://ai-chunk`。载荷：

```json
{
  "requestId": "uuid",
  "kind": "content | reasoning | tool_delta | done | error",
  "text": "增量文本",
  "finishReason": "stop | tool_calls | null",
  "toolCall": { "index": 0, "id": "", "name": "", "argumentsDelta": "" }
}
```

从 SSE 的 `choices[0].delta` 取字段：

- 正文：`content`
- 思考：`reasoning_content`，没有则看 `reasoning`
- 工具：`tool_calls` 的增量，按 `index` 拼 `id`、`name`、`arguments`

`data: [DONE]` 或流结束时发 `done`。HTTP 非 2xx 发 `error`，正文用响应文本，不要附带 Authorization 头。

请求地址是 `{baseUrl}/chat/completions`。公共字段：

```json
{
  "model": "profile.modelName",
  "messages": [],
  "stream": true,
  "tools": [],
  "tool_choice": "auto"
}
```

没有工具时不要带 `tools` 和 `tool_choice`。

思考字段，仅在档位不是「关」时添加：

| 厂商 | 请求体 |
| --- | --- |
| OpenAI | `reasoning_effort`: `low` / `medium` / `high` |
| DeepSeek | `thinking`: `{ "type": "enabled" }`，再加同样的 `reasoning_effort` |
| Qwen | 顶层 `enable_thinking: true`，以及 `chat_template_kwargs.enable_thinking: true`。不发送 `reasoning_effort`，Qwen 兼容接口不认这组枚举 |

关的时候，DeepSeek 传 `thinking: { "type": "disabled" }`，Qwen 传 `enable_thinking: false` 和同样的 `chat_template_kwargs`。认不出的接口不传思考字段，也不要发送 `reasoning_effort: "none"`。DeepSeek 和 Qwen 默认会思考，只省略字段关不掉。

前端循环：

1. 发出 `ai_chat_stream`。
2. 把 `content` 追加到当前助手正文，把 `reasoning` 追加到思考区。
3. `done` 且 `finishReason` 不是 `tool_calls`：结束。
4. `finishReason` 是 `tool_calls`：在前端执行工具，把 `role: "tool"` 消息接上，再发下一轮。最多 4 轮。第 5 次仍要工具时，在正文末尾写「工具调用次数已达上限」，结束。
5. `error`：气泡里显示错误文本，不弹全局 toast。

发给模型的 `messages` 只含 `system`、`user`、`assistant`、`tool`。界面不把思考当正文展示。请求带 `tools` 且厂商是 DeepSeek 时，assistant 消息必须带回已产生的 `reasoning_content`，否则接口返回 400。其他厂商去掉这个字段。

系统提示固定一句：用户消息里的 `[文件名:行号]` 是编辑器选区；需要选区以外的内容时调用 `read_document`，不要编造未读到的正文。

## 7. 工具

工具注册表放在 `src/lib/ai/tools.ts`。循环按名字分发。这一期只实现 `read_document`，注册表留成数组，后面加工具只加一项。

```json
{
  "type": "function",
  "function": {
    "name": "read_document",
    "description": "读取已打开文档的一段正文。用户选区不够、或问题依赖上下文时调用。",
    "parameters": {
      "type": "object",
      "properties": {
        "path": { "type": "string", "description": "文档路径。省略则读当前文档。" },
        "start_line": { "type": "integer", "description": "起始行，从 1 开始。" },
        "end_line": { "type": "integer", "description": "结束行，包含该行。" }
      }
    }
  }
}
```

执行规则：

- 未给 `path`：用 `activeFileId` 对应节点的内存 `content`。
- 给了 `path`：按现有 `normalizeFilePath` 在文件树里找。找到且已加载，用内存文本，这样未保存修改可见。找到但未加载，再 `read_file_snapshot`。找不到，工具结果写「文档未打开」。
- 行号从 1 开始。缺省 `start_line` 为 1。缺省 `end_line` 为起始行加 199。
- 单次最多 200 行，或 16000 字符，先到为止。截断时在结果末尾写明实际行号和「已截断」。
- 返回文本带行号前缀，方便模型继续引用 `[文件名:行号]`。
- PDF 节点没有 Markdown 正文，结果写「该文件不是可读取的文本文档」。

工具结果用 `role: "tool"`、`tool_call_id` 接回。界面上用一行灰色字「已读取 文件名:行号」，不把全文铺进气泡。

## 8. 选区标签

输入框获得焦点时采集一次选区。没有选区就不插标签。再次聚焦且有新选区时，替换草稿上的那一枚，不叠加。

采集顺序：

1. 当前焦点是 `[data-editor-textarea]`，且 `selectionStart !== selectionEnd`：用这份文本。分屏编辑区的行号按整篇 `content` 计算。所见即所得正在编辑的块，用该块的 `sourceLine` 加上 textarea 内的行偏移。
2. 否则看 `window.getSelection()`。选区落在 `[data-markdown-preview]` 内时，用最近的 `[data-source-line]` 作为起始行，结束行等于起始行加上选中文本的换行数。引用文本用 `Selection.toString()`。
3. 所见即所得的渲染块不可选。用户没点进块内 textarea 时，这一步采不到，不造假选区。

标签显示 `[文件名:12-20]`。文件名用节点 `name`。点标签可移除。标签不是 textarea 里的字符。

发送给模型的 user 内容是：

```text
引用 [文件名:12-20]（路径或「未保存」）
<选中的原文>

<用户输入>
```

气泡里只显示标签和用户输入，不显示原文。没有选区时，user 内容就是用户输入。

## 9. 改哪些文件

新增：

- `src-tauri/src/ai.rs`
- `src/lib/ai/types.ts`
- `src/lib/ai/config.ts`
- `src/lib/ai/chat.ts`
- `src/lib/ai/tools.ts`
- `src/lib/ai/selection.ts`
- `src/components/editor/ai-panel.tsx`
- `src/components/editor/ai-settings.tsx`

修改：

- `src-tauri/src/lib.rs`：`mod ai`，注册 4 个命令。
- `src/components/editor/title-bar.tsx`：对话按钮。
- `src/components/editor/index.tsx`：挂对话栏，设置 `--ai-panel-width`。
- `src/components/editor/section-rail.tsx`：右缘避开对话栏。
- `src/components/editor/settings-dialog.tsx`：增加「模型」分区。

不改 `tauri.conf.json` 的 CSP。不改 `session.json` 结构。不改 `AppSettings`。

## 10. 实施顺序

每步做完再做下一步。完成标准是能在桌面版里手点确认的事。

1. 配置读写和设置页。完成标准：保存两条配置，重启应用后还在；`localStorage` 里搜不到 apiKey；测试按钮对错误 key 显示失败原因。
2. 空对话栏和标题栏按钮。完成标准：默认看不见栏；按钮能打开和关闭；打开时章节轨不盖在栏上；大纲仍可独立开关。
3. 流式对话，先不挂工具、思考保持关。完成标准：回答逐字出现；停止后不再追加；错误显示在气泡里。
4. 思考档位和折叠。完成标准：DeepSeek 关时带 `thinking.type: disabled`，Qwen 关时带 `enable_thinking: false`；开时按第 6 节带字段；思考文本默认折叠。DeepSeek 带工具的后续请求带回 `reasoning_content`。
5. 滚动锚点。完成标准：正文第一行到来时滚到滚动区顶部，之后 token 增加不再把视图拉到底。
6. 选区标签。完成标准：分屏 textarea 和分屏预览各选一段，聚焦输入框后出现 `[文件名:行号]`；气泡不含原文；请求体含原文和路径。
7. `read_document`。完成标准：提问明确要求看选区以外的段落时，模型能拿到带行号的正文；未保存修改被读到；超过 200 行会被截断并说明。

## 11. 验收

桌面版 `npm run tauri dev` 下全部成立即可：

- 没配模型时不能发送，能从对话栏进入设置。
- 配好后 Enter 发送，Ctrl+Shift+Enter 换行，流式输出，停止有效。
- 思考默认关。打开后低中高能发出对应参数，思考内容默认可折叠。
- 选区变成一枚标签，模型仍能看到原文；需要上下文时能读到当前文档。
- Vite-only `npm run dev` 不崩溃，发送和测试都提示需要桌面版。
