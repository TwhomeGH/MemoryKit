# MemoryKit session 約定

這個 repo 使用 MemoryKit MCP server 作為跨 session 的記憶與工作日誌。

## 開始工作前

先呼叫：

```text
memory_status
memory_recall   { scope: "project:MemoryKit" }
memory_journal  { scope: "project:MemoryKit", limit: 10 }
```

確認目前事實、最近 episode 與未完成事項，再開始修改。

Codex 與 OpenCode 已有 hook／plugin 自動注入 resume；若這次沒有看到，仍照上述流程
手動呼叫。

## 工作期間

本地檢查優先：先跑相關測試、UI／DOM 或實機驗證，確認結果並回報；不要每次修改後立刻 `git push`。
除非使用者當次明確要求立即 push，否則先留在本機。

重要事件與決策使用：

```text
memory_observe
memory_fact_write
memory_fact_supersede
memory_link
```

只記錄可驗證、跨 session 仍成立的事實。不要記錄目前 branch、CI 狀態或檔案內容等
operational state；那些應即時讀取。

## 結束前

使用：

```text
memory_session_end
```

內容至少包含：

- 本次做了什麼
- 重要決策
- 未完成事項與下一步
- 相關 event IDs 或檔案

## 邊界

- 不把秘密、token、憑證寫進記憶。
- 不把推測寫成事實；不確定時留在 event 或 journal 摘要。
- 不可跨 scope supersede。
- MCP 只負責存取；是否真的接續，仍由 host 在 session 開始／結束時呼叫工具決定。
