import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { spawn } from "node:child_process";

const REPORT_FILES = [
  "manifest.json",
  "info.json",
  "status.json",
  "doctor.json",
  "logs.summary.json",
  "spool.json",
  "config.redacted.json",
];

function readText(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function readJson(path) {
  const text = readText(path);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function sha256(path) {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return null;
  }
}

function parseJsonl(text, source) {
  const entries = [];
  const lines = String(text ?? "").split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (line === "") continue;
    try {
      const entry = JSON.parse(line);
      if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        entries.push({
          ...entry,
          source: entry.source ?? source,
          line: index + 1,
        });
      }
    } catch {
      // 壞行不影響其他日誌；viewer 只顯示可解析的 JSONL。
    }
  }
  return entries;
}

function sourceName(path) {
  return basename(path).replace(/\.jsonl$/i, "");
}

function loadInputs(inputs) {
  const paths = Array.isArray(inputs) ? inputs : [inputs];
  const entries = [];
  const reports = [];
  for (const raw of paths) {
    const path = resolve(raw);
    if (!existsSync(path)) {
      throw new Error(`inspect input does not exist: ${path}`);
    }
    const stat = statSync(path);
    if (stat.isDirectory()) {
      const report = {};
      for (const name of REPORT_FILES) {
        if (name === "logs.summary.json") continue;
        report[name.replace(/\.json$/, "")] = readJson(join(path, name));
      }
      const manifest = report.manifest;
      const verification = [];
      if (manifest?.files && typeof manifest.files === "object") {
        for (const [key, file] of Object.entries(manifest.files)) {
          const actual = sha256(join(path, file.name));
          verification.push({
            key,
            name: file.name,
            expected: file.sha256 ?? null,
            actual,
            ok: actual !== null && actual === file.sha256,
          });
        }
      }
      const logs = parseJsonl(readText(join(path, "logs.jsonl")), "report");
      entries.push(...logs);
      reports.push({
        path,
        kind: "report",
        report,
        verification,
        logCount: logs.length,
      });
      continue;
    }
    const text = readText(path);
    if (text === null) throw new Error(`inspect input is not readable: ${path}`);
    const source = sourceName(path);
    entries.push(...parseJsonl(text, source));
    reports.push({ path, kind: "logs", source, logCount: entries.length });
  }
  entries.sort(
    (a, b) =>
      String(b.ts ?? "").localeCompare(String(a.ts ?? "")) ||
      Number(b.line ?? 0) - Number(a.line ?? 0),
  );
  return { paths, entries, reports };
}

function countBy(entries, key) {
  const counts = new Map();
  for (const entry of entries) {
    const value = entry[key] ?? "unknown";
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
    .map(([name, count]) => ({ name, count }));
}

function logSummary(entries) {
  return {
    total: entries.length,
    window: {
      from: entries.at(-1)?.ts ?? null,
      to: entries[0]?.ts ?? null,
    },
    levels: countBy(entries, "level"),
    components: countBy(entries, "component"),
    codes: countBy(entries, "code"),
    sources: countBy(entries, "source"),
    scopes: countBy(entries, "scope"),
  };
}

function parseTime(value) {
  if (value === null || value === undefined || value === "") return null;
  const asNumber = Number(value);
  if (Number.isFinite(asNumber) && asNumber > 0) return asNumber;
  const parsed = Date.parse(String(value));
  return Number.isNaN(parsed) ? null : parsed;
}

function matches(entry, query) {
  if (query.level && entry.level !== query.level) return false;
  if (query.component && entry.component !== query.component) return false;
  if (query.code && entry.code !== query.code) return false;
  if (query.source && entry.source !== query.source) return false;
  if (query.scope && entry.scope !== query.scope) return false;
  const from = parseTime(query.from);
  const to = parseTime(query.to);
  const epoch = Date.parse(String(entry.ts ?? ""));
  if (from !== null && (Number.isNaN(epoch) || epoch < from)) return false;
  if (to !== null && (Number.isNaN(epoch) || epoch > to)) return false;
  if (query.q) {
    const haystack = [
      entry.ts,
      entry.level,
      entry.component,
      entry.code,
      entry.scope,
      entry.source,
      entry.op,
      entry.message,
    ]
      .filter((value) => value !== undefined && value !== null)
      .join(" ")
      .toLowerCase();
    if (!haystack.includes(String(query.q).toLowerCase())) return false;
  }
  return true;
}

function queryLogs(entries, query) {
  const matched = entries.filter((entry) => matches(entry, query));
  const order = query.order === "asc" ? "asc" : "desc";
  const indexed = matched.map((entry) => entries.indexOf(entry));
  if (order === "desc") indexed.reverse();
  const offset = Math.max(0, Number(query.offset) || 0);
  const limit = Math.min(1000, Math.max(1, Number(query.limit) || 200));
  const context = Math.min(10, Math.max(0, Number(query.context) || 0));
  const page = indexed.slice(offset, offset + limit);
  const pageSet = new Set(page);
  const wanted = new Set();
  for (const index of page) {
    for (
      let cursor = Math.max(0, index - context);
      cursor <= Math.min(entries.length - 1, index + context);
      cursor += 1
    ) {
      wanted.add(cursor);
    }
  }
  const lines = [...wanted]
    .sort((a, b) => (order === "desc" ? b - a : a - b))
    .map((index) => ({
      ...entries[index],
      isMatch: pageSet.has(index),
    }));
  return {
    total: matched.length,
    offset,
    limit,
    context,
    order,
    matchCount: page.length,
    lineCount: lines.length,
    hasMore: offset + page.length < matched.length,
    lines,
  };
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

const HTML = `<!doctype html>
<html lang="zh-TW">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>MemoryKit 診斷檢視器</title>
<style>
:root{color-scheme:light dark;--bg:#0f172a;--panel:#111c33;--line:#263653;--text:#e5edf9;--muted:#91a4c0;--accent:#5eead4;--error:#fb7185;--warn:#fbbf24}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.5 ui-sans-serif,system-ui,sans-serif}
header{padding:18px 24px;border-bottom:1px solid var(--line);display:flex;gap:24px;align-items:baseline;flex-wrap:wrap}
h1{font-size:18px;margin:0}small,.muted{color:var(--muted)}
main{max-width:1280px;margin:0 auto;padding:20px 24px 60px}.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px;margin-bottom:20px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:12px}.card dt{color:var(--muted);font-size:12px}.card dd{margin:4px 0 0;word-break:break-all}
.toolbar{display:flex;gap:8px;flex-wrap:wrap;margin:16px 0}.toolbar input,.toolbar select,.toolbar button{background:var(--panel);color:var(--text);border:1px solid var(--line);border-radius:8px;padding:7px 9px}
.toolbar input{min-width:260px;flex:1}.toolbar button{cursor:pointer}.toolbar button:hover{border-color:var(--accent)}
table{width:100%;border-collapse:collapse;background:var(--panel);border:1px solid var(--line);border-radius:10px;overflow:hidden}
th,td{text-align:left;padding:7px 9px;border-bottom:1px solid var(--line);vertical-align:top}th{color:var(--muted);font-weight:600;font-size:12px}
tr.context{opacity:.45}td.msg{white-space:pre-wrap;word-break:break-word}td.n{color:var(--muted);font-variant-numeric:tabular-nums}
.badge{padding:1px 6px;border-radius:999px;font-size:11px;border:1px solid var(--line)}.error{color:var(--error)}.warn{color:var(--warn)}.info{color:var(--accent)}
pre{white-space:pre-wrap;word-break:break-word;background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:12px;overflow:auto;max-height:360px}details{margin-top:8px}details summary{cursor:pointer;color:var(--accent)}
section{margin-top:22px}section h2{font-size:14px;color:var(--muted);text-transform:uppercase;letter-spacing:.08em}
#report{display:grid;gap:10px}.ok{color:var(--accent)}.bad{color:var(--error)}
footer{color:var(--muted);margin-top:24px;font-size:12px}
</style>
</head>
<body>
<header><h1>MemoryKit 診斷檢視器</h1><span class="muted" id="input"></span><span class="muted">唯讀 · 127.0.0.1</span></header>
<main>
<div class="cards" id="summary"></div>
<section id="report-section" hidden><h2>Report</h2><div id="report"></div></section>
<section><h2>日誌</h2>
<div class="toolbar">
<input id="q" placeholder="搜尋 message／code／scope／component…">
<select id="level"><option value="">全部等級</option><option>info</option><option>warn</option><option>error</option><option>fatal</option><option>debug</option></select>
<select id="source"><option value="">全部來源</option></select>
<select id="order"><option value="desc">新到舊</option><option value="asc">舊到新</option></select>
<label class="muted">context <input id="context" type="number" min="0" max="10" value="1" style="width:54px"></label>
<button id="apply">套用</button><button id="more">載入更多</button>
</div>
<div class="muted" id="status"></div>
<div style="overflow:auto"><table><thead><tr><th>#</th><th>時間</th><th>等級</th><th>來源</th><th>代碼</th><th>訊息</th></tr></thead><tbody id="rows"></tbody></table></div>
</section>
<footer>MemoryKit inspect · 不寫入、不上傳、不讀取 query 以外的路徑</footer>
</main>
<script>
let state={offset:0,limit:200,total:0};
const $=(s)=>document.querySelector(s);
const esc=(v)=>String(v??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
function card(label,value){return '<div class="card"><dt>'+esc(label)+'</dt><dd>'+esc(value??'—')+'</dd></div>'}
function renderSummary(data){
 const reportEntry=(data.reports||[]).find(r=>r.kind==='report');
 const info=reportEntry?.report?.info||{};const build=reportEntry?.report?.manifest?.build||{};
 $('#input').textContent=(data.paths||[]).join(' · ');
 const logs=data.logs||{};const levels=(logs.levels||[]).map(x=>x.name+' '+x.count).join(' · ');
 $('#summary').innerHTML=[
  card('來源',data.kind==='report'?'report bundle':'raw log'),
  card('版本',info.version||build.version||'—'),
  card('Revision',(info.revision||build.revision||'—').slice(0,12)),
  card('Channel',info.channel||build.channel||'—'),
  card('Protocol',info.protocol?('schema '+info.protocol.schemaVersion+' · MCP '+(info.protocol.mcpProtocolVersion||'—')):'—'),
  card('日誌筆數',logs.total??0),
  card('等級',levels||'—'),
 ].join('');
 const sourceSelect=$('#source');sourceSelect.innerHTML='<option value="">全部來源</option>'+((logs.sources||[]).map(x=>'<option>'+esc(x.name)+'</option>').join(''));
}
async function loadReport(){
 const res=await fetch('/api/report');const data=await res.json();
 const reports=(data.reports||[]).filter(r=>r.kind==='report');
 if(!reports.length){$('#report-section').hidden=true;return}
 $('#report-section').hidden=false;
 $('#report').innerHTML=reports.map(r=>{
  const info=r.report?.info||{};const status=r.report?.status||{};const doctor=r.report?.doctor||{};
  const verify=(r.verification||[]).map(v=>'<span class="'+(v.ok?'ok':'bad')+'">'+esc(v.name)+' '+(v.ok?'verified':'hash mismatch')+'</span>').join(' · ');
  const block=(name,value)=>'<details><summary>'+esc(name)+'</summary><pre>'+esc(JSON.stringify(value??null,null,2))+'</pre></details>';
  return '<div class="card"><dt>'+esc(r.path)+'</dt><dd>'+
   'build '+(info.revision?esc(info.revision.slice(0,12)):'—')+' · '+(info.channel?esc(info.channel):'—')+'<br>'+
   'schema '+(status.schemaVersion??status.db?.schemaVersion??'—')+' · doctor '+esc(doctor.ok?'ok':'check')+'<br>'+
   'manifest '+(verify||'—')+'</dd></div>'+
   block('info',r.report?.info)+block('status',r.report?.status)+block('doctor',r.report?.doctor)+block('spool',r.report?.spool)+block('config (redacted)',r.report?.['config.redacted']);
 }).join('');
}
async function loadLogs(reset){
 if(reset)state.offset=0;
 const params=new URLSearchParams({limit:state.limit,offset:state.offset,order:$('#order').value,context:$('#context').value,q:$('#q').value,level:$('#level').value,source:$('#source').value});
 const res=await fetch('/api/logs?'+params);const data=await res.json();
 if(reset)$('#rows').innerHTML='';
 state.total=data.total;
 const rows=data.lines.map(l=>{
  const cls='sev '+(l.level==='error'||l.level==='fatal'?'error':l.level==='warn'?'warn':'info');
  return '<tr class="'+(l.isMatch?'':'context')+'"><td class="n">'+l.line+'</td><td>'+esc(l.ts)+'</td><td class="'+cls+'">'+esc(l.level)+'</td><td>'+esc(l.source)+'</td><td>'+esc(l.code?l.code+' · '+l.component:l.component)+'</td><td class="msg">'+esc(l.message)+'</td></tr>';
 }).join('');
 $('#rows').insertAdjacentHTML('beforeend',rows);
 state.offset+=data.matchCount;
 $('#status').textContent='顯示 '+data.offset+'–'+(data.offset+data.matchCount)+' / '+data.total+' 筆（含 context）';
 $('#more').disabled=!data.hasMore;
}
$('#apply').onclick=()=>loadLogs(true);$('#more').onclick=()=>loadLogs(false);
$('#q').addEventListener('keydown',e=>{if(e.key==='Enter')loadLogs(true)});
fetch('/api/summary').then(r=>r.json()).then(renderSummary);
loadReport();
loadLogs(true);
</script>
</body>
</html>`;

function json(res, value, status = 200) {
  const body = Buffer.from(JSON.stringify(value), "utf8");
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": body.length,
    "cache-control": "no-store",
  });
  res.end(body);
}

function createHandler(data) {
  return (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/") {
      const body = Buffer.from(HTML, "utf8");
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-length": body.length,
        "cache-control": "no-store",
      });
      res.end(body);
      return;
    }
    if (url.pathname === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (url.pathname === "/api/summary") {
      json(res, {
        paths: data.paths,
        kind: data.reports.length === 1 ? data.reports[0].kind : "logs",
        reports: data.reports,
        logs: logSummary(data.entries),
      });
      return;
    }
    if (url.pathname === "/api/report") {
      json(res, {
        paths: data.paths,
        reports: data.reports,
      });
      return;
    }
    if (url.pathname === "/api/logs") {
      json(
        res,
        queryLogs(data.entries, {
          q: url.searchParams.get("q") ?? "",
          level: url.searchParams.get("level") ?? "",
          component: url.searchParams.get("component") ?? "",
          code: url.searchParams.get("code") ?? "",
          source: url.searchParams.get("source") ?? "",
          scope: url.searchParams.get("scope") ?? "",
          from: url.searchParams.get("from") ?? "",
          to: url.searchParams.get("to") ?? "",
          offset: url.searchParams.get("offset") ?? "0",
          limit: url.searchParams.get("limit") ?? "200",
          context: url.searchParams.get("context") ?? "0",
          order: url.searchParams.get("order") ?? "desc",
        }),
      );
      return;
    }
    json(res, { error: "not found" }, 404);
  };
}

/**
 * 啟動唯讀診斷檢視器。輸入可以是 report 目錄或一個／多個 JSONL log。
 *
 * @param {{ inputs: string | string[], host?: string, port?: number }} input
 */
export async function startInspectServer({
  inputs,
  host = "127.0.0.1",
  port = 19324,
}) {
  const data = loadInputs(inputs);
  const handler = createHandler(data);
  let server;
  let lastError;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const candidate = port === 0 ? 0 : port + attempt;
    server = createServer(handler);
    try {
      await new Promise((resolvePromise, reject) => {
        server.once("error", reject);
        server.listen(candidate, host, () => {
          server.off("error", reject);
          resolvePromise();
        });
      });
      const address = server.address();
      return {
        server,
        data,
        url: `http://${host}:${address.port}/`,
        async close() {
          await new Promise((resolvePromise) => server.close(resolvePromise));
        },
      };
    } catch (error) {
      lastError = error;
      try {
        server.close();
      } catch {
        // ignore
      }
      if (
        port === 0 ||
        !["EADDRINUSE", "EACCES"].includes(error.code) &&
          error.winerror !== 10013
      ) {
        throw error;
      }
    }
  }
  throw new Error(`cannot bind inspect viewer: ${lastError?.message ?? "unknown"}`);
}

export function openBrowser(url) {
  try {
    if (process.platform === "win32") {
      spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" }).unref();
    } else if (process.platform === "darwin") {
      spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
    }
  } catch {
    // 開瀏覽器失敗不影響 server。
  }
}
