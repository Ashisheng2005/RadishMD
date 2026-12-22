# 侧边 AI 对话保存方案

只加对话的保存、列表和继续。模型配置、流式输出、工具调用、用量行不改。

数据库用 SQLite，文件是 `{exe_dir}/data/chats.db`，和 `settings.json`、`ai.json` 放在一起。不写进系统的 app-data 目录，也不写进 `session.json`。`npm run dev` 没有 Rust，列表显示「需要桌面版」，不建库。

## 1. 存什么

页面上的气泡和发给模型的历史不是同一份。气泡没有工具消息；模型历史里有 `tool` 角色，以及 Anthropic 签名、Responses reasoning item、Gemini `thoughtSignature`。只存气泡的话，继续对话会在下一轮工具调用时失败。

一条对话存成一行。列表查询不读正文。

```sql
CREATE TABLE conversations (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  model_key TEXT,
  thinking TEXT NOT NULL,
  usage_input INTEGER,
  usage_cached INTEGER,
  body TEXT NOT NULL
);
```

`body` 是 JSON：`{ "bubbles": [...], "wire": [...] }`。`bubbles` 是页面上的用户和助手消息，含选区标签、思考、错误。`wire` 是 `historyRef` 里的 `ChatMessage`，含工具消息和 `extra`。系统提示不存，继续时仍由现有代码重新加上。

标题取第一条用户消息的第一行，最多 24 个字。只有选区标签时用标签文字。之后不再改标题。不提供改名。

空对话不入库。第一次发送成功发出去之后才建记录。

## 2. 什么时候写

一轮结束再写一次，包括正常结束、用户停止、请求失败但已经有部分文字。不在每个流式片段上写。

一次保存是一个事务：按 id 插入或更新这一行。失败时页面上的对话留着，只提示保存失败，不把列表清空。

库用一把锁，打开时执行 `PRAGMA journal_mode=WAL`。表不存在就创建。没有旧的对话库，不做迁移。

## 3. 页面

对话栏里两个视图，不新开窗口。

- 列表。打开对话栏时先看到它。顶部是「新对话」。下面按 `updated_at` 倒序，每行是标题和时间，时间用 `MM-DD HH:mm`。没有记录时写「还没有对话」。
- 对话。点某一行进入，载入气泡、模型历史、思考档和上一轮用量。现有的输入区和用量行不动。左上角返回列表。

「新对话」只清空当前页面，不先插入空行。下一次发送才建库。

模型 id 还在配置里就选回那个模型。配置已经删了，对话仍打开，输入区显示「选择模型」，不报错。

每行有删除。点删除先问「删除这段对话？」，确认后删库。如果删的是当前打开的对话，回到列表。不提供搜索、导出、重命名。

## 4. 接口

Rust 用 `rusqlite`，打开 `bundled`，不依赖系统里的 sqlite。不用 `tauri-plugin-sql`，页面不直接写 SQL。

命令只四个，注册进 `generate_handler!`：

- `chat_list`：返回 id、标题、更新时间。
- `chat_load`：按 id 返回整行。没有则空。
- `chat_save`：写入上面的一行。
- `chat_delete`：按 id 删除。

密钥不进这个库。

## 5. 改哪些文件

- `src-tauri/Cargo.toml`：加 `rusqlite`。
- 新增 `src-tauri/src/chat_store.rs`：建库、四个命令。
- `src-tauri/src/lib.rs`：注册模块和命令。
- 新增 `src/lib/ai/history.ts`：封装 invoke。桌面版以外直接拒绝。
- `src/components/editor/ai-panel.tsx`：列表和对话两个视图，发送结束时保存。

## 6. 完成标准

- 关掉对话栏再打开，列表还在，点进去能接着问。
- 带工具调用的对话继续后，模型仍能看到上次的工具结果。
- 删除后列表和库里都没有这一条。
- 保存失败时，当前页面的文字还在。
- Vite 预览不建库，也不报未处理的异常。
