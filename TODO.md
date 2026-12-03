# MemoryKit TODO

## Phase 1：Core 基座

- [x] 建立 npm workspace 與 `@memorykit/core`
- [x] SQLite schema：`scopes`／`events`／`facts`／`links`
- [x] `appendEvent()` append-only 事件
- [x] `writeFact()` 版本化與 `supersedes`
- [x] `recall()` scope／關鍵字／`asOf`
- [x] `link()` 與 `exportJson()`
- [x] 檔案持久化、scope 隔離、supersede 測試
- [x] Core 初始 commit
- [x] Schema migration 版本化機制（`schema_migrations` ledger、基線與 downgrade 保護）
- [x] 錯誤類型與輸入驗證整理
- [x] 補 `valid_from` 未來事實與 supersede 衝突測試
- [x] 共用 scope resolver：repo root、worktree、精確匹配與近似提示
- [x] scope canonical 小寫（trim + NFC + lowercase）與 v5 migration
- [x] scope alias：`scope-alias` 新增／列出／移除
- [x] 寫入 `project:oryx` double-IDR 觀測（`same-key` 連到 `domain:rtmp`）

## Phase 2：工作日誌

- [x] `episodes`：一段時間的事件摘要
- [x] journal 作為 derived view，可由 `renderJournal()` 產生
- [x] `journal.today`／`journal.range` 的專用查詢介面（含時區日界線）
- [x] journal entry 回指來源 event
- [x] 接入 `changelogkit`：`.changelog.toml` 與 `Docs/ChangeHistory.md`
- [ ] 與 changelogkit 的變更歷史建立 semantic link，不重複內容

## API 參考

- [x] 以 JSDoc 註解為來源，評估 TypeDoc 或 JSDoc CLI 產生 HTML（TypeDoc spike 通過；JSDoc CLI 對 `.mjs` 回 no input files）
- [x] 將產物接到 changelogkit 的 `[[tool.changelog.api]]` 子站
- [x] 加入 API 文件產生與連結測試（`docs:api:check`）
- [x] changelogkit 文件分組：14 份文件分成 guide／design／ops／dev
- [x] 使用者設定檔：`~/.memorykit/config.json`、`memorykit config show|set`
- [x] Dashboard 設定頁：LAN／host／port／localTrust／trustProxy，live rebind＋失敗回滾
- [x] MCP 16 個工具補上四個 annotations hints，並加 `tools/list` 測試

## Phase 3：MCP Adapter

- [x] 建立 `@memorykit/mcp`
- [x] 只呼叫 core API，不直接寫 SQL
- [x] 最小工具：`memory_observe`／`memory_recall`／`memory_fact_write`／`memory_fact_supersede`／`memory_journal`／`memory_session_end`／`memory_link`／`memory_status`
- [x] MCP 重啟後仍讀同一個 SQLite
- [x] 補 MCP process restart 整合測試
- [x] Codex MCP 設定註冊
- [x] Codex 實際接入與跨 session 驗收（0.172.0＋gpt-6-astra）
- [x] OpenCode 實際接入與跨 session 驗收（deepseek/deepseek-flash）
- [x] `memorykit resume` 共用 context 輸出（CLI + core）
- [x] Codex `SessionStart` hook 自動注入
- [x] OpenCode plugin 自動注入
- [x] OpenCode plugin 改為自包含 `dist/index.js` bundle；doctor 檢查 entry／bundle／鮮度
- [x] CLI 改為自包含 `dist/index.mjs` bundle；global tarball 安裝不依賴 npm link
- [x] `memorykit info`：build time、git revision、channel、status API／schema／MCP protocol
- [x] 跨專案 scope：MCP 由 cwd 的 repo root 推導（移除硬編碼 MEMORYKIT_PROJECT）
- [x] `memorykit doctor`：DB／scope／MCP／hook 唯讀檢查（`--json`）
- [x] session 結束自動 journal（Codex Stop／SessionEnd；OpenCode experimental.idle）
- [x] Codex Stop／SessionEnd 事件擷取
- [x] Codex hook 自動 journal：turn.summary → episode 建立／append（source codex-hook，不解析 transcript、不產生 facts）
- [x] 全域 instruction：Codex／OpenCode 的 session_end 不變量

## 安裝與跨平台（daemon 穩定後）

- [x] 目前以 git clone＋npm workspace 開發，不 publish
- [x] 預設資料目錄 `~/.memorykit`（三平台一致）
- [ ] npm publish／`npm install -g`（移除 private、補 files／版本）
- [ ] macOS／Linux hook wrapper 與 doctor platform-aware 檢查
- [ ] `~/.memorykit` 0700、DB 0600 權限
- [ ] daemon Unix socket 路徑長度、權限與 stale 清理
- [ ] Homebrew／apt 評估（可選）

## 中控台與可觀測性

- [x] 共用 StatusSnapshot schema 與 apiVersion（CLI／Web 同一份）
- [x] core StatusSnapshot 產生器（DB／scopes／archive／intents）
- [x] daemon 唯讀 status API：status／tasks／scopes／events（SSE：snapshot／task／heartbeat）
- [x] SSE commit `event`、sinceSeq replay
- [x] spool task 併入 tasks
- [x] daemon core：singleton、JSON Lines IPC、queue、pending overlay（Phase 1a）
- [x] MCP proxy 到 daemon（Phase 1b）：write／status／pending
- [x] MCP 讀取全部走 daemon（read ops＋session 查詢；status 保留 degraded fallback）
- [x] `memory_recall` 支援 `includePending` 與 `minCommitSeq`（C5／C7）
- [x] daemon auto-start（`ensureDaemon`）
- [x] `memorykit service start|stop|status|restart` 總開關
- [x] daemon client 自動重連（下一次 request）
- [x] queue 滿 spool（`acceptSpooled: true`）、dead-letter、自動 replay
- [x] spool 全域上限 64 MB、`SPOOL_FULL`
- [x] daemon 結構化日誌、輪替、`memorykit logs`、doctor `logs.errors`
- [x] host 日誌集中：`logs/host.jsonl`（Codex hook、OpenCode plugin）、`logs --source`
- [x] 錯誤回報包 `memorykit report`（manifest／info／status／doctor／全層級 logs＋summary／spool，去識別化）
- [x] `memorykit inspect`：report／JSONL 本機唯讀診斷檢視器（hash 驗證、篩選、context）
- [x] `opId` 冪等表（schema v6：`applied_ops`；資料與冪等紀錄同一 transaction）
- [x] `applied_ops` 保留策略：`memorykit applied-ops prune`（預設 dry-run、保留 spool opId）
- [x] Codex hooks／MCP 實機驗證：hooks 經 daemon，queue 3/3、failed 0
- [x] 實務併發驗證：Codex + OpenCode + CLI 少量同時寫入（不刻意開大量 session）
- [x] CLI `memorykit status --watch`（無 port、可腳本）
- [x] CLI `memorykit tail`（events／tasks polling，--scope／--kind／--json）
- [x] Web dashboard（唯讀靜態頁；預設 127.0.0.1:19322）
- [x] Web memory browser：`/api/memory`＋scope detail（Facts／Episodes／Events）＋cursor pagination＋單筆詳情
- [x] i18n baseline：core catalog（zh-TW／en）、dashboard 切換、`check:i18n`
- [ ] CLI 人類輸出與 `--help` 接入 i18n
- [x] LAN 存取／per-device token（TLS 由反向代理）
- [x] Dashboard port 預設 19322；`--port`／`MEMORYKIT_DASHBOARD_PORT` 可覆寫
- [x] GitHub Pages deploy workflow（TypeDoc＋changelogkit `_site`）
- [x] 配對碼＋per-device token（只存 hash、一次性、嘗試次數限制）
- [x] device 列表／單筆撤銷／revoke-all（CLI＋本機 HTTP admin API）
- [x] queue／spool／dead-letter／commit seq／latency 指標（in-memory 最近 1000 筆；status／CLI／dashboard）
- [ ] 預設不顯示 payload／secret，只顯示 counts 與 titles
- [x] 反向代理 TLS 部署說明（`Docs/dashboard-lan.md`）
- [x] Dashboard devices 管理頁（本機 admin：列 device、產生配對碼、替換、撤銷）
- [x] 替換既有 device：配對成功同 transaction 撤銷舊 token（schema v9）
- [x] Dashboard 認證稽核：配對／撤銷寫入 `dashboard_auth_audit`，CLI `dashboard audit`
- [x] Dashboard devices 頁顯示最近 20 筆認證活動
- [x] Dashboard Build 卡片＋`/api/version` 顯示 revision／channel／builtAt／MCP protocol
- [x] Dashboard 任務頁顯示最近完成與耗時（`/api/tasks` recent ring）

## 後續

- [ ] 跨 session consolidation：批次歸納、去重、衝突處理
- [ ] FTS5 或 embedding（先確定資料模型再開）
- [x] 最小 `@memorykit/cli`：`resume`／`status`
- [x] Session consolidation：events → draft episode（去重、來源連結、session 去重）
- [x] MCP `memory_consolidate` 與 `memory_session_end` 的 sessionId 去重
- [x] Session episode provenance：建立／後續事件自動連結、`episode.link_events`
- [x] `episode merge`：dry-run／archive＋transaction apply，支援唯一前綴
- [x] Session 中途 `session_end` 的語義：綁定 active session、拒絕未綁定 episode、處理追加事件
- [x] Episode 時間窗：由 session events 推導、晚到事件擴張、`episode repair-windows` 維修
- [x] 既有 episode append：`memory_session_end` 合併新摘要、擴張時間窗、補事件，不建立第二個 episode；`episode append` CLI
- [x] 跨專案 lookup：`memory_projects` + 有界的 `memory_search`
- [x] `memorykit archive`：快照＋manifest＋hash 驗證，不刪資料
- [x] 跨 session rollup：`memory_rollup`／CLI `rollup`／`resume --rollup-days`
- [x] Retention／prune：schema v4 payload offload＋`restore-payloads`
- [x] 關聯讀取：`memory_related`（links／provenance／same-key／shared token）＋ search `suggestedScopes`
- [x] 寫入時自動建立精確引用 link（commit／artifact／已存在的 project scope）
- [x] `domain:` scope 支援（自動 link、`memory_related`）
- [x] `memorykit audit`：跨 scope 同 key、跨 scope link、未整併 session（唯讀）
- [x] 一致性契約文件（`Docs/consistency.md`）
- [x] daemon／IPC 契約（`Docs/daemon.md`）
- [x] `BEGIN IMMEDIATE`＋`busy_timeout`（C1–C4 強化）
- [x] `domain:media`／`domain:rtmp` 基礎事實
- [x] 主題式長期 digest v1：`memory_digest`／`memorykit digest`（唯讀分組）
- [x] 主題式 digest v1.1：重複 episode 分組、same-key 觀察與 theme summary
- [ ] 主題式 digest 的語意歸納（需人工確認）
- [ ] 自動排程 archive／prune（目前為明確指令）
- [x] CLI 匯出／匯入（merge）
- [ ] 定期備份／排程
- [ ] 敏感資料 redaction 與 visibility 規則
