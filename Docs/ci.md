# CI

`.github/workflows/ci.yml`

## Jobs

| Workflow | Job | 平台 | 內容 |
| --- | --- | --- | --- |
| CI | `test` | Ubuntu、Windows | Node 24、`npm ci`、`npm test` |
| CI | `docs` | Ubuntu | `docs:api:check`、changelogkit export 驗證、上傳 `build/api` |
| Pages | `deploy` | Ubuntu | 產生 `_site` 並部署到 GitHub Pages |

`npm test` 內含：

- `check:i18n`
- `check:actions`
- 各 workspace 測試

## Actions runtime

GitHub Actions 的 action 本身也要跑在 Node 24。目前使用：

| Action | Major | `action.yml` runtime |
| --- | --- | --- |
| `actions/checkout` | v7 | `node24` |
| `actions/setup-node` | v7 | `node24` |
| `actions/setup-python` | v7 | `node24` |
| `actions/upload-artifact` | v7 | `node24` |
| `actions/configure-pages` | v6 | `node24` |
| `actions/upload-pages-artifact` | v5 | `composite`（包 upload-artifact） |
| `actions/deploy-pages` | v5 | `node24` |

這些版本在 2026-12 以各 repo 的 `v7` tag 與 `action.yml` 的 `using: node24` 確認，不只看 release note。

## 防止退回舊 runtime

`npm run check:actions` 會掃 `.github/workflows/*.yml`：

- 已知 action 若 major 低於 `MINIMUM_MAJOR` 就失敗
- 新增 action 時，必須同步更新 `scripts/check-actions.mjs` 的 `MINIMUM_MAJOR`

`check:actions` 已納入 `npm test`，因此本機與 CI 都會檢查。

## Pages 前置條件

- Repo 的 Settings → Pages → Source 必須是 **GitHub Actions**。
- Pages 網址：`https://twhomegh.github.io/MemoryKit/`。
- workflow 會先跑 `npm run docs:api`，再用 changelogkit export `_site`；
  `_site/api-docs/memorykit/index.html` 必須存在才上傳。
- 上傳後用 `gh api .../artifacts?name=github-pages` 等待 artifact 可見，
  避免 GitHub artifact API 的短暫延遲讓 `deploy-pages` 查到 0 筆。
- workflow 權限需要 `actions: read` 才能查 artifact。
- Pages 分成 `build` 與 `deploy` 兩個 job；同一 job 內 upload 後立刻 `deploy-pages` 可能查到 0 筆，job 邊界能避開這個 artifact 服務延遲。
- export step 必須帶 `GITHUB_TOKEN`；否則 changelogkit 的 workflow health 無法查詢各 action 的 `action.yml`，頁面會全部顯示 Unknown。

檢查：

```powershell
gh api repos/TwhomeGH/MemoryKit/pages
gh run list --workflow pages.yml --limit 5
```

## 尚未做

- Actions 版本自動升級（Dependabot 或類似機制）
