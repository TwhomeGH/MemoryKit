# MemoryKit 一致性契約

這份文件定義多個 host／session 同時使用同一個 MemoryKit DB 時，寫入與讀取的可見性保證。

目標不是「A 永遠知道 B 正在做什麼」，而是讓每個 client 清楚知道：

- 什麼時候寫入才算真的成立
- 什麼時候讀到的資料是最新 committed 狀態
- 什麼時候需要等待，什麼時候只能看到舊資料
- 哪些事情 MemoryKit 不保證

## 名詞

| 名詞 | 定義 |
| --- | --- |
| write | 一次 `memory_observe`／`memory_fact_write`／`memory_session_end` 等寫入 |
| commit | SQLite transaction 成功提交，資料進入 durable state |
| ack | 寫入 API 回傳成功；本契約要求 ack 必須發生在 commit 之後 |
| seq | 全域遞增的 commit 序號；未來由 daemon 或 `meta.last_seq` 提供 |
| snapshot | 某個 seq 下的已提交狀態 |
| intent | 表示「某人正在做某事」的事件，例如 `work.started` |
| stale | 讀取結果落後於呼叫者要求的 seq |

## 保證層級

| 層級 | 保證 | 目前狀態 |
| --- | --- | --- |
| C0 | **Scope 隔離**：讀寫只作用於指定 scope；跨 scope 必須明確搜尋或關聯 | 已實現 |
| C1 | **Durable ack**：write 回傳成功時，資料已 commit | 已實現 |
| C2 | **Read-your-writes**：同一 client 在 ack 後可讀到自己的寫入 | 已實現（MCP read tool 經 daemon；direct mode 除外） |
| C3 | **Monotonic reads**：同一 client 不會讀到比之前更舊的 committed 狀態 | 已實現（單一 daemon＋單一讀取連線） |
| C4 | **No dirty reads**：reader 不會看到未 commit 或部分寫入 | 已實現（WAL） |
| C5 | **Freshness barrier**：`read(minSeq)` 可等待到指定 seq，逾時明確回報 stale | 已實現（daemon read `minCommitSeq`） |
| C6 | **Intent visibility**：B 若先寫 `work.started`，A 可看到 B 正在做什麼 | 部分（事件機制已有，慣例未定） |
| C7 | **Queued visibility**：已送入 daemon queue 但未 commit 的 fact 可由 `includePending` 讀取，且標記 `pending: true` | 已實現（`memory_recall`） |

## 寫入契約

1. **ack = commit**
   - 寫入 API 只有在 SQLite commit 成功後才回傳成功。
   - 不接受「已排進 queue」就回 OK；queue 只存在於 daemon 的內部實作。
   - commit 失敗時回傳錯誤，呼叫者可重試。

2. **單次寫入是原子的**
   - fact 與 supersede 更新、episode 與 `episode_events`、event 與 auto-link 都在同一個 transaction。
   - 不會出現「fact 寫了、supersede 沒寫」的半套狀態。

3. **衝突要明確**
   - 同一 scope、同一 `subject/predicate` 的併發 supersede，只允許一個成功；另一個回 `ConflictError`。
   - 不用 last-write-wins 掩蓋衝突。

4. **寫入順序**
   - 目前由 SQLite 的單一 writer 序列化。
   - 未來 daemon 也維持單一 writer；queue 的順序就是 commit 順序。
   - 不保證不同 client 的寫入按照「開始時間」排序，只保證 commit 順序。

5. **SQLite 鎖定策略**
   - 寫入 transaction 使用 `BEGIN IMMEDIATE`，在 transaction 開始就取得 write lock，避免 deferred transaction 的升級衝突。
   - `PRAGMA busy_timeout` 預設 5000ms；競爭者最多等待 5 秒，而不是立刻回 `SQLITE_BUSY`。
   - transaction 必須短：不要在 write transaction 內做檔案 I/O、網路呼叫或等待使用者。
   - `busy_timeout` 是等待上限，不是避免鎖；鎖仍然存在，只是有界排隊。

## 讀取契約

1. **預設讀取最新 committed snapshot**
   - 不保證看到其他 client 尚未 commit 的寫入。
   - 不保證看到其他 client 尚未寫入的「進行中工作」。

2. **Read-your-writes**
   - 同一個 client 在自己的 write ack 之後，下一次讀取必須看到該寫入。

3. **Monotonic reads**
   - 同一個 client 以 `lastSeq` 記錄看過的狀態，不應退回更舊的 seq。
   - 重新連線後可重新取得最新 seq，不保證跨 process 的 session 記憶。

4. **多查詢 derived view 的界線**
   - `resume`、`search`、`audit` 由多個 SELECT 組成；目前不保證跨表是同一個 snapshot。
   - 若需要嚴格 snapshot，必須用 read transaction 或 daemon 的 seq snapshot。
   - 這是已知限制，不是「已保證」的事項。

5. **Freshness barrier（C5，已實現）**
   - `read({ minSeq })` 等待直到觀察到 `seq >= minSeq`。
   - 逾時回傳 `{ stale: true, observedSeq }`，不假裝成功。
   - 只保證「已送出的寫入」；不保證 B 尚未送出的工作。

6. **Delta 讀取（未來）**
   - `read({ sinceSeq })` 回傳 seq 之後的變更，用於訂閱或增量同步。
   - 需要每筆變更都有 seq；目前 schema 尚未提供。

## Intent 契約

A 要知道 B「正在做什麼」，不能靠資料庫猜。生產者必須主動寫 intent：

```jsonc
memory_observe {
  "kind": "work.started",
  "payload": {
    "sessionId": "ses_b",
    "task": "分析 double IDR",
    "scope": "project:oryx",
    "leaseUntil": "2026-11-30T01:00:00.000Z"
  }
}
```

完成時：

```jsonc
memory_observe {
  "kind": "work.finished",
  "payload": {
    "sessionId": "ses_b",
    "task": "分析 double IDR",
    "outcome": "duplicate keyframe trigger"
  }
}
```

規則：

- intent 是 append-only event，不是 fact；不進 `recall` 的長期事實。
- `work.started` 沒有對應 `work.finished` 時，`audit` 應列為 stale intent（未來）。
- A 看到 `work.started` 才能說「B 正在做 X」；沒看到就只能說「目前沒有 B 的進行中紀錄」。
- 不保證 intent 即時；只保證 commit 後可見。

## 目前實作對照

| 項目 | 現況 |
| --- | --- |
| Transport | MCP stdio，每個 host 一個子程序；沒有 port |
| DB | SQLite，WAL，`foreign_keys=ON` |
| 寫入 | 同步 commit；`writeFact`／`createEpisode` 等 transaction |
| 讀取 | 直接 SELECT 最新 committed；WAL 允許並行 reader |
| seq | 尚未有全域 commit seq |
| barrier | 尚未有 `minSeq` |
| intent | 可用任意 `memory_observe`，但尚未成為慣例 |
| 併發 | SQLite 單一 writer；`busy_timeout=5000`；寫入 transaction 使用 `BEGIN IMMEDIATE` |

## 未來 daemon 設計

如果之後量到持續的 `SQLITE_BUSY` 或需要 C5：

```text
clients
  │ local IPC（named pipe／Unix socket；不用 TCP port）
  ▼
MemoryKit daemon
  ├─ write queue（單一 writer）
  ├─ commit seq
  ├─ read snapshot／waitForSeq
  └─ SQLite（真相）
```

- 寫入：queue → BEGIN IMMEDIATE → commit → 回 ack＋seq
- 讀取：不進 write queue；讀最新 committed，或等到指定 seq
- cache：只能是 derived cache，不能當真相；重啟可重建
- 不把 Valkey／Redis 當主要儲存；MemoryKit 的價值是 durable append-only

## 不保證的事

- A 一定知道 B 尚未 commit 或尚未寫入的工作
- 跨 client 的即時 presence
- 多查詢 derived view 的跨表 snapshot
- 多機器同步
- 寫入按照「開始時間」排序
- 無上限的歷史保留（需 archive／prune）

## C14 寫入冪等

每個寫入可帶 `opId`。daemon 在與資料同一個 SQLite transaction 內寫入
`applied_ops(op_id, operation, scope_id, result_json, applied_at, commit_seq)`：

- 第一次：執行寫入，commit 資料與 `applied_ops`。
- 相同 `opId` 再次送到 daemon 或從 spool replay：直接回傳原結果，不建立第二筆。
- 未帶 `opId`：queue 自動產生；不保證跨請求冪等。
- `commit_seq` 目前保留 NULL；seq 由 daemon 記憶體維護。

這解決了「commit 成功、但 spool 行尚未移除時 crash」的重複寫入問題。

## 邊界案例

| 情境 | 行為 |
| --- | --- |
| B 送出寫入，尚未 commit | A 看不到；B 的 ack 也還沒發生 |
| B commit 後 crash | 資料仍在；B 可重讀 |
| B 寫入失敗 | 不應有 ack；transaction rollback |
| B 的寫入在 queue 中 | A 預設看不到；需要 C5 才能等 |
| B 尚未寫 intent | A 無法知道 B 在做什麼；這是生產者責任 |
| 兩個 supersede 同時發生 | 一個成功、一個 ConflictError |
| 寫入 commit 後、spool 行移除前 crash | 同 `opId` replay 回傳原結果，不重複 |
| 多個 host 同時寫 | SQLite 序列化；未來 daemon 排隊 |

## 實作順序

1. 已落實 `BEGIN IMMEDIATE`＋`busy_timeout`，確認 C1–C4
2. 定義 intent kind 與 `audit` stale intent 檢查
3. 若需要 C5，再引入 seq；可先做 daemon 外的 `meta.last_seq`
4. 量到持續競爭或讀取延遲，才做 single-writer daemon
5. cache 最後做，且只做 derived cache
