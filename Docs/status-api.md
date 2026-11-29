# MemoryKit Status API

這份文件定義 daemon 的唯讀狀態 API，以及 CLI 與 Web 共用的 `StatusSnapshot` 契約。

目標：

- CLI 與 Web 不各自實作狀態邏輯
- 預設不暴露 payload／secret
- 預設只綁 localhost；LAN 必須明確開啟並帶 token
- v1 唯讀，不提供 prune／scope move／刪除

## 基本原則

- API 只由 daemon 提供；CLI 在 daemon 不可用時可降級直接讀 SQLite
- 所有回應都是 JSON；串流使用 SSE
- `apiVersion` 是整數；破壞性變更才升版
- 不提供任何寫入端點
- 預設不顯示 facts／episodes 的完整內容，只顯示 counts、title、summary

## 端點

| Method | Path | 用途 |
| --- | --- | --- |
| GET | `/healthz` | liveness；只回 `{ ok, uptimeMs }` |
| GET | `/api/version` | `apiVersion`、daemon 版本、schema 版本 |
| GET | `/api/status` | 完整 `StatusSnapshot` |
| GET | `/api/tasks` | queue／spool 任務列表，支援篩選 |
| GET | `/api/scopes` | scope 清單與 counts |
| GET | `/api/events` | 已 commit 的變更，支援 `sinceSeq` |
| GET | `/api/stream` | SSE：snapshot、task、event、warning、heartbeat |

### `/api/status`

回傳一份 `StatusSnapshot`。這是 CLI `status` 與 Web 首頁的主要資料。

### `/api/tasks`

Query：

| 參數 | 說明 |
| --- | --- |
| `state` | `queued`／`writing`／`spooled`／`failed`；可省略 |
| `scope` | 精確 scope；可省略 |
| `limit` | 預設 50，最大 200 |

回傳：

```jsonc
{
  "apiVersion": 1,
  "tasks": [
    {
      "opId": "op_01J...",
      "submitSeq": 1201,
      "state": "spooled",
      "scope": "project:oryx",
      "operation": "fact_write",
      "submittedAt": "2026-11-30T01:20:00.000Z",
      "startedAt": null,
      "attempts": 1,
      "preview": "rtmp.gop/idr_per_boundary = 2",
      "lastError": null
    }
  ]
}
```

- `preview` 最多 120 字元，套用 secret redaction
- 不提供完整 payload

### `/api/events`

Query：

| 參數 | 說明 |
| --- | --- |
| `sinceSeq` | 只回 seq 之後的變更 |
| `scope` | 精確 scope |
| `kind` | `event`／`fact`／`episode`／`link` |
| `limit` | 預設 50，最大 200 |

回傳：

```jsonc
{
  "apiVersion": 1,
  "fromSeq": 1200,
  "toSeq": 1205,
  "resyncRequired": false,
  "events": [
    {
      "seq": 1201,
      "type": "fact",
      "scope": "project:oryx",
      "id": "...",
      "summary": "rtmp.gop/idr_per_boundary",
      "recordedAt": "2026-11-30T01:20:01.000Z"
    }
  ]
}
```

若 `sinceSeq` 已超出 daemon 保留範圍，回 `resyncRequired: true`，呼叫者應重新抓 `/api/status`。

## StatusSnapshot

```jsonc
{
  "apiVersion": 1,
  "generatedAt": "2026-11-30T01:20:00.000Z",
  "degraded": false,
  "daemon": {
    "version": "0.1.0",
    "startedAt": "2026-11-30T00:00:00.000Z",
    "uptimeMs": 4800000,
    "pid": 12345,
    "healthy": true
  },
  "db": {
    "path": "H:\\MemoryKit\\data\\memory.db",
    "bytes": 122880,
    "schemaVersion": 5,
    "wal": true,
    "archive": {
      "at": "2026-11-29T08:13:55.242Z",
      "path": "H:\\MemoryKit\\data\\archives\\..."
    }
  },
  "queue": {
    "depth": 3,
    "limit": 1000,
    "submitted": 1205,
    "committed": 1202,
    "rejected": 0,
    "oldestMs": 120
  },
  "spool": {
    "bytes": 0,
    "limit": 268435456,
    "files": 0,
    "deadLetters": 0,
    "oldestMs": null
  },
  "commit": {
    "seq": 1202,
    "lastCommitAt": "2026-11-30T01:19:59.000Z"
  },
  "writes": {
    "total": 1205,
    "committed": 1202,
    "failed": 1,
    "busy": 2,
    "p50Ms": 2.1,
    "p95Ms": 18.4,
    "perMinute": 42
  },
  "scopes": [
    {
      "id": "project:oryx",
      "facts": 1,
      "episodes": 0,
      "events": 2,
      "lastActivityAt": "2026-11-30T01:20:00.000Z"
    }
  ],
  "intents": [
    {
      "scope": "project:oryx",
      "sessionId": "ses_b",
      "task": "分析 double IDR",
      "startedAt": "2026-11-30T01:15:00.000Z",
      "leaseUntil": "2026-11-30T01:30:00.000Z",
      "stale": false
    }
  ],
  "warnings": [
    {
      "code": "SPOOL_HIGH",
      "severity": "warning",
      "message": "spool usage above 80%"
    }
  ]
}
```

### 欄位規則

- `degraded: true` 表示資料不完整，例如 daemon 剛啟動、DB 暫時不可讀
- `healthy` 由 daemon 判斷：DB 可讀、queue／spool 未過高、dead-letter 未快速增加
- `scopes` 最多回 200 筆；超過以 `scopesTruncated: true` 標記
- `intents` 只回未過期或最近 24 小時的項目
- `warnings` 是給人或 agent 的可行動訊息，不是 log
- 所有時間是 ISO 8601 UTC

## SSE `/api/stream`

事件型別：

| event | data | 時機 |
| --- | --- | --- |
| `snapshot` | `StatusSnapshot` | 連線建立、狀態大幅變化 |
| `task` | `Task` | 任務狀態改變 |
| `event` | `ChangeEvent` | 新 commit |
| `warning` | `Warning` | 新警告 |
| `heartbeat` | `{ at }` | 每 15 秒 |

規則：

- snapshot 最多每秒一次；相同內容不重送
- task／event 可合併，避免高頻風暴
- 連線建立時先送一次 `snapshot`
- 斷線後 client 用 `sinceSeq` 補齊；超出保留範圍就要求 resync

## CLI 對應

| CLI | API | 降級 |
| --- | --- | --- |
| `memorykit status` | `/api/status` | 直接讀 SQLite，標 `degraded: true` |
| `memorykit status --watch` | `/api/stream` | 輪詢 SQLite，無 queue／pending |
| `memorykit status --json` | `/api/status` | 同上 |
| `memorykit tail` | `/api/stream` | 只顯示已 commit 資料 |
| `memorykit tail --tasks` | `/api/tasks`／stream | 顯示 unavailable |

`tail` 預設不印 payload，只印：

```
seq 1201  fact     project:oryx  rtmp.gop/idr_per_boundary
seq 1202  task     spooled       project:oryx  fact_write
```

## Web 對應

- 首頁：`/api/status` 顯示狀態卡與 warnings
- 任務頁：`/api/tasks`＋SSE `task`
- 事件頁：`/api/events`＋SSE `event`
- 全部唯讀
- 不提供任何 mutation 按鈕

## 認證與綁定

- 預設 `127.0.0.1:8787`
- `--lan` 才綁 `0.0.0.0`
- LAN 必須設定 `MEMORYKIT_DASHBOARD_TOKEN`
- 使用 `Authorization: Bearer <token>`；不接受 query string token
- 預設關閉 CORS；需要時只允許明確 origin
- 不提供 TLS；LAN 建議放在反向代理後
- 預設不顯示 payload；`--show-content` 只允許 localhost

## 錯誤格式

```jsonc
{
  "error": {
    "code": "SPOOL_FULL",
    "message": "spool is full",
    "retryAfterMs": 5000
  }
}
```

| code | 意義 |
| --- | --- |
| `UNAUTHORIZED` | 缺少或錯誤 token |
| `NOT_READY` | daemon 尚未完成啟動 |
| `DB_UNAVAILABLE` | DB 無法讀取 |
| `SPOOL_FULL` | spool 已滿 |
| `RATE_LIMITED` | 查詢過於頻繁 |

## 限制

- v1 沒有歷史查詢；只看目前狀態與最近事件
- v1 沒有跨機器同步
- v1 沒有寫入端點
- SQLite 仍是唯一真相；API 只是視圖
- 不保證 snapshot 與所有 counters 同一瞬間；`generatedAt` 是最後取樣時間

## 實作順序

1. daemon 內部先產生 `StatusSnapshot`
2. CLI `status` 直接呼叫同一函式（daemon 未上線時可降級）
3. 加 `/api/status`、`/api/tasks`、`/api/events`
4. 加 SSE
5. Web 靜態頁
6. LAN token／反向代理
