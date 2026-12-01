# API 參考產生方式

## 決策

使用 **TypeDoc** 作為 API HTML 產生器，不以 JSDoc CLI 為第一選擇。

原因：

- repo 是 ESM workspace，原始碼是 `.mjs`
- TypeDoc 透過 TypeScript compiler 解析 JSDoc，跨模組與型別連結較完整
- TypeDoc 內建搜尋、導覽與型別頁
- JSDoc CLI 對 `.mjs` 的輸入處理較弱

實際嘗試 JSDoc CLI：

```powershell
npx --yes jsdoc packages/core/src/index.mjs -d Docs/jsdoc-spike
npx --yes jsdoc --recurse packages/core/src -d Docs/jsdoc-spike
```

兩次都回：

```text
There are no input files to process.
```

JSDoc CLI 對目前 `.mjs` 原始碼沒有直接納入輸入；若要使用必須改副檔名或另外產生 `.js` wrapper，會增加維護成本。

## 正式設定

```text
typedoc.json           entry points 與輸出設定
typedoc.tsconfig.json  allowJs 與 include
build/api/             HTML 產物；不進 git
```

Entry points：

- `packages/core/src/index.mjs`
- `packages/cli/src/index.mjs`
- `packages/daemon/src/index.mjs`
- `packages/mcp/src/index.mjs`

輸出：

```text
build/api/index.html
build/api/modules/core_src.html
build/api/modules/cli_src.html
build/api/modules/daemon_src.html
build/api/modules/mcp_src.html
```

## 指令

```powershell
npm run docs:api
npm run check:api
npm run docs:api:check
```

`docs:api:check` 會先產生 HTML，再檢查：

- `build/api/index.html` 存在
- 四個 module 頁面存在
- `.changelog.toml` 有 `[[tool.changelog.api]]`
- API html 路徑與 mount 已設定

## CI

`.github/workflows/ci.yml`：

- `test` matrix：Ubuntu + Windows、Node 24、`npm test`
- `docs`：`npm run docs:api:check`
- Actions 使用 `checkout`／`setup-node`／`setup-python`／`upload-artifact` v7（`node24`），並由 `check:actions` 防止退回舊 runtime
- 安裝 changelogkit 後執行 `changelogkit export`，確認 `api-docs/memorykit/index.html`
- 上傳 `build/api` artifact

完整 CI 說明見 `Docs/ci.md`。

## changelogkit 掛載

`.changelog.toml` 使用：

```toml
[[tool.changelog.api]]
id = "memorykit"
title = "MemoryKit API"
html = "build/api"
mount = "memorykit"
order = 10
embed = true
```

本機 `changelogkit serve` 會把 TypeDoc HTML 掛在：

```text
/api-docs/memorykit/
```

靜態 export 時 `embed = true` 會把 `build/api` 複製到站內。

## SPIKE 歷史

早期先以 core-only spike 驗證 `.mjs` 與 JSDoc：

```text
Docs/api-spike/
48 files
約 767 KB
0 errors
```

Spike 已不再使用；`Docs/api-spike/` 不進 git。

## 後續

- 若有 `@internal` 或測試檔出現在文件，正式設定再加 exclude
- 之後可補 `kind = "typedoc"` 作為未來深連結 adapter 的提示
