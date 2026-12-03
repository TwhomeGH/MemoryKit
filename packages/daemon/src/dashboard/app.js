/**
 * MemoryKit 唯讀 console。
 *
 * 只使用 daemon 的 status／tasks／events API；沒有寫入路徑。
 */

import {
  applyI18n,
  currentLocale,
  loadI18n,
  setupLocaleSelector,
  t,
} from "./i18n.js";

const state = {
  snapshot: null,
  tasks: [],
  recentTasks: [],
  events: [],
  lastSeq: 0,
  instanceId: null,
  eventSource: null,
  eventStatus: "connecting",
  tab: "overview",
  currentScope: null,
  memoryType: "facts",
  memoryItems: [],
  memoryCursor: null,
  devices: [],
  audit: [],
  settings: null,
  settingsRemote: false,
};

const TABS = ["overview", "tasks", "events", "scopes", "devices", "settings"];
const MAX_EVENTS = 100;

const $ = (selector) => document.querySelector(selector);

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function formatMs(value) {
  if (!Number.isFinite(value)) return "—";
  if (value < 1000) return `${value}ms`;
  return `${(value / 1000).toFixed(1)}s`;
}

function formatDuration(ms) {
  if (!Number.isFinite(ms)) return "—";
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

function formatTime(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(currentLocale(), {
    dateStyle: "short",
    timeStyle: "medium",
  }).format(date);
}

function badge(text, tone = "neutral") {
  const span = document.createElement("span");
  span.className = `badge badge-${tone}`;
  span.textContent = text;
  return span;
}

function toneForState(value) {
  if (["running", "normal", "committed", "connected", "ok"].includes(value)) {
    return "ok";
  }
  if (["paused", "spooled", "writing", "elevated", "degraded"].includes(value)) {
    return "warn";
  }
  if (["failed", "critical", "error", "offline"].includes(value)) {
    return "error";
  }
  return "neutral";
}

function setText(selector, value) {
  const element = $(selector);
  if (element) element.textContent = value ?? "—";
}

function setBadge(selector, value, tone = null) {
  const element = $(selector);
  if (!element) return;
  element.className = `badge badge-${tone ?? toneForState(value)}`;
  element.textContent = value ?? "—";
}

function renderWarnings(warnings) {
  const list = $("#warnings");
  list.replaceChildren();
  if (!warnings?.length) {
    const item = document.createElement("li");
    item.className = "muted";
    item.textContent = t("dashboard.warning_empty");
    list.append(item);
    return;
  }
  for (const warning of warnings) {
    const item = document.createElement("li");
    item.append(badge(warning.severity ?? "info", warning.severity === "warning" ? "warn" : "neutral"));
    const text = document.createElement("span");
    text.textContent = `${warning.code}: ${warning.message}`;
    item.append(text);
    list.append(item);
  }
}

function fillScopeRows(body, scopes) {
  if (!body) return;
  body.replaceChildren();
  for (const scope of scopes ?? []) {
    const row = document.createElement("tr");
    row.classList.toggle("scope-row-selected", scope.id === state.currentScope);
    const name = document.createElement("td");
    name.className = "mono";
    name.dataset.label = "Scope";
    const scopeButton = document.createElement("button");
    scopeButton.type = "button";
    scopeButton.className = "link-button scope-link";
    scopeButton.dataset.scope = scope.id;
    scopeButton.textContent = scope.id;
    name.append(scopeButton);
    const facts = document.createElement("td");
    facts.dataset.label = "Facts";
    facts.textContent = String(scope.facts ?? 0);
    const episodes = document.createElement("td");
    episodes.dataset.label = "Episodes";
    episodes.textContent = String(scope.episodes ?? 0);
    const events = document.createElement("td");
    events.dataset.label = "Events";
    events.textContent = String(scope.events ?? 0);
    const activity = document.createElement("td");
    activity.dataset.label = "Last activity";
    activity.textContent = formatTime(scope.lastActivityAt);
    row.append(name, facts, episodes, events, activity);
    body.append(row);
  }
  if (!body.children.length) {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 5;
    cell.className = "muted";
    cell.textContent = t("dashboard.scope.empty");
    row.append(cell);
    body.append(row);
  }
}

function renderScopes(scopes) {
  fillScopeRows($("#scope-rows"), scopes);
  fillScopeRows($("#scope-rows-full"), scopes);
}

function memoryItem(title, value, meta, id = null) {
  const item = document.createElement("li");
  item.className = "memory-item";
  item.tabIndex = 0;
  item.setAttribute("role", "button");
  if (id) item.dataset.memoryId = id;
  const head = document.createElement("div");
  head.className = "memory-item-head";
  const strong = document.createElement("strong");
  strong.textContent = title;
  head.append(strong);
  if (meta) {
    const metaNode = document.createElement("span");
    metaNode.className = "muted small";
    metaNode.textContent = meta;
    head.append(metaNode);
  }
  item.append(head);
  if (value) {
    const body = document.createElement("pre");
    body.className = "memory-value";
    body.textContent = value;
    item.append(body);
  }
  return item;
}

function formatJsonValue(value) {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function formatPayload(text) {
  if (!text) return "{}";
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

function detailSection(title, text) {
  const section = document.createElement("section");
  section.className = "detail-section";
  const heading = document.createElement("h4");
  heading.textContent = title;
  const body = document.createElement("pre");
  body.className = "detail-value";
  body.textContent = text;
  section.append(heading, body);
  return section;
}

function closeMemoryDetail() {
  const detail = $("#memory-detail");
  if (detail) detail.hidden = true;
}

function renderMemoryDetail(payload) {
  const body = $("#memory-detail-body");
  const title = $("#memory-detail-title");
  body.replaceChildren();
  const item = payload.item;
  if (payload.type === "fact") {
    title.textContent = `${item.subject} / ${item.predicate}`;
    body.append(
      detailSection(t("dashboard.memory.value"), formatJsonValue(item.value)),
      detailSection(
        t("dashboard.memory.metadata"),
        [
          `${t("dashboard.memory.confidence")}: ${item.confidence}`,
          `${t("dashboard.memory.valid_from")}: ${item.validFrom}`,
          `${t("dashboard.memory.recorded_at")}: ${item.recordedAt}`,
          `${t("dashboard.memory.superseded_by")}: ${item.supersededBy ?? "—"}`,
        ].join("\n"),
      ),
    );
    if (payload.sourceEvent) {
      body.append(
        detailSection(
          t("dashboard.memory.source_event"),
          formatJsonValue(payload.sourceEvent.payloadPreview),
        ),
      );
    }
    if (payload.supersededChain?.length) {
      body.append(
        detailSection(
          t("dashboard.memory.superseded_chain"),
          payload.supersededChain
            .map((entry) => `${entry.id} · ${entry.subject}/${entry.predicate}`)
            .join("\n"),
        ),
      );
    }
  } else if (payload.type === "episode") {
    title.textContent = item.title;
    body.append(
      detailSection(t("dashboard.memory.summary"), item.summary || t("common.none")),
      detailSection(
        t("dashboard.memory.metadata"),
        [
          `${t("dashboard.memory.window")}: ${formatTime(item.startedAt)} → ${formatTime(item.endedAt)}`,
          `${t("dashboard.memory.session")}: ${item.sessionId ?? "—"}`,
          `${t("dashboard.memory.source")}: ${item.source}`,
        ].join("\n"),
      ),
    );
    if (payload.events?.length) {
      body.append(
        detailSection(
          t("dashboard.memory.events"),
          payload.events
            .map(
              (event) =>
                `${formatTime(event.occurredAt)} · ${event.kind}\n${formatPayload(event.payloadPreview)}`,
            )
            .join("\n\n"),
        ),
      );
    }
  } else {
    title.textContent = item.kind;
    body.append(
      detailSection(
        t("dashboard.memory.metadata"),
        [
          `${t("dashboard.memory.recorded_at")}: ${item.recordedAt}`,
          `${t("dashboard.memory.session")}: ${item.sessionId ?? "—"}`,
          `${t("dashboard.memory.source")}: ${item.source}`,
        ].join("\n"),
      ),
      detailSection(t("dashboard.memory.payload"), formatJsonValue(item.payload)),
    );
  }
  if (payload.related?.length) {
    body.append(
      detailSection(
        t("dashboard.memory.related"),
        payload.related
          .map(
            (entry) =>
              `${entry.type}:${entry.id}${entry.relation ? ` (${entry.relation})` : ""}`,
          )
          .join("\n"),
      ),
    );
  }
  $("#memory-detail").hidden = false;
}

async function openMemoryDetail(type, id) {
  if (!state.currentScope) return;
  const detailType =
    type === "facts" ? "fact" : type === "episodes" ? "episode" : "event";
  const detail = $("#memory-detail");
  detail.hidden = false;
  requestAnimationFrame(() => {
    detail.scrollIntoView({ behavior: "smooth", block: "start" });
  });
  setText("#memory-detail-title", t("dashboard.memory.loading"));
  $("#memory-detail-body").replaceChildren();
  try {
    const url = `/api/memory/item?type=${encodeURIComponent(detailType)}&id=${encodeURIComponent(id)}&scope=${encodeURIComponent(state.currentScope)}`;
    const response = await fetch(url, { headers: { accept: "application/json" } });
    if (response.status === 401) {
      window.location.assign("/pair");
      return;
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    renderMemoryDetail(await response.json());
  } catch (error) {
    setText("#memory-detail-title", t("dashboard.memory.error", { error: error.message }));
  }
}

function renderMemoryItems(type, items) {
  const list = $("#scope-memory-list");
  list.replaceChildren();
  const query = ($("#memory-search")?.value ?? "").trim().toLowerCase();
  const visible = query
    ? items.filter((item) => JSON.stringify(item).toLowerCase().includes(query))
    : items;
  setText(
    "#scope-detail-meta",
    query
      ? t("dashboard.memory.count_filtered", {
          shown: visible.length,
          total: items.length,
        })
      : t("dashboard.memory.count", { count: items.length }),
  );
  if (!visible.length) {
    const empty = document.createElement("li");
    empty.className = "muted";
    empty.textContent = t(
      query ? "dashboard.memory.no_match" : "dashboard.memory.empty",
    );
    list.append(empty);
    return;
  }
  for (const item of visible) {
    if (type === "facts") {
      const superseded = item.supersededBy
        ? ` · ${t("dashboard.memory.superseded")}`
        : "";
      list.append(
        memoryItem(
          `${item.subject} / ${item.predicate}`,
          formatJsonValue(item.value),
          `${t("dashboard.memory.confidence")} ${item.confidence ?? "—"} · ${formatTime(item.recordedAt)}${superseded}`,
          item.id,
        ),
      );
    } else if (type === "episodes") {
      list.append(
        memoryItem(
          item.title,
          item.summary || "",
          `${formatTime(item.startedAt)} → ${formatTime(item.endedAt)} · ${item.eventIds?.length ?? 0} ${t("dashboard.memory.events")}`,
          item.id,
        ),
      );
    } else {
      list.append(
        memoryItem(
          item.kind,
          formatPayload(item.payloadPreview),
          `${formatTime(item.occurredAt)} · ${item.source ?? "—"} · ${item.id}`,
          item.id,
        ),
      );
    }
  }
}

async function loadMemory(type, append = false) {
  const scope = state.currentScope;
  if (!scope) return;
  if (!append) closeMemoryDetail();
  state.memoryType = type;
  for (const button of document.querySelectorAll("[data-memory-type]")) {
    button.classList.toggle("active", button.dataset.memoryType === type);
  }
  if (!append) {
    state.memoryItems = [];
    state.memoryCursor = null;
  }
  const more = $("#memory-more");
  if (more) {
    more.disabled = true;
    if (!append) more.hidden = true;
  }
  setText("#scope-detail-meta", t("dashboard.memory.loading"));
  try {
    const cursor = append && state.memoryCursor
      ? `&cursor=${encodeURIComponent(state.memoryCursor)}`
      : "";
    const response = await fetch(
      `/api/memory?scope=${encodeURIComponent(scope)}&type=${type}&limit=50${cursor}`,
      { headers: { accept: "application/json" } },
    );
    if (response.status === 401) {
      window.location.assign("/pair");
      return;
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json();
    state.memoryItems = append
      ? [...state.memoryItems, ...(payload.items ?? [])]
      : payload.items ?? [];
    state.memoryCursor = payload.nextCursor ?? null;
    if (more) {
      more.hidden = !state.memoryCursor;
      more.disabled = false;
    }
    renderMemoryItems(type, state.memoryItems);
  } catch (error) {
    if (more) {
      more.hidden = true;
      more.disabled = false;
    }
    renderMemoryItems(type, state.memoryItems);
    setText(
      "#scope-detail-meta",
      t("dashboard.memory.error", { error: error.message }),
    );
  }
}

function openScope(scope) {
  state.currentScope = scope;
  closeMemoryDetail();
  const search = $("#memory-search");
  if (search) search.value = "";
  setText("#scope-detail-name", scope);
  $("#scope-detail").hidden = false;
  selectTab("scopes");
  void loadMemory(state.memoryType);
  requestAnimationFrame(() => {
    $("#scope-detail")?.scrollIntoView({ behavior: "smooth", block: "start" });
  });
}

function closeScope() {
  state.currentScope = null;
  closeMemoryDetail();
  $("#scope-detail").hidden = true;
  renderScopes(state.snapshot?.scopes);
}

function renderStatus(snapshot) {
  state.snapshot = snapshot;
  if (snapshot.daemon?.instanceId) state.instanceId = snapshot.daemon.instanceId;

  const degraded = snapshot.degraded === true;
  setBadge("#source-badge", snapshot.source ?? "daemon", degraded ? "warn" : "ok");
  setBadge(
    "#health-badge",
    snapshot.daemon?.healthy
      ? t("dashboard.badge.daemon_healthy")
      : t("dashboard.badge.daemon_offline"),
    snapshot.daemon?.healthy ? "ok" : "error",
  );
  setText("#generated-at", formatTime(snapshot.generatedAt));

  const paused = snapshot.paused === true;
  setBadge(
    "#service-state",
    paused ? t("dashboard.badge.paused") : t("dashboard.badge.running"),
    paused ? "warn" : "ok",
  );

  setText("#daemon-pid", snapshot.daemon?.pid ?? "—");
  setText("#daemon-uptime", formatDuration(snapshot.daemon?.uptimeMs));
  const instanceId = snapshot.daemon?.instanceId ?? "";
  setText(
    "#daemon-instance",
    instanceId.length > 28
      ? `${instanceId.slice(0, 18)}…${instanceId.slice(-6)}`
      : instanceId || "—",
  );
  const instanceElement = $("#daemon-instance");
  if (instanceElement) instanceElement.title = instanceId;
  const fullPath = snapshot.db?.path ?? "";
  const pathLabel = fullPath.split(/[\\/]/).pop() || "—";
  setText("#db-path-label", pathLabel);
  setText("#db-path-full", fullPath || "—");
  const dbPath = $("#db-path-full");
  if (dbPath) dbPath.title = fullPath;
  setText("#db-schema", snapshot.db?.schemaVersion ?? "—");
  setText("#db-size", formatBytes(snapshot.db?.bytes));

  setText("#queue-depth", snapshot.queue ? `${snapshot.queue.depth} / ${snapshot.queue.limit}` : "—");
  setText("#queue-committed", snapshot.queue?.committed ?? "—");
  setText("#queue-failed", snapshot.queue?.failed ?? "—");

  const metrics = snapshot.metrics;
  setText("#metrics-write-p50", formatMs(metrics?.writes?.execution?.p50Ms));
  setText("#metrics-write-p95", formatMs(metrics?.writes?.execution?.p95Ms));
  setText("#metrics-read-p50", formatMs(metrics?.reads?.latency?.p50Ms));
  setText("#metrics-read-p95", formatMs(metrics?.reads?.latency?.p95Ms));
  setText("#metrics-spilled", metrics?.spool?.spilled ?? "—");
  setText("#metrics-dead", metrics?.spool?.deadLetters ?? "—");
  setText("#commit-seq", snapshot.commit?.seq ?? "—");
  setText("#commit-retained", snapshot.commit?.retained ?? "—");
  setText("#writes-total", snapshot.writes?.total ?? "—");
  setText("#writes-busy", snapshot.writes?.busy ?? "—");
  setText("#spool-usage", snapshot.spool ? `${formatBytes(snapshot.spool.bytes)} / ${formatBytes(snapshot.spool.limit)}` : "—");
  setText("#spool-files", snapshot.spool?.files ?? "—");
  setText("#spool-dead", snapshot.spool?.deadLetters ?? "—");
  setText("#logs-usage", snapshot.logs ? `${formatBytes(snapshot.logs.bytes)} · ${snapshot.logs.files} files` : "—");
  setText(
    "#stats-line",
    snapshot.stats
      ? t("dashboard.stats", {
          scopes: snapshot.stats.scopes,
          events: snapshot.stats.events,
          facts: snapshot.stats.facts,
          episodes: snapshot.stats.episodes,
          appliedOps: snapshot.stats.appliedOps ?? 0,
        })
      : "—",
  );

  const http = snapshot.http;
  setBadge("#http-state", http?.enabled ? t("dashboard.badge.http_on") : t("dashboard.badge.http_off"), http?.enabled ? "ok" : "warn");
  setText("#http-url", http?.url ?? "—");

  renderWarnings(snapshot.warnings);
  renderScopes(snapshot.scopes);
}

function taskDurationMs(task) {
  if (Number.isFinite(task.durationMs)) return task.durationMs;
  const base = task.startedAt ?? task.submittedAt;
  if (!base) return null;
  const started = Date.parse(base);
  return Number.isFinite(started) ? Math.max(0, Date.now() - started) : null;
}

function renderTasks() {
  const body = $("#task-rows");
  body.replaceChildren();
  for (const task of state.tasks) {
    const row = document.createElement("tr");
    const stateCell = document.createElement("td");
    stateCell.dataset.label = "State";
    stateCell.append(badge(task.state ?? "unknown", toneForState(task.state)));
    const op = document.createElement("td");
    op.dataset.label = "Operation";
    op.textContent = task.operation ?? "—";
    const scope = document.createElement("td");
    scope.className = "mono";
    scope.dataset.label = "Scope";
    scope.textContent = task.scope ?? "—";
    const submitted = document.createElement("td");
    submitted.dataset.label = "Submitted";
    submitted.textContent = formatTime(task.submittedAt);
    const duration = document.createElement("td");
    duration.dataset.label = t("dashboard.table.duration");
    duration.textContent = formatMs(taskDurationMs(task));
    const opId = document.createElement("td");
    opId.className = "mono nowrap";
    opId.dataset.label = "OpId";
    opId.textContent = task.opId ?? "—";
    row.append(stateCell, op, scope, submitted, duration, opId);
    body.append(row);
  }
  if (!body.children.length) {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 6;
    cell.className = "muted";
    cell.textContent = t("dashboard.task.empty");
    row.append(cell);
    body.append(row);
  }
  setText("#task-count", t("dashboard.task.count", { count: state.tasks.length }));
  renderRecentTasks();
}

function renderRecentTasks() {
  const body = $("#recent-task-rows");
  body.replaceChildren();
  for (const task of state.recentTasks) {
    const row = document.createElement("tr");
    const stateCell = document.createElement("td");
    stateCell.dataset.label = t("dashboard.table.state");
    stateCell.append(badge(task.state ?? "unknown", toneForState(task.state)));
    const op = document.createElement("td");
    op.dataset.label = t("dashboard.table.operation");
    op.textContent = task.operation ?? "—";
    const scope = document.createElement("td");
    scope.className = "mono";
    scope.dataset.label = t("dashboard.table.scope");
    scope.textContent = task.scope ?? "—";
    const finished = document.createElement("td");
    finished.dataset.label = t("dashboard.table.finished");
    finished.textContent = formatTime(task.finishedAt);
    const duration = document.createElement("td");
    duration.dataset.label = t("dashboard.table.duration");
    duration.textContent = formatMs(taskDurationMs(task));
    const opId = document.createElement("td");
    opId.className = "mono nowrap";
    opId.dataset.label = t("dashboard.table.op_id");
    opId.textContent = task.opId ?? "—";
    row.append(stateCell, op, scope, finished, duration, opId);
    body.append(row);
  }
  if (!body.children.length) {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 6;
    cell.className = "muted";
    cell.textContent = t("dashboard.task.empty");
    row.append(cell);
    body.append(row);
  }
  setText(
    "#recent-task-count",
    t("dashboard.task.recent_count", { count: state.recentTasks.length }),
  );
}

function renderEvents() {
  const list = $("#event-list");
  list.replaceChildren();
  if (!state.events.length) {
    const item = document.createElement("li");
    item.className = "muted";
    item.textContent = t("dashboard.event.empty");
    list.append(item);
    return;
  }
  for (const event of state.events) {
    const item = document.createElement("li");
    const head = document.createElement("div");
    head.className = "event-head";
    head.append(badge(`#${event.seq}`, "ok"));
    const op = document.createElement("strong");
    op.textContent = event.operation ?? "event";
    const scope = document.createElement("span");
    scope.className = "mono muted";
    scope.textContent = event.scope ?? "global";
    const time = document.createElement("span");
    time.className = "muted";
    time.textContent = formatTime(event.at);
    head.append(op, scope, time);
    const meta = document.createElement("div");
    meta.className = "event-meta mono";
    meta.textContent = `${t("dashboard.event.op_id", { opId: event.opId ?? "—" })} · ${t("dashboard.event.result", { resultId: event.resultId ?? "—" })}`;
    item.append(head, meta);
    list.append(item);
  }
}

function selectTab(tab) {
  if (!TABS.includes(tab)) return;
  state.tab = tab;
  for (const name of TABS) {
    $(`#view-${name}`).hidden = name !== tab;
    const button = $(`[data-tab="${name}"]`);
    button.classList.toggle("active", name === tab);
    button.setAttribute("aria-selected", String(name === tab));
  }
  if (tab === "events") renderEvents();
  if (tab === "tasks") renderTasks();
  if (tab === "devices") void refreshDevices();
  if (tab === "settings") void refreshSettings();
  if (tab === "scopes") renderScopes(state.snapshot?.scopes);
}

async function fetchJson(path) {
  const response = await fetch(path, { headers: { accept: "application/json" } });
  if (response.status === 401) {
    window.location.assign("/pair");
    throw new Error(`${path}: unauthorized`);
  }
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  return response.json();
}

async function refreshStatus() {
  try {
    renderStatus(await fetchJson("/api/status"));
    $("#status-error").hidden = true;
  } catch (error) {
    $("#status-error").hidden = false;
    $("#status-error").textContent = t("dashboard.status_unavailable", {
      error: error.message,
    });
    setBadge("#health-badge", "offline", "error");
  }
}


async function refreshBuild() {
  try {
    const version = await fetchJson("/api/version");
    const build = version.build;
    const revision = build?.revision ?? null;
    setText("#build-version", build?.version ?? version.daemonVersion ?? "—");
    setText("#build-revision", revision ? revision.slice(0, 12) : "—");
    const revisionElement = $("#build-revision");
    if (revisionElement) revisionElement.title = revision ?? "";
    setText("#build-built", build?.builtAt ? formatTime(build.builtAt) : "—");
    setText("#build-mcp", build?.mcpProtocolVersion ?? "—");
    setBadge(
      "#build-channel",
      build?.channel ?? "—",
      build?.dirty ? "warn" : "ok",
    );
  } catch {
    setText("#build-version", "—");
    setText("#build-revision", "—");
    setText("#build-built", "—");
    setText("#build-mcp", "—");
    setBadge("#build-channel", "—", "neutral");
  }
}

function appendDeviceCell(row, label, value, className = "") {
  const cell = document.createElement("td");
  cell.dataset.label = label;
  if (className) cell.className = className;
  cell.textContent = value ?? "—";
  row.append(cell);
  return cell;
}

function renderDevices() {
  const body = $("#device-rows");
  body.replaceChildren();
  setText("#device-count", t("dashboard.device.count", { count: state.devices.length }));
  for (const device of state.devices) {
    const row = document.createElement("tr");
    appendDeviceCell(row, t("dashboard.device.label"), device.label);
    appendDeviceCell(row, t("dashboard.device.id"), device.id, "mono nowrap");
    appendDeviceCell(row, t("dashboard.device.permissions"), device.permissions);
    appendDeviceCell(row, t("dashboard.device.last_seen"), formatTime(device.lastSeenAt));
    appendDeviceCell(row, t("dashboard.device.last_ip"), device.lastIp);
    const status = document.createElement("td");
    status.dataset.label = t("dashboard.device.status");
    status.append(
      badge(
        device.revokedAt
          ? t("dashboard.device.revoked")
          : t("dashboard.device.active"),
        device.revokedAt ? "muted" : "ok",
      ),
    );
    row.append(status);
    const actions = document.createElement("td");
    actions.dataset.label = t("dashboard.device.actions");
    if (!device.revokedAt) {
      const replace = document.createElement("button");
      replace.type = "button";
      replace.className = "link-button";
      replace.textContent = t("dashboard.device.replace");
      replace.addEventListener("click", () => void createPairingCode(device));
      actions.append(replace, " ");

      const revoke = document.createElement("button");
      revoke.type = "button";
      revoke.className = "link-button";
      revoke.textContent = t("dashboard.device.revoke");
      revoke.addEventListener("click", () => void revokeDevice(device.id));
      actions.append(revoke);
    } else {
      actions.textContent = "—";
    }
    row.append(actions);
    body.append(row);
  }
  if (!state.devices.length) {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 7;
    cell.className = "muted";
    cell.textContent = t("dashboard.device.empty");
    row.append(cell);
    body.append(row);
  }
}


function renderAudit() {
  const body = $("#audit-rows");
  body.replaceChildren();
  for (const entry of state.audit) {
    const row = document.createElement("tr");
    appendDeviceCell(row, t("dashboard.device.audit_at"), formatTime(entry.at));
    appendDeviceCell(row, t("dashboard.device.audit_action"), entry.action, "mono");
    const outcome = document.createElement("td");
    outcome.dataset.label = t("dashboard.device.audit_outcome");
    outcome.append(
      badge(entry.outcome, entry.outcome === "success" ? "ok" : "error"),
    );
    row.append(outcome);
    appendDeviceCell(
      row,
      t("dashboard.device.audit_device"),
      entry.deviceId ? entry.deviceId.slice(0, 22) : "—",
      "mono",
    );
    appendDeviceCell(row, t("dashboard.device.audit_ip"), entry.ip);
    body.append(row);
  }
  if (!state.audit.length) {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 5;
    cell.className = "muted";
    cell.textContent = t("dashboard.device.audit_empty");
    row.append(cell);
    body.append(row);
  }
}

async function refreshDevices() {
  const error = $("#device-error");
  error.hidden = true;
  try {
    const [response, auditResponse] = await Promise.all([
      fetch("/api/devices", { headers: { accept: "application/json" } }),
      fetch("/api/devices/audit?limit=20", {
        headers: { accept: "application/json" },
      }),
    ]);
    if (response.status === 401) {
      window.location.assign("/pair");
      return;
    }
    if (response.status === 403) {
      state.devices = [];
      state.audit = [];
      renderDevices();
      renderAudit();
      error.textContent = t("dashboard.device.local_only");
      error.hidden = false;
      $("#device-pair").hidden = true;
      $("#device-revoke-all").hidden = true;
      $("#device-pair-label").hidden = true;
      return;
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json();
    state.devices = payload.devices ?? [];
    if (auditResponse.ok) {
      state.audit = (await auditResponse.json()).entries ?? [];
    } else {
      state.audit = [];
    }
    $("#device-pair").hidden = false;
    $("#device-revoke-all").hidden = false;
    $("#device-pair-label").hidden = false;
    renderDevices();
    renderAudit();
  } catch (errorValue) {
    error.textContent = `${t("dashboard.device.error")}: ${errorValue.message}`;
    error.hidden = false;
  }
}

async function createPairingCode(replacesDevice = null) {
  const error = $("#device-error");
  const code = $("#device-code");
  error.hidden = true;
  try {
    const label = replacesDevice?.label || $("#device-pair-label").value.trim() || null;
    const response = await fetch("/api/pairing-code", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ttlMinutes: 10,
        label,
        replacesDeviceId: replacesDevice?.id ?? null,
      }),
    });
    const body = await response.json().catch(() => ({}));
    if (response.status === 403) {
      error.textContent = t("dashboard.device.local_only");
      error.hidden = false;
      return;
    }
    if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
    const replacement = body.replacesDeviceId
      ? ` · ${t("dashboard.device.replaces", { label: body.label })}`
      : "";
    code.textContent = `${t("dashboard.device.code_ready")}: ${body.code} · ${t("dashboard.device.expires")} ${formatTime(body.expiresAt)}${replacement}`;
    code.dataset.kind = "ok";
    code.hidden = false;
    await refreshDevices();
  } catch (errorValue) {
    error.textContent = `${t("dashboard.device.error")}: ${errorValue.message}`;
    error.hidden = false;
  }
}

async function revokeDevice(id) {
  if (!window.confirm(t("dashboard.device.confirm_revoke"))) return;
  try {
    const response = await fetch(`/api/devices/${encodeURIComponent(id)}/revoke`, {
      method: "POST",
      headers: { "content-type": "application/json" },
    });
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new Error(body.error || `HTTP ${response.status}`);
    }
    await refreshDevices();
  } catch (errorValue) {
    $("#device-error").textContent = `${t("dashboard.device.error")}: ${errorValue.message}`;
    $("#device-error").hidden = false;
  }
}

async function revokeAllDevices() {
  if (!window.confirm(t("dashboard.device.confirm_revoke_all"))) return;
  try {
    const response = await fetch("/api/devices/revoke-all", {
      method: "POST",
      headers: { "content-type": "application/json" },
    });
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new Error(body.error || `HTTP ${response.status}`);
    }
    await refreshDevices();
  } catch (errorValue) {
    $("#device-error").textContent = `${t("dashboard.device.error")}: ${errorValue.message}`;
    $("#device-error").hidden = false;
  }
}

function wireDevices() {
  $("#device-pair").addEventListener("click", () => void createPairingCode(null));
  $("#device-revoke-all").addEventListener("click", () => void revokeAllDevices());
}

async function refreshTasks() {
  try {
    const response = await fetchJson("/api/tasks?limit=50");
    state.tasks = response.tasks ?? [];
    state.recentTasks = response.recent ?? [];
    renderTasks();
  } catch (error) {
    setText("#task-count", t("dashboard.tasks_unavailable", { error: error.message }));
  }
}

function pushEvent(event) {
  if (!event || event.kind !== "commit") return;
  const seq = Number(event.seq);
  if (Number.isFinite(seq)) state.lastSeq = Math.max(state.lastSeq, seq);
  state.events.unshift(event);
  state.events = state.events.slice(0, MAX_EVENTS);
  renderEvents();
  setText("#last-seq", t("dashboard.event.last_seq", { seq: state.lastSeq }));
}

function connectEvents() {
  state.eventSource?.close();
  const source = new EventSource(`/api/events?sinceSeq=${state.lastSeq}`);
  state.eventSource = source;

  source.addEventListener("open", () => {
    state.eventStatus = "connected";
    setBadge("#sse-state", t("dashboard.badge.sse_connected"), "ok");
  });
  source.addEventListener("snapshot", (message) => {
    try {
      const snapshot = JSON.parse(message.data);
      renderStatus(snapshot);
      const seq = Number(snapshot.commit?.seq);
      if (Number.isFinite(seq)) state.lastSeq = Math.max(state.lastSeq, seq);
    } catch {
      // 單一事件解析失敗不影響連線。
    }
  });
  source.addEventListener("event", (message) => {
    try {
      pushEvent(JSON.parse(message.data));
      void refreshTasks();
    } catch {
      // 忽略壞事件。
    }
  });
  source.addEventListener("task", () => {
    void refreshTasks();
  });
  source.addEventListener("resync", (message) => {
    try {
      const payload = JSON.parse(message.data);
      state.lastSeq = Number(payload.commitSeq) || 0;
      source.close();
      connectEvents();
    } catch {
      source.close();
      connectEvents();
    }
  });
  source.addEventListener("heartbeat", () => {
    state.eventStatus = "connected";
    setBadge("#sse-state", t("dashboard.badge.sse_connected"), "ok");
  });
  source.addEventListener("error", () => {
    state.eventStatus = "reconnecting";
    setBadge("#sse-state", t("dashboard.badge.sse_reconnecting"), "warn");
  });
}

function wireTabs() {
  for (const button of document.querySelectorAll("[data-tab]")) {
    button.addEventListener("click", () => selectTab(button.dataset.tab));
  }
}

function wirePathControls() {
  const toggle = $("#db-path-toggle");
  const full = $("#db-path-full");
  const copy = $("#db-path-copy");
  if (!toggle || !full || !copy) return;

  toggle.addEventListener("click", () => {
    const revealing = full.hidden;
    full.hidden = !revealing;
    toggle.setAttribute("aria-expanded", String(revealing));
    toggle.textContent = t(
      revealing ? "dashboard.path.hide" : "dashboard.path.show",
    );
  });

  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(full.textContent ?? "");
      copy.textContent = t("dashboard.path.copied");
      setTimeout(() => {
        copy.textContent = t("dashboard.path.copy");
      }, 1500);
    } catch {
      copy.textContent = t("dashboard.path.copy_failed");
      setTimeout(() => {
        copy.textContent = t("dashboard.path.copy");
      }, 1500);
    }
  });
}


function renderSettings(settings) {
  const form = $("#settings-form");
  const error = $("#settings-error");
  const remote = $("#settings-remote");
  if (state.settingsRemote) {
    form.hidden = true;
    error.hidden = true;
    remote.textContent = t("dashboard.settings.local_only");
    remote.hidden = false;
    setText("#settings-state", t("dashboard.settings.readonly"));
    return;
  }
  remote.hidden = true;
  form.hidden = false;
  error.hidden = Boolean(!settings?.error);
  if (settings?.error) error.textContent = settings.error;
  if (!settings) return;
  $("#settings-db").value = settings.dbPath ?? "";
  $("#settings-host").value = settings.host ?? "";
  $("#settings-port").value = settings.port ?? "";
  $("#settings-lan").checked = settings.host === "0.0.0.0";
  $("#settings-local-trust").checked = settings.localTrust === true;
  $("#settings-trust-proxy").checked = settings.trustProxy === true;
  setText(
    "#settings-state",
    t("dashboard.settings.applied"),
  );
}

async function refreshSettings() {
  const error = $("#settings-error");
  error.hidden = true;
  try {
    const response = await fetch("/api/settings", {
      headers: { accept: "application/json" },
    });
    if (response.status === 401) {
      window.location.assign("/pair");
      return;
    }
    if (response.status === 403) {
      state.settingsRemote = true;
      renderSettings(null);
      return;
    }
    state.settingsRemote = false;
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json();
    state.settings = payload.settings ?? null;
    renderSettings(state.settings);
  } catch (errorValue) {
    error.textContent = `${t("dashboard.settings.error")}: ${errorValue.message}`;
    error.hidden = false;
  }
}

async function saveSettings(event) {
  event.preventDefault();
  const button = $("#settings-save");
  const message = $("#settings-message");
  const error = $("#settings-error");
  button.disabled = true;
  button.textContent = t("dashboard.settings.saving");
  message.hidden = true;
  error.hidden = true;
  const host = $("#settings-host").value.trim();
  const port = Number($("#settings-port").value);
  try {
    const response = await fetch("/api/settings", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        host,
        port,
        localTrust: $("#settings-local-trust").checked,
        trustProxy: $("#settings-trust-proxy").checked,
      }),
    });
    const body = await response.json().catch(() => ({}));
    if (response.status === 403) {
      state.settingsRemote = true;
      renderSettings(null);
      return;
    }
    if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
    message.textContent =
      body.status === "applying"
        ? t("dashboard.settings.applying")
        : t("dashboard.settings.applied");
    message.hidden = false;
    setText("#settings-state", t("dashboard.settings.applied"));
    if (body.status === "applying") {
      const targetHost = host === "0.0.0.0" ? window.location.hostname : host;
      setTimeout(() => {
        window.location.assign(
          `${window.location.protocol}//${targetHost}:${port}/`,
        );
      }, 1500);
    } else {
      await refreshSettings();
    }
  } catch (errorValue) {
    error.textContent = `${t("dashboard.settings.error")}: ${errorValue.message}`;
    error.hidden = false;
  } finally {
    button.disabled = false;
    button.textContent = t("dashboard.settings.save");
  }
}

function wireSettings() {
  $("#settings-form")?.addEventListener("submit", saveSettings);
  $("#settings-lan")?.addEventListener("change", (event) => {
    const host = $("#settings-host");
    if (event.target.checked) host.value = "0.0.0.0";
    else if (host.value === "0.0.0.0") host.value = "127.0.0.1";
  });
  $("#settings-host")?.addEventListener("input", (event) => {
    $("#settings-lan").checked = event.target.value.trim() === "0.0.0.0";
  });
}

function wireMemoryBrowser() {
  for (const body of [$("#scope-rows"), $("#scope-rows-full")]) {
    body?.addEventListener("click", (event) => {
      const button = event.target.closest("[data-scope]");
      if (button) openScope(button.dataset.scope);
    });
  }
  $("#scope-detail-close")?.addEventListener("click", closeScope);
  $("#memory-search")?.addEventListener("input", () => {
    closeMemoryDetail();
    renderMemoryItems(state.memoryType, state.memoryItems);
  });
  $("#scope-memory-list")?.addEventListener("click", (event) => {
    const item = event.target.closest("[data-memory-id]");
    if (item) void openMemoryDetail(state.memoryType, item.dataset.memoryId);
  });
  $("#scope-memory-list")?.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const item = event.target.closest("[data-memory-id]");
    if (item) {
      event.preventDefault();
      void openMemoryDetail(state.memoryType, item.dataset.memoryId);
    }
  });
  $("#memory-detail-close")?.addEventListener("click", closeMemoryDetail);
  $("#memory-more")?.addEventListener("click", () => {
    void loadMemory(state.memoryType, true);
  });
  for (const button of document.querySelectorAll("[data-memory-type]")) {
    button.addEventListener("click", () => {
      void loadMemory(button.dataset.memoryType);
    });
  }
}

async function main() {
  try {
    await loadI18n();
    applyI18n();
    setupLocaleSelector($("#locale-select"));
  } catch (error) {
    console.error("i18n load failed", error);
  }
  setText("#footer-host", window.location.host || "—");
  wireTabs();
  wirePathControls();
  wireMemoryBrowser();
  wireDevices();
  wireSettings();
  selectTab("overview");
  void refreshStatus();
  void refreshTasks();
  void refreshBuild();
  connectEvents();
  setInterval(() => {
    void refreshStatus();
    void refreshTasks();
  }, 2000);
}

void main();
