# 侧边 AI 页面优化方案

只改设置里的模型配置，和对话栏底部的输入区。消息列表、流式输出、选区标签、工具调用不改。

四种协议都要能测试和发送。请求体由对应的官方 SDK 组装，HTTP 仍经 Rust 发出，不放宽 CSP。

## 1. 设置页

现在的「模型」页是三行输入加一个列表。改成：设置页只放已保存的提供商列表；点「添加提供商」或某一条，打开单独的配置弹窗。

弹窗宽约 640px，顶部两个页签：

- 第三方模型提供商
- 自定义模型 API

底部右侧是「取消」和「保存」。新建自定义提供商时，主按钮写「创建提供商」。

### 1.1 第三方模型提供商

说明文字：从内置目录选择 OpenAI、Anthropic、DeepSeek、Qwen、Kimi、Gemini，填入 API 密钥即可使用。

字段顺序：

1. 提供商。下拉，选项就是上面六家。选中后填入该家的默认 API 地址，用户仍可在高级设置里改。
2. API 密钥。密码框。占位文字写「留空使用环境变量（变量名）」。变量名按提供商固定：`OPENAI_API_KEY`、`ANTHROPIC_API_KEY`、`DEEPSEEK_API_KEY`、`DASHSCOPE_API_KEY`、`MOONSHOT_API_KEY`、`GEMINI_API_KEY`。Rust 增加一个只返回「有没有这个变量」的命令，不把变量值传回页面。没有变量且密钥为空时，密钥框下用一行警告：「未检测到环境变量。请填写 API 密钥，或设置环境变量 变量名。」
3. 模型。右侧按钮「获取可用模型」。请求仍是现有的 `GET {baseUrl}/models`，失败再试一次短补全。返回的 id 列出来，用户勾选后才写入这家提供商。没勾选时，对话栏使用内置目录里的模型名，并在空状态写：「正在使用内置目录的全部模型；挑选或添加模型后，只提供列表中的模型。」
4. 「添加模型」。展开一张模型卡片，不跳页。
5. 高级设置。默认折叠。里面只有 API 地址。重试策略先不做。

内置目录只放每家 2 到 4 个常用模型 id，写在 `src/lib/ai/catalog.ts`。不要把目录当完整清单。

### 1.2 自定义模型 API

说明文字：连接中转站、自部署服务或其他兼容接口。需要填写 API 地址、协议和模型。

两列表单，窄宽度时改成一列：

| 左 | 右 |
| --- | --- |
| Provider ID。小写字母开头，只允许小写字母、数字、连字符。说明：在请求中标识该提供商。 | 显示名称 |
| API 协议 | API 地址，占位 `https://gateway.example/v1` |
| API 密钥，占满一行 | |

协议下拉四项，都可以保存、测试和发送：

- OpenAI Chat Completions。官方包 `openai`，`chat.completions`。
- OpenAI Responses。同一个 `openai` 包，`responses`。
- Anthropic Messages。官方包 `@anthropic-ai/sdk`。
- Gemini API。官方包 `@google/genai`。不要用已停更的 `@google/generative-ai`。

模型区与第三方页相同：获取可用模型、添加模型。获取按钮在地址或密钥都空时禁用。

添加后的模型卡片字段：

- 模型 ID
- 显示名称
- 上下文窗口。文本，例如 `1M`，只用于展示。
- 最大输出 token 数。文本，例如 `128K`，只用于展示。
- 输入类型。文本默认勾选且不能取消。图片可勾选，但这一期发送仍只发文字。
- 推理等级。开关。打开后，对话栏才能选 `low` / `medium` / `high` / `max`。关闭时固定为 `off`。

一张卡片右上角可删除。

### 1.3 保存结构

`ai.json` 升到 version 2。读到 version 1 时，每条旧 profile 变成一个自定义提供商，协议为 `openai-chat`，下面挂一个模型。

```json
{
  "version": 2,
  "activeModelId": "模型 id 或 null",
  "providers": [
    {
      "id": "provider id",
      "displayName": "DeepSeek",
      "protocol": "openai-chat",
      "baseUrl": "https://api.deepseek.com",
      "apiKey": "",
      "models": [
        {
          "id": "deepseek-v4-flash",
          "name": "DeepSeek-V4.1-Flash",
          "context": "",
          "maxOutput": "",
          "imageInput": false,
          "reasoning": true
        }
      ]
    }
  ]
}
```

密钥仍然只在这个文件里，不进 `localStorage`。对话栏选中的是某个提供商下的某个模型，不再是整条 profile。

## 2. 对话输入区

现在模型下拉、思考档位、输入框、发送按钮分成四行。改成一个输入卡片，控件都在卡片里面。

结构：

```text
┌──────────────────────────────┐
│ [文件名:12-20]               │  有选区才出现，点按可去掉
│                              │
│ 输入问题                     │
│                              │
│ 模型名  思考档            ↑  │
└──────────────────────────────┘
```

- 卡片圆角、细边框，背景用 `bg-muted/30`。输入框不要再套一层边框。
- 左下是一枚按钮，不是下拉框。文案是「显示名称 + 推理档」，例如 `DeepSeek-V4.1-Flash  high`。没配模型时写「选择模型」，点击改为打开设置。
- 点这枚按钮，在卡片上方弹出一个小菜单，不要铺开成设置页。菜单两项：
  - 模型。右侧是当前模型名和 `>`。点进后列出全部已保存模型，按提供商分组。
  - 推理等级。右侧是当前档位和 `>`。点进后只显示参数名：`off`、`low`、`medium`、`high`、`max`。不用中文。`mid` 不是合法枚举，界面和请求都写 `medium`。当前模型的推理开关是关时，这一项固定 `off` 且不能改。
- 右下是圆形发送按钮，只有箭头，不写「发送」。发送中变成停止。没有模型和桌面版以外，按钮禁用。
- Enter 发送、Ctrl+Shift+Enter 换行，保持不变。

推理档位仍然不写入 `ai.json`。它跟当前对话走，默认 `off`。换到一个不允许推理的模型时，强制回到 `off`。

## 3. 改哪些文件

- `src/components/editor/ai-settings.tsx`：改成提供商列表。添加和编辑打开新弹窗。
- 新增 `src/components/editor/ai-provider-dialog.tsx`：两个页签和模型卡片。
- 新增 `src/lib/ai/catalog.ts`：六家内置地址、环境变量名、常用模型。
- `src/lib/ai/types.ts`、`src/lib/ai/config.ts`：version 2，并兼容读 version 1。
- `src/components/editor/ai-panel.tsx`：底部换成一张输入卡片和小菜单。
- `src/lib/ai/transport.ts`：给三个官方 SDK 用的 `fetch`。它把 method、url、headers、body 交给 Rust，流式响应再还原成 `ReadableStream`。SDK 负责组请求和解析流，Rust 只负责发出 HTTP。
- `src-tauri/src/ai.rs`：保留现有的流式读写，按 `requestId` 吐字节，不再按某一种协议解析 SSE。增加环境变量是否存在的查询。
- `src/lib/ai/protocols.ts`：四个协议的发送和测试。思考档映射也放这里。

不改消息列表、滚动锚点、选区采集和 `read_document`。

## 4. 四个协议

安装 `openai`、`@anthropic-ai/sdk`、`@google/genai`。都传入上面的 `fetch` 和用户保存的 baseUrl、apiKey。不要在网页里直接 `fetch` 提供商地址。

思考档只使用 `off`、`low`、`medium`、`high`、`max`。关闭方式按协议表，不把 `mid` 发给任何接口。

| 协议 | `off` | `low` / `medium` / `high` / `max` |
| --- | --- | --- |
| OpenAI Chat Completions | 不传 `reasoning_effort`。DeepSeek 主机另加 `thinking.type: disabled`。Qwen 主机另加 `enable_thinking: false`。 | `reasoning_effort` 原样发送。DeepSeek 另加 `thinking.type: enabled`。Qwen 只加 `enable_thinking: true`，不传 `reasoning_effort`。 |
| OpenAI Responses | `reasoning: { "effort": "none" }` | `reasoning.effort` 原样发送。后续请求带回 reasoning item，否则多轮会丢思考。 |
| Anthropic Messages | `thinking: { "type": "disabled" }` | `thinking: { "type": "enabled", "budget_tokens": N }`。`low` 2048，`medium` 8192，`high` 16384，`max` 32000。`max_tokens` 必须大于 `budget_tokens`。 |
| Gemini | 不传 `thinkingConfig` | `thinkingConfig.thinkingLevel` 发 `low` / `medium` / `high`。`max` 发给 Gemini 时写成 `high`，界面仍显示 `max`。 |

DeepSeek 且本轮带 tools 时，assistant 消息继续带回 `reasoning_content`。这条只作用于 Chat Completions。

测试连接也走对应 SDK：OpenAI 两个协议用列出模型或一次最短补全；Anthropic 发一条 `max_tokens: 1` 的消息；Gemini 发一次最短 `generateContent`。失败时把 SDK 抛出的状态码和正文前 200 字显示在该提供商旁边。

## 5. 完成标准

- 设置页不再是三行裸输入。第三方页能选六家并看到默认地址；自定义页能看到协议、地址、密钥和模型卡片。
- 四种协议都能测试和发送。请求由对应官方 SDK 组装，经 Rust 发出。
- 推理菜单只显示 `off`、`low`、`medium`、`high`、`max`。
- 对话栏底部只有一张卡片。模型名和推理档在同一枚按钮里，发送是卡片右下角的圆按钮。
- 旧的 `ai.json` 打开后仍能在对话栏里选到原来的模型。
