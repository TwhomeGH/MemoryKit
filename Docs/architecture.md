# 架構

```text
host / plugin / CLI
        │
        ▼
   memory-mcp adapter       （薄層；不寫 SQL）
        │
        ▼
   @memorykit/core          （事件、事實、關聯、recall）
        │
        ▼
     SQLite（WAL）           （本機、可攜、不需要常駐服務）
```

## 分層

| 層 | 責任 |
| --- | --- |
| Event log | 發生過什麼；append-only；不可原地修改 |
| Fact store | 濃縮後的事實；有來源事件與 `supersedes` |
| Episode／journal | 從事件與事實派生的視圖（Phase 2） |
| Adapter | MCP、CLI、host 整合；不擁有 schema |

## 不變條件

- Event 不原地修改。
- Fact 不刪除，只 supersede。
- 不可以跨 scope supersede。
- MCP 不直接寫 SQL，只呼叫 core API。
- 目前 branch、CI 狀態、檔案內容等 operational state 不存成耐久事實；需要時即時讀取。

## Scope

```text
personal
  └─ workspace
       └─ project
            └─ session
```

Scope 用 identity，不用磁碟路徑。例如專案應使用 repository 的穩定識別，而不是
`C:\...` 或 `H:\...` 這種絕對路徑。

## 後續階段

1. `episodes`／journal：從事件派生的工作日誌。
2. `packages/mcp`：只依賴 core 的 MCP adapter。
3. consolidation：批次歸納、去重、衝突處理。
4. 選配 FTS5／embedding：先有明確資料模型，再加語意檢索。
