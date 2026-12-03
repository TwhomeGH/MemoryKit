# Dashboard LAN 與 TLS

MemoryKit dashboard 預設只綁 `127.0.0.1:19322`。要從手機／平板使用，有兩種路徑：

1. **反向代理 TLS**（同主機 Caddy／Nginx，建議）
2. **Tailscale／WireGuard 等私有網路**

不要直接把未加密的 dashboard 暴露到公網。

## 反向代理（同主機）

daemon 留在 loopback，由 Caddy／Nginx 對外提供 HTTPS：

```text
手機／平板 ── HTTPS ──> Caddy/Nginx ── HTTP ──> 127.0.0.1:19322
```

啟動 daemon 時必須關閉 localhost 信任，否則代理送來的請求會被當成 `127.0.0.1` 本機請求：

```powershell
$env:MEMORYKIT_DASHBOARD_LOCAL_TRUST = "0"
$env:MEMORYKIT_DASHBOARD_TRUST_PROXY = "1"
memorykit service restart
```

- `MEMORYKIT_DASHBOARD_LOCAL_TRUST=0`：連 loopback 也必須有 device cookie；這是反向代理模式的必要設定。
- `MEMORYKIT_DASHBOARD_TRUST_PROXY=1`：只在代理傳 `X-Forwarded-Proto: https` 時把 cookie 加上 `Secure`。
- 不要同時開放 `--lan` 與反向代理；代理模式只需要 loopback。
- `MEMORYKIT_DASHBOARD_HOST` 保持預設 `127.0.0.1`。

### Caddy

```caddyfile
memory.example.com {
    reverse_proxy 127.0.0.1:19322
}
```

Caddy 會自動申請憑證；SSE 由 Caddy 預設串流，不需要額外設定。

### Nginx

```nginx
server {
    listen 443 ssl http2;
    server_name memory.example.com;

    ssl_certificate     /etc/letsencrypt/live/memory.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/memory.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:19322;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;

        # SSE 不能緩衝，否則事件不會即時送達。
        proxy_buffering off;
        proxy_read_timeout 1h;
    }
}
```

## 配對

反向代理啟動後，在**主機**產生配對碼：

```powershell
memorykit dashboard pair --db H:\MemoryKit\data\memory.db --label "平板"
```

如果平板已配對過但 cookie 掉了，先產生替換碼；新配對成功後才會撤銷舊裝置：

```powershell
memorykit dashboard pair --db H:\MemoryKit\data\memory.db --label "平板" --replace <舊 device-id>
```

手機開：

```text
https://memory.example.com/pair
```

輸入配對碼。cookie 會是：

```text
HttpOnly; SameSite=Strict; Secure
```

之後 dashboard 與 `/api/*` 都使用同一個 cookie；撤銷後下一個請求立即 401。

## Tailscale／WireGuard

若不想配置憑證，可只在私有網路開放：

```powershell
$env:MEMORYKIT_DASHBOARD_HOST = "100.x.y.z"   # Tailscale IP
memorykit service restart
```

- 遠端請求不是 loopback，仍然需要配對 cookie。
- WireGuard／Tailscale 已加密傳輸；不要另外把 port 轉發到公網。
- 若使用 Tailscale Serve／Funnel，請先確認其 TLS 終止行為；Funnel 等於公開網路，必須確保 `LOCAL_TRUST=0`。

## 常見錯誤

| 現象 | 原因 |
| --- | --- |
| 代理後所有人都直接進入 dashboard，不用配對 | 沒有設 `MEMORYKIT_DASHBOARD_LOCAL_TRUST=0`，代理請求被當成本機 |
| 配對成功但 cookie 沒有 `Secure` | 代理沒傳 `X-Forwarded-Proto: https`，或沒有設 `MEMORYKIT_DASHBOARD_TRUST_PROXY=1` |
| SSE 一段時間後停止 | Nginx 開了 buffering 或 read timeout 太短 |
| 手機無法連線 | daemon 只綁 loopback，且代理沒有對外監聽；或防火牆未開 443 |

## 不要做

- 不要把 `19322` 直接映射到公網。
- 不要在 query string 放 token。
- 不要關閉 `SameSite` 或 `HttpOnly` 來「方便除錯」。
- 不要把 `MEMORYKIT_DASHBOARD_LOCAL_TRUST=1` 當成反向代理模式的預設值。
