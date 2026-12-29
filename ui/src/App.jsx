import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Check,
  Copy,
  Cpu,
  Eye,
  EyeOff,
  Flame,
  Gauge,
  KeyRound,
  Layers,
  LayoutDashboard,
  MessageSquareCode,
  Pencil,
  Play,
  RefreshCw,
  RotateCcw,
  Server,
  Settings,
  Sliders,
  Square,
  Terminal,
  X,
  Zap,
} from 'lucide-react';
import { SpeedTimelineChart } from './components/Charts';
import { ChatPlayground } from './components/ChatPlayground';

const ADMIN_BASE =
  (typeof window !== 'undefined' && window.strataDesktop && window.strataDesktop.adminBaseUrl) ||
  'http://127.0.0.1:19180';

function fmtCtx(n) {
  if (!n) return '-';
  if (n >= 1048576) return '1M';
  return `${Math.round(n / 1024)}K`;
}

function fmtTokens(n) {
  if (!n) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

function fmtSpeed(n) {
  if (!n) return '—';
  if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;
  return String(Math.round(n));
}

function fmtTime(ts) {
  if (!ts) return '';
  return new Date(ts).toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function statusPillClass(status) {
  switch (status) {
    case 'ready':
      return 'pill pill-online';
    case 'busy':
      return 'pill pill-busy';
    case 'starting':
    case 'stopping':
      return 'pill pill-starting';
    case 'error':
      return 'pill pill-error';
    default:
      return 'pill pill-offline';
  }
}

function routeBadge(reason) {
  const map = {
    'prefix-sticky': { label: 'Sticky KV', cls: 'pill-indigo' },
    'least-busy': { label: 'Balanced', cls: 'pill-online' },
    'busy-spillover': { label: 'Spillover', cls: 'pill-busy' },
    'queued-dispatch': { label: 'Queued→GPU', cls: 'pill-busy' },
    'ctx-overflow': { label: 'Big Context', cls: 'pill-starting' },
    failover: { label: 'Failover', cls: 'pill-error' },
    'single-worker': { label: 'Single GPU', cls: 'pill-offline' },
  };
  const item = map[reason] || { label: reason || '-', cls: 'pill-offline' };
  return <span className={`pill ${item.cls}`} style={{ padding: '2px 7px', fontSize: 10.5 }}>{item.label}</span>;
}

export default function App() {
  const [state, setState] = useState(null);
  const [viewMode, setViewMode] = useState('dashboard'); // dashboard | playground
  const [tab, setTab] = useState('requests');
  const [logFilter, setLogFilter] = useState('all');
  const [showKey, setShowKey] = useState(false);
  const [copiedId, setCopiedId] = useState('');
  const [toast, setToast] = useState('');
  const [testing, setTesting] = useState(false);
  const [draftConfig, setDraftConfig] = useState(null);
  const [editingPort, setEditingPort] = useState(false);
  const [portInput, setPortInput] = useState('');
  const [savingPort, setSavingPort] = useState(false);
  const logEndRef = useRef(null);

  const showToast = (msg) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? '' : cur)), 3200);
  };

  useEffect(() => {
    let es = null;
    let cancelled = false;

    const loadInitial = async () => {
      try {
        const res = await fetch(`${ADMIN_BASE}/router-api/state`);
        const data = await res.json();
        if (!cancelled) {
          setState(data);
          setDraftConfig((prev) => prev || data.config);
        }
      } catch {
        // retry via SSE
      }
    };
    loadInitial();

    const connect = () => {
      es = new EventSource(`${ADMIN_BASE}/router-api/events`);
      es.onmessage = (ev) => {
        try {
          const data = JSON.parse(ev.data);
          if (!cancelled) {
            setState(data);
            setDraftConfig((prev) => prev || data.config);
          }
        } catch {
          // ignore
        }
      };
      es.onerror = () => {
        if (es) es.close();
        if (!cancelled) setTimeout(connect, 1800);
      };
    };
    connect();

    return () => {
      cancelled = true;
      if (es) es.close();
    };
  }, []);

  const post = async (endpoint, body = null) => {
    const res = await fetch(`${ADMIN_BASE}${endpoint}`, {
      method: 'POST',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    return res.json();
  };

  const copyText = async (text, id, label) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      showToast(`Copied ${label}`);
      setTimeout(() => setCopiedId((cur) => (cur === id ? '' : cur)), 1500);
    } catch {
      showToast('Clipboard copy failed');
    }
  };

  const handleStartAll = async () => {
    showToast('Starting dual Strata GPUs (staggered)...');
    await post('/router-api/engine/start');
  };

  const handleStopAll = async () => {
    showToast('Stopping Strata GPUs...');
    await post('/router-api/engine/stop');
  };

  const handlePresetChange = async (presetId) => {
    const res = await post('/router-api/preset', { presetId });
    if (res.ok && res.config) {
      setDraftConfig(res.config);
      showToast('Preset applied. Restart running GPUs to activate.');
    }
  };

  const handleSaveConfig = async () => {
    if (!draftConfig) return;
    const res = await post('/router-api/config', draftConfig);
    if (res.ok) {
      setDraftConfig(res.config);
      showToast('Configuration saved. Restart workers if GPU settings changed.');
    } else {
      showToast(res.error || 'Failed to save configuration');
      if (res.config) setDraftConfig(res.config);
    }
  };

  const handleSaveInlinePort = async () => {
    const nextPort = Number(portInput);
    if (!Number.isInteger(nextPort) || nextPort < 1 || nextPort > 65535) {
      showToast('Enter a valid port (1–65535)');
      return;
    }
    setSavingPort(true);
    try {
      const res = await post('/router-api/config', { routerPort: nextPort });
      if (res.ok && res.config) {
        setDraftConfig(res.config);
        setEditingPort(false);
        showToast(`Router rebound to port ${nextPort}`);
      } else {
        showToast(res.error || `Failed to bind port ${nextPort}`);
      }
    } finally {
      setSavingPort(false);
    }
  };

  const handleRegenKey = async () => {
    const res = await post('/router-api/api-key/regenerate');
    if (res.ok) {
      setDraftConfig((prev) => (prev ? { ...prev, apiKey: res.apiKey } : prev));
      setShowKey(true);
      showToast('Generated new Router API key');
    }
  };

  const handleDualTest = async () => {
    setTesting(true);
    showToast('Firing parallel test requests across GPUs...');
    try {
      const res = await post('/router-api/test-dual');
      if (res.ok) {
        const workersHit = res.results.map((r) => r.worker.toUpperCase()).join(' + ');
        showToast(`Test passed in ${(res.totalMs / 1000).toFixed(1)}s (${workersHit})`);
      } else {
        showToast(res.error || 'Dual-GPU test failed');
      }
    } catch (e) {
      showToast(`Test error: ${e.message}`);
    } finally {
      setTesting(false);
    }
  };

  const mergedLogs = useMemo(() => {
    if (!state || !state.logs) return [];
    const list = [];
    for (const [ch, entries] of Object.entries(state.logs)) {
      if (logFilter !== 'all' && ch !== logFilter) continue;
      for (const e of entries) list.push(e);
    }
    list.sort((a, b) => a.ts - b.ts);
    return list.slice(-260);
  }, [state, logFilter]);

  useEffect(() => {
    if (tab === 'logs' && logEndRef.current) {
      logEndRef.current.scrollIntoView({ behavior: 'auto' });
    }
  }, [mergedLogs.length, tab]);

  if (!state) {
    return (
      <div className="app-shell" style={{ alignItems: 'center', justifyContent: 'center' }}>
        <div className="card" style={{ padding: 28, textAlign: 'center' }}>
          <div style={{ fontSize: 16, fontWeight: 700, marginBottom: 8 }}>Connecting to Strata Router Engine…</div>
          <div style={{ color: 'var(--muted)' }}>Waiting for local control plane on {ADMIN_BASE}</div>
        </div>
      </div>
    );
  }

  const { config, presets, router, workers, telemetry } = state;
  const anyRunning = workers.some((w) => ['starting', 'ready', 'busy'].includes(w.status));
  const gpuMap = new Map((telemetry.gpus || []).map((g) => [g.index, g]));

  const g0Stats = telemetry.perWorker?.gpu0 || { requests: 0, completionTokens: 0, sharePct: 0, avgDecodeTps: 0, avgTtftMs: 0 };
  const g1Stats = telemetry.perWorker?.gpu1 || { requests: 0, completionTokens: 0, sharePct: 0, avgDecodeTps: 0, avgTtftMs: 0 };
  const totalDistReqs = g0Stats.requests + g1Stats.requests;
  const g0Pct = totalDistReqs > 0 ? Math.round((g0Stats.requests / totalDistReqs) * 100) : 50;
  const g1Pct = totalDistReqs > 0 ? 100 - g0Pct : 50;

  const ramPct = telemetry.hostMemory.totalGiB
    ? Math.min(100, Math.round((telemetry.hostMemory.usedGiB / telemetry.hostMemory.totalGiB) * 100))
    : 0;
  const ramColor =
    telemetry.hostMemory.availableGiB < 8
      ? 'var(--rose)'
      : telemetry.hostMemory.availableGiB < 14
      ? 'var(--amber)'
      : 'var(--emerald)';

  const maxActiveCtx = workers.reduce((m, w) => Math.max(m, w.reportedCtx || w.ctx || 0), 0);
  const anyVision = workers.some((w) => w.visionMode !== 'off');

  const claudeSnippet = `export ANTHROPIC_BASE_URL="${router.endpoint}"
export ANTHROPIC_AUTH_TOKEN="${config.apiKey}"
export ANTHROPIC_MODEL="${config.modelId}"
claude`;

  const openaiSnippet = `export OPENAI_BASE_URL="${router.endpoint}/v1"
export OPENAI_API_KEY="${config.apiKey}"
export OPENAI_MODEL="${config.modelId}"`;

  const curlSnippet = `curl ${router.endpoint}/v1/chat/completions \\
  -H "Authorization: Bearer ${config.apiKey}" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"${config.modelId}","messages":[{"role":"user","content":"Hello!"}],"stream":true}'`;

  const estimatedCustomRam = draftConfig
    ? draftConfig.workers
        .filter((w) => w.enabled)
        .reduce((s, w) => s + (Number(w.ramGib) || 0) + (w.visionMode === 'cpu' ? 1.62 : 0), 0)
    : 0;

  return (
    <div className="app-shell">
      {/* Top Bar */}
      <header className="topbar">
        <div className="brand">
          <div className="brand-icon">
            <Layers size={20} />
          </div>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <h1>Strata Router</h1>
              <span
                className={
                  router.readyCount > 0
                    ? 'pill pill-online'
                    : router.startingAll || anyRunning
                    ? 'pill pill-starting'
                    : 'pill pill-offline'
                }
              >
                <span className={`dot ${router.readyCount > 0 || anyRunning ? 'dot-pulse' : ''}`} />
                {router.readyCount}/{router.enabledCount} GPUs ONLINE
              </span>
            </div>
            <div className="brand-sub">
              Multi-GPU Strata Smart Proxy, Queue Scheduler &amp; Telemetry Console
            </div>
          </div>
        </div>

        <div className="topbar-actions">
          <div className="mode-switch">
            <button
              className={`mode-btn ${viewMode === 'dashboard' ? 'active' : ''}`}
              onClick={() => setViewMode('dashboard')}
            >
              <LayoutDashboard size={13} />
              Control Center
            </button>
            <button
              className={`mode-btn ${viewMode === 'playground' ? 'active' : ''}`}
              onClick={() => setViewMode('playground')}
            >
              <MessageSquareCode size={13} />
              Chat &amp; Browser
            </button>
          </div>

          <select
            className="select-preset"
            value={config.activePreset || 'custom'}
            onChange={(e) => {
              if (e.target.value !== 'custom') handlePresetChange(e.target.value);
            }}
            title="Context & RAM Layout Preset"
          >
            {presets.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} (~{p.estimatedRamGiB} GiB)
              </option>
            ))}
            {config.activePreset === 'custom' && <option value="custom">Custom Layout</option>}
          </select>

          <button
            className="btn"
            onClick={handleDualTest}
            disabled={testing || router.readyCount === 0}
            title="Send parallel requests to verify dual-GPU load distribution"
          >
            <Zap size={14} />
            {testing ? 'Testing…' : 'Test Dual-GPU'}
          </button>

          {!anyRunning ? (
            <button className="btn btn-primary" onClick={handleStartAll} disabled={router.startingAll}>
              <Play size={14} />
              Start Engine
            </button>
          ) : (
            <button className="btn btn-danger" onClick={handleStopAll}>
              <Square size={14} />
              Stop Engine
            </button>
          )}
        </div>
      </header>

      {/* Chat Playground & Built-In Browser (stays mounted so active streams persist across tab switches) */}
      <div style={{ display: viewMode === 'playground' ? 'block' : 'none' }}>
        <ChatPlayground
          router={router}
          config={config}
          workers={workers}
          onToast={showToast}
        />
      </div>

      {/* Control Center Dashboard */}
      <div style={{ display: viewMode === 'dashboard' ? 'flex' : 'none', flexDirection: 'column', gap: 14 }}>
      {/* Single Endpoint & Single API Key Bar */}
      <section className="endpoint-bar">
        <div className="endpoint-group">
          <div className="kv-chip">
            <span className="kv-label">Endpoint</span>
            {!editingPort ? (
              <>
                <span className="mono" style={{ color: 'var(--cyan)', fontWeight: 600 }}>
                  {router.endpoint}/v1
                </span>
                <button
                  className="btn btn-icon btn-sm"
                  style={{ border: 'none', background: 'transparent' }}
                  onClick={() => {
                    setPortInput(String(config.routerPort));
                    setEditingPort(true);
                  }}
                  title="Change router port"
                >
                  <Pencil size={12} />
                </button>
                <button
                  className="btn btn-icon btn-sm"
                  style={{ border: 'none', background: 'transparent' }}
                  onClick={() => copyText(`${router.endpoint}/v1`, 'ep', 'Endpoint URL')}
                  title="Copy OpenAI Base URL"
                >
                  {copiedId === 'ep' ? <Check size={13} color="#34d399" /> : <Copy size={13} />}
                </button>
              </>
            ) : (
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                <span className="mono" style={{ color: 'var(--muted)' }}>http://{config.routerHost}:</span>
                <input
                  className="input mono"
                  type="number"
                  min={1}
                  max={65535}
                  value={portInput}
                  onChange={(e) => setPortInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleSaveInlinePort();
                    if (e.key === 'Escape') setEditingPort(false);
                  }}
                  autoFocus
                  style={{ width: 82, padding: '3px 7px', fontSize: 12 }}
                />
                <button
                  className="btn btn-sm btn-primary"
                  style={{ padding: '3px 8px' }}
                  disabled={savingPort}
                  onClick={handleSaveInlinePort}
                  title="Apply new port"
                >
                  <Check size={12} />
                </button>
                <button
                  className="btn btn-sm"
                  style={{ padding: '3px 6px' }}
                  disabled={savingPort}
                  onClick={() => setEditingPort(false)}
                  title="Cancel"
                >
                  <X size={12} />
                </button>
              </div>
            )}
          </div>

          <div className="kv-chip">
            <KeyRound size={13} color="#818cf8" />
            <span className="kv-label">API Key</span>
            <span className="mono" style={{ color: 'var(--text)' }}>
              {showKey ? config.apiKey : `${config.apiKey.slice(0, 13)}••••••••••••`}
            </span>
            <button
              className="btn btn-icon btn-sm"
              style={{ border: 'none', background: 'transparent' }}
              onClick={() => setShowKey((s) => !s)}
              title={showKey ? 'Hide key' : 'Reveal key'}
            >
              {showKey ? <EyeOff size={13} /> : <Eye size={13} />}
            </button>
            <button
              className="btn btn-icon btn-sm"
              style={{ border: 'none', background: 'transparent' }}
              onClick={() => copyText(config.apiKey, 'key', 'API Key')}
              title="Copy API Key"
            >
              {copiedId === 'key' ? <Check size={13} color="#34d399" /> : <Copy size={13} />}
            </button>
            <button
              className="btn btn-icon btn-sm"
              style={{ border: 'none', background: 'transparent', color: 'var(--amber)' }}
              onClick={handleRegenKey}
              title="Regenerate API Key"
            >
              <RefreshCw size={12} />
            </button>
          </div>

          <div className="kv-chip">
            <span className="kv-label">Model</span>
            <span className="mono">{config.modelId}</span>
          </div>
        </div>

        <div className="endpoint-group">
          <span className="pill pill-indigo">Max Context: {fmtCtx(maxActiveCtx)}</span>
          <span className="pill pill-online">Vision: {anyVision ? 'Enabled' : 'Off'}</span>
          <span className="pill pill-offline">OpenAI + Anthropic SSE</span>
        </div>
      </section>

      {/* KPI Strip */}
      <section className="kpi-grid">
        <div className="card">
          <div className="kpi-label">
            <span>Aggregate Speed</span>
            <Gauge size={14} color="#38bdf8" />
          </div>
          <div className="kpi-value mono" style={{ color: router.aggregateLiveTps > 0 ? 'var(--cyan)' : 'var(--text)' }}>
            {router.aggregateLiveTps > 0 ? `${router.aggregateLiveTps}` : `${telemetry.avgDecodeTps || 0}`}
            <span style={{ fontSize: 12, fontWeight: 500, color: 'var(--muted)', marginLeft: 5 }}>tok/s</span>
          </div>
          <div className="kpi-sub">
            Avg {telemetry.avgDecodeTps || 0} t/s · Prefill{' '}
            <span style={{ color: 'var(--indigo)', fontWeight: 600 }}>
              {telemetry.avgPrefillTps ? `${fmtSpeed(telemetry.avgPrefillTps)} t/s` : '—'}
            </span>
          </div>
        </div>

        <div className="card">
          <div className="kpi-label">
            <span>Requests Routed</span>
            <Activity size={14} color="#34d399" />
          </div>
          <div className="kpi-value mono">
            {telemetry.totalRequests}
            {(telemetry.activeRequests.length > 0 || (telemetry.queuedRequests?.length || 0) > 0) && (
              <span style={{ fontSize: 11.5, color: 'var(--cyan)', marginLeft: 8 }}>
                ({telemetry.activeRequests.length} active
                {(telemetry.queuedRequests?.length || 0) > 0 ? ` · ${telemetry.queuedRequests.length} queued` : ''})
              </span>
            )}
          </div>
          <div className="kpi-sub">
            {telemetry.totalErrors} errors · {fmtTokens(telemetry.totalCompletionTokens)} out tok
          </div>
        </div>

        <div className="card">
          <div className="kpi-label">
            <span>First Token (TTFT)</span>
            <Flame size={14} color="#fbbf24" />
          </div>
          <div className="kpi-value mono">
            {telemetry.avgTtftMs ? `${telemetry.avgTtftMs}` : '—'}
            <span style={{ fontSize: 12, fontWeight: 500, color: 'var(--muted)', marginLeft: 4 }}>ms</span>
          </div>
          <div className="kpi-sub">
            P50: {telemetry.p50TtftMs || 0}ms · P95: {telemetry.p95TtftMs || 0}ms
          </div>
        </div>

        <div className="card">
          <div className="kpi-label">
            <span>KV Prefix Cache Hit</span>
            <Layers size={14} color="#818cf8" />
          </div>
          <div className="kpi-value mono" style={{ color: 'var(--indigo)' }}>
            {telemetry.cacheHitRatePct}%
          </div>
          <div className="kpi-sub">
            {fmtTokens(telemetry.totalCachedTokens)} / {fmtTokens(telemetry.totalPromptTokens)} prompt tok
          </div>
        </div>

        <div className="card">
          <div className="kpi-label">
            <span>Host System RAM</span>
            <Cpu size={14} color={ramColor} />
          </div>
          <div className="kpi-value mono">
            {telemetry.hostMemory.usedGiB}
            <span style={{ fontSize: 12, fontWeight: 500, color: 'var(--muted)' }}>
              {' '}/ {telemetry.hostMemory.totalGiB} GiB
            </span>
          </div>
          <div className="bar-track" style={{ marginTop: 7 }}>
            <div className="bar-fill" style={{ width: `${ramPct}%`, background: ramColor }} />
          </div>
          <div className="kpi-sub">
            {telemetry.hostMemory.availableGiB} GiB free · Swap {telemetry.hostMemory.swapUsedGiB} GiB
          </div>
        </div>
      </section>

      {/* Dual GPU Worker Cards */}
      <section className="two-col">
        {workers.map((w, idx) => {
          const hw = gpuMap.get(w.gpu) || {};
          const wStats = telemetry.perWorker?.[w.id] || {
            requests: 0,
            avgDecodeTps: 0,
            avgTtftMs: 0,
            sharePct: 0,
            completionTokens: 0,
          };
          const vramUsedGiB = hw.vramUsedMiB ? (hw.vramUsedMiB / 1024).toFixed(1) : '0.0';
          const vramTotalGiB = hw.vramTotalMiB ? (hw.vramTotalMiB / 1024).toFixed(1) : '24.0';
          const vramPct = hw.vramTotalMiB ? Math.round((hw.vramUsedMiB / hw.vramTotalMiB) * 100) : 0;
          const accent = idx === 0 ? 'var(--cyan)' : 'var(--emerald)';
          const isRunning = ['starting', 'ready', 'busy'].includes(w.status);

          return (
            <div key={w.id} className={`card worker-card ${idx === 0 ? 'gpu0' : 'gpu1'}`}>
              <div className="worker-header">
                <div>
                  <div className="worker-title">
                    <Server size={15} color={accent} />
                    <span>{w.name}</span>
                    <span className={statusPillClass(w.status)}>
                      <span className={`dot ${w.status === 'busy' || w.status === 'starting' ? 'dot-pulse' : ''}`} />
                      {w.status.toUpperCase()}
                    </span>
                  </div>
                  <div className="worker-specs mono">
                    <span className="spec-tag" style={{ color: accent, borderColor: 'rgba(148,163,184,0.28)', fontWeight: 600 }}>
                      {w.modelLabel || 'Mistral 5 Ultra'}
                    </span>
                    {!w.modelInstalled && (
                      <span className="spec-tag" style={{ color: '#fda4af', borderColor: 'rgba(251,113,133,0.45)', background: 'var(--rose-soft)' }}>
                        NOT DOWNLOADED
                      </span>
                    )}
                    <span className="spec-tag">CUDA:{w.gpu}</span>
                    <span className="spec-tag">:{w.port}</span>
                    <span className="spec-tag">CTX {fmtCtx(w.reportedCtx || w.ctx)}</span>
                    {w.modelKind !== 'qwen4-35b' && <span className="spec-tag">RAM ≤{w.ramGib}G</span>}
                    <span className="spec-tag">Vision {w.visionMode.toUpperCase()}</span>
                    <span className="spec-tag">{w.modelKind === 'qwen4-35b' ? 'MTP' : 'DMTP5'} {w.dmtp5 ? 'ON' : 'OFF'}</span>
                    {w.hotPrefixHash && (
                      <span className="spec-tag" style={{ color: 'var(--indigo)', borderColor: 'rgba(129,140,248,0.35)' }}>
                        Hot KV {fmtTokens(w.hotPrefixTokens)}
                      </span>
                    )}
                  </div>
                </div>

                <div style={{ display: 'flex', gap: 6 }}>
                  {!isRunning ? (
                    <button
                      className="btn btn-sm"
                      onClick={() => post(`/router-api/worker/${w.id}/start`)}
                      title="Start this GPU worker"
                    >
                      <Play size={12} /> Start
                    </button>
                  ) : (
                    <>
                      <button
                        className="btn btn-sm btn-icon"
                        onClick={() => post(`/router-api/worker/${w.id}/restart`)}
                        title="Restart worker"
                      >
                        <RefreshCw size={12} />
                      </button>
                      <button
                        className="btn btn-sm btn-danger"
                        onClick={() => post(`/router-api/worker/${w.id}/stop`)}
                        title="Stop worker"
                      >
                        <Square size={12} /> Stop
                      </button>
                    </>
                  )}
                </div>
              </div>

              {!w.modelInstalled && !w.lastError && (
                <div
                  className="mono"
                  style={{
                    fontSize: 11.5,
                    color: '#fcd34d',
                    background: 'var(--amber-soft)',
                    border: '1px solid rgba(251,191,36,0.35)',
                    borderRadius: 8,
                    padding: '6px 9px',
                  }}
                >
                  {w.installHint}
                </div>
              )}

              {w.lastError && (
                <div
                  className="mono"
                  style={{
                    fontSize: 11.5,
                    color: '#fda4af',
                    background: 'var(--rose-soft)',
                    border: '1px solid rgba(251,113,133,0.3)',
                    borderRadius: 8,
                    padding: '6px 9px',
                  }}
                >
                  {w.lastError}
                </div>
              )}

              <div className="worker-metrics-row">
                <div className="mini-metric">
                  <div className="mini-metric-label">Decode Speed</div>
                  <div className="mini-metric-val mono" style={{ color: w.liveTps > 0 ? accent : 'var(--text)' }}>
                    {w.liveTps > 0 ? w.liveTps : wStats.avgDecodeTps || 0}{' '}
                    <span style={{ fontSize: 10.5, color: 'var(--muted)' }}>t/s</span>
                  </div>
                </div>
                <div className="mini-metric">
                  <div className="mini-metric-label">Prefill Speed</div>
                  <div className="mini-metric-val mono" style={{ color: 'var(--indigo)' }}>
                    {wStats.avgPrefillTps ? fmtSpeed(wStats.avgPrefillTps) : '—'}{' '}
                    <span style={{ fontSize: 10.5, color: 'var(--muted)' }}>t/s</span>
                  </div>
                </div>
                <div className="mini-metric">
                  <div className="mini-metric-label">Avg TTFT</div>
                  <div className="mini-metric-val mono">
                    {wStats.avgTtftMs || 0} <span style={{ fontSize: 10.5, color: 'var(--muted)' }}>ms</span>
                  </div>
                </div>
                <div className="mini-metric">
                  <div className="mini-metric-label">Requests Share</div>
                  <div className="mini-metric-val mono">
                    {wStats.requests} <span style={{ fontSize: 10.5, color: 'var(--muted)' }}>({wStats.sharePct}%)</span>
                  </div>
                </div>
              </div>

              <div className="hw-row">
                <div>
                  <div className="hw-item-head mono">
                    <span>VRAM</span>
                    <span>{vramUsedGiB} / {vramTotalGiB} GiB ({vramPct}%)</span>
                  </div>
                  <div className="bar-track">
                    <div className="bar-fill" style={{ width: `${vramPct}%`, background: accent }} />
                  </div>
                </div>

                <div>
                  <div className="hw-item-head mono">
                    <span>GPU Util</span>
                    <span>{hw.utilizationPct ?? 0}%</span>
                  </div>
                  <div className="bar-track">
                    <div className="bar-fill" style={{ width: `${hw.utilizationPct ?? 0}%`, background: 'var(--indigo)' }} />
                  </div>
                </div>

                <div>
                  <div className="hw-item-head mono">
                    <span>Temp</span>
                    <span style={{ color: (hw.tempC || 0) >= 78 ? 'var(--rose)' : 'var(--text)' }}>
                      {hw.tempC ?? '-'}°C
                    </span>
                  </div>
                  <div className="bar-track">
                    <div
                      className="bar-fill"
                      style={{
                        width: `${Math.min(100, hw.tempC || 0)}%`,
                        background: (hw.tempC || 0) >= 78 ? 'var(--rose)' : (hw.tempC || 0) >= 65 ? 'var(--amber)' : 'var(--emerald)',
                      }}
                    />
                  </div>
                </div>

                <div>
                  <div className="hw-item-head mono">
                    <span>Power</span>
                    <span>{Math.round(hw.powerW || 0)}W</span>
                  </div>
                  <div className="bar-track">
                    <div
                      className="bar-fill"
                      style={{
                        width: `${Math.min(100, Math.round(((hw.powerW || 0) / (hw.powerLimitW || 280)) * 100))}%`,
                        background: 'var(--amber)',
                      }}
                    />
                  </div>
                </div>
              </div>
            </div>
          );
        })}
      </section>

      {/* Analytics Row: Speed Chart & Request Distribution */}
      <section className="two-col">
        <div className="card">
          <div className="section-header">
            <div className="section-title">
              <Gauge size={15} color="#38bdf8" />
              Throughput &amp; Decode Speed
            </div>
            <div className="legend">
              <span className="legend-item"><span className="legend-dot" style={{ background: 'var(--cyan)' }} /> GPU 0</span>
              <span className="legend-item"><span className="legend-dot" style={{ background: 'var(--emerald)' }} /> GPU 1</span>
              <span className="legend-item"><span className="legend-dot" style={{ background: 'var(--indigo)' }} /> Aggregate</span>
            </div>
          </div>
          <SpeedTimelineChart speedSeries={telemetry.speedSeries} recentRequests={telemetry.recentRequests} />
        </div>

        <div className="card" style={{ display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
          <div>
            <div className="section-header">
              <div className="section-title">
                <Activity size={15} color="#34d399" />
                Request Distribution &amp; Smart Routing
              </div>
              <button
                className="btn btn-sm"
                onClick={async () => {
                  await post('/router-api/stats/reset');
                  showToast('Statistics cleared');
                }}
              >
                <RotateCcw size={12} /> Reset Stats
              </button>
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 6 }}>
              <span className="mono" style={{ color: 'var(--cyan)' }}>
                GPU 0: {g0Stats.requests} reqs ({g0Pct}%) · {fmtTokens(g0Stats.completionTokens)} tok
              </span>
              <span className="mono" style={{ color: 'var(--emerald)' }}>
                GPU 1: {g1Stats.requests} reqs ({g1Pct}%) · {fmtTokens(g1Stats.completionTokens)} tok
              </span>
            </div>

            <div className="dist-bar">
              <div className="dist-seg" style={{ width: `${g0Pct}%`, background: 'var(--cyan)' }}>
                {g0Pct >= 14 ? `G0 ${g0Pct}%` : ''}
              </div>
              <div className="dist-seg" style={{ width: `${g1Pct}%`, background: 'var(--emerald)' }}>
                {g1Pct >= 14 ? `G1 ${g1Pct}%` : ''}
              </div>
            </div>

            <div className="route-grid">
              <div className="route-box">
                <div className="mini-metric-label">Prefix Sticky (KV Hit)</div>
                <div className="mini-metric-val mono" style={{ color: 'var(--indigo)' }}>
                  {telemetry.routes?.['prefix-sticky'] || 0}
                </div>
              </div>
              <div className="route-box">
                <div className="mini-metric-label">Balanced (Least Busy)</div>
                <div className="mini-metric-val mono" style={{ color: 'var(--emerald)' }}>
                  {telemetry.routes?.['least-busy'] || 0}
                </div>
              </div>
              <div className="route-box">
                <div className="mini-metric-label">Busy Spillover</div>
                <div className="mini-metric-val mono" style={{ color: 'var(--cyan)' }}>
                  {telemetry.routes?.['busy-spillover'] || 0}
                </div>
              </div>
              <div className="route-box">
                <div className="mini-metric-label">Context Overflow (&gt;262K)</div>
                <div className="mini-metric-val mono" style={{ color: 'var(--amber)' }}>
                  {telemetry.routes?.['ctx-overflow'] || 0}
                </div>
              </div>
              <div className="route-box">
                <div className="mini-metric-label">Auto Failover</div>
                <div className="mini-metric-val mono" style={{ color: 'var(--rose)' }}>
                  {telemetry.routes?.failover || 0}
                </div>
              </div>
              <div className="route-box">
                <div className="mini-metric-label">Smart Queue Dispatches</div>
                <div className="mini-metric-val mono" style={{ color: 'var(--cyan)' }}>
                  {telemetry.routes?.['queued-dispatch'] || 0}
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Bottom Tabbed Panel */}
      <section className="card">
        <div className="tabs">
          <button className={`tab-btn ${tab === 'requests' ? 'active' : ''}`} onClick={() => setTab('requests')}>
            <Activity size={14} />
            Live &amp; Recent Requests (
            {telemetry.recentRequests.length +
              telemetry.activeRequests.length +
              (telemetry.queuedRequests?.length || 0)}
            )
          </button>
          <button className={`tab-btn ${tab === 'logs' ? 'active' : ''}`} onClick={() => setTab('logs')}>
            <Terminal size={14} />
            Engine Logs
          </button>
          <button className={`tab-btn ${tab === 'config' ? 'active' : ''}`} onClick={() => setTab('config')}>
            <Settings size={14} />
            Configuration &amp; Agent Setup
          </button>
        </div>

        {/* Requests Tab */}
        {tab === 'requests' && (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Time</th>
                  <th>GPU</th>
                  <th>Route</th>
                  <th>Endpoint</th>
                  <th>Prompt / Cached</th>
                  <th>Output</th>
                  <th>TTFT</th>
                  <th>Prefill</th>
                  <th>Decode</th>
                  <th>Duration</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody className="mono">
                {(telemetry.queuedRequests || []).map((q) => (
                  <tr key={`queued-${q.id}`} style={{ background: 'rgba(251,191,36,0.06)' }}>
                    <td>{fmtTime(q.enqueuedAt)}</td>
                    <td>
                      <span className="pill pill-starting" style={{ padding: '2px 7px' }}>
                        {q.preferredWorkerId ? `WAIT ${q.preferredWorkerId.toUpperCase()}` : 'QUEUE'}
                      </span>
                    </td>
                    <td><span className="pill pill-starting" style={{ padding: '2px 7px', fontSize: 10.5 }}>Queued</span></td>
                    <td>{q.endpoint}</td>
                    <td>~{fmtTokens(q.estimatedInputTokens)}</td>
                    <td>—</td>
                    <td>—</td>
                    <td>—</td>
                    <td style={{ color: 'var(--amber)' }}>waiting…</td>
                    <td>{((Date.now() - q.enqueuedAt) / 1000).toFixed(1)}s</td>
                    <td><span className="pill pill-starting" style={{ padding: '2px 7px' }}>QUEUED</span></td>
                  </tr>
                ))}

                {telemetry.activeRequests.map((r) => (
                  <tr key={`active-${r.id}`} style={{ background: 'rgba(56,189,248,0.06)' }}>
                    <td>{fmtTime(r.startedAt)}</td>
                    <td>
                      <span
                        className="pill"
                        style={{
                          padding: '2px 7px',
                          background: r.workerId === 'gpu1' ? 'var(--emerald-soft)' : 'var(--cyan-soft)',
                          color: r.workerId === 'gpu1' ? 'var(--emerald)' : 'var(--cyan)',
                        }}
                      >
                        {r.workerId.toUpperCase()}
                      </span>
                    </td>
                    <td>{routeBadge(r.routeReason)}</td>
                    <td>{r.endpoint}</td>
                    <td>~{fmtTokens(r.estimatedInputTokens)}</td>
                    <td>{r.tokensSeen || '…'}</td>
                    <td>{r.ttftMs != null ? `${r.ttftMs}ms` : '…'}</td>
                    <td style={{ color: 'var(--indigo)' }}>…</td>
                    <td style={{ color: 'var(--cyan)' }}>{r.liveTps ? `${r.liveTps} t/s` : 'prefill…'}</td>
                    <td>{((Date.now() - r.startedAt) / 1000).toFixed(1)}s</td>
                    <td>
                      <span className="pill pill-busy" style={{ padding: '2px 7px' }}>LIVE</span>
                    </td>
                  </tr>
                ))}

                {telemetry.recentRequests.map((r) => (
                  <tr key={r.id}>
                    <td style={{ color: 'var(--muted)' }}>{fmtTime(r.ts)}</td>
                    <td>
                      <span
                        className="pill"
                        style={{
                          padding: '2px 7px',
                          background: r.workerId === 'gpu1' ? 'var(--emerald-soft)' : 'var(--cyan-soft)',
                          color: r.workerId === 'gpu1' ? 'var(--emerald)' : 'var(--cyan)',
                        }}
                      >
                        {(r.workerId || '?').toUpperCase()}
                      </span>
                    </td>
                    <td>{routeBadge(r.routeReason)}</td>
                    <td>
                      {r.endpoint}
                      {r.hasVision && <span style={{ color: 'var(--amber)', marginLeft: 6 }}>[IMG]</span>}
                    </td>
                    <td>
                      {fmtTokens(r.promptTokens)}
                      {r.cachedTokens > 0 && (
                        <span style={{ color: 'var(--indigo)', marginLeft: 5 }}>
                          ({fmtTokens(r.cachedTokens)} kv)
                        </span>
                      )}
                    </td>
                    <td>{fmtTokens(r.completionTokens)}</td>
                    <td>{r.ttftMs != null ? `${r.ttftMs}ms` : '—'}</td>
                    <td style={{ color: 'var(--indigo)' }}>
                      {r.prefillTps ? `${fmtSpeed(r.prefillTps)} t/s` : '—'}
                    </td>
                    <td style={{ color: 'var(--emerald)', fontWeight: 600 }}>
                      {r.decodeTps ? `${r.decodeTps} t/s` : '—'}
                    </td>
                    <td>
                      {(r.durationMs / 1000).toFixed(2)}s
                      {r.queueWaitMs > 25 && (
                        <span style={{ color: 'var(--amber)', marginLeft: 5, fontSize: 10.5 }}>
                          (+{(r.queueWaitMs / 1000).toFixed(1)}s q)
                        </span>
                      )}
                    </td>
                    <td>
                      <span
                        className={`pill ${r.statusCode >= 400 ? 'pill-error' : 'pill-online'}`}
                        style={{ padding: '2px 7px' }}
                      >
                        {r.statusCode}
                      </span>
                    </td>
                  </tr>
                ))}

                {telemetry.activeRequests.length === 0 && telemetry.recentRequests.length === 0 && (
                  <tr>
                    <td colSpan={11} style={{ textAlign: 'center', padding: 26, color: 'var(--muted)' }}>
                      No requests routed yet. Start the engine and click <strong>Test Dual-GPU</strong> or point your coding agent to{' '}
                      <span style={{ color: 'var(--cyan)' }}>{router.endpoint}/v1</span>.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}

        {/* Logs Tab */}
        {tab === 'logs' && (
          <div>
            <div style={{ display: 'flex', gap: 6, marginBottom: 10 }}>
              {['all', 'router', 'gpu0', 'gpu1'].map((ch) => (
                <button
                  key={ch}
                  className={`btn btn-sm ${logFilter === ch ? 'btn-primary' : ''}`}
                  onClick={() => setLogFilter(ch)}
                >
                  {ch.toUpperCase()}
                </button>
              ))}
            </div>
            <div className="log-box">
              {mergedLogs.length === 0 ? (
                <div style={{ color: 'var(--dim)' }}>No logs recorded yet.</div>
              ) : (
                mergedLogs.map((l, i) => (
                  <div key={`${l.ts}-${i}`} className="log-line">
                    <span className="log-ts">{fmtTime(l.ts)}</span>
                    <span
                      className="log-ch"
                      style={{
                        color:
                          l.channel === 'gpu0'
                            ? 'var(--cyan)'
                            : l.channel === 'gpu1'
                            ? 'var(--emerald)'
                            : 'var(--indigo)',
                      }}
                    >
                      [{l.channel}]
                    </span>
                    <span style={{ color: l.text.includes('ERROR') ? '#fda4af' : '#cbd5e1' }}>{l.text}</span>
                  </div>
                ))
              )}
              <div ref={logEndRef} />
            </div>
          </div>
        )}

        {/* Config & Snippets Tab */}
        {tab === 'config' && draftConfig && (
          <div className="config-grid">
            <div>
              <div className="section-title" style={{ marginBottom: 10 }}>
                <Sliders size={14} color="#38bdf8" />
                Router &amp; Dual-GPU Engine Settings
              </div>

              <div className="field-row">
                <div className="field">
                  <label>Listen Host</label>
                  <input
                    className="input mono"
                    value={draftConfig.routerHost}
                    onChange={(e) => setDraftConfig({ ...draftConfig, routerHost: e.target.value })}
                  />
                </div>
                <div className="field">
                  <label>Router Port</label>
                  <input
                    className="input mono"
                    type="number"
                    value={draftConfig.routerPort}
                    onChange={(e) => setDraftConfig({ ...draftConfig, routerPort: Number(e.target.value) })}
                  />
                </div>
              </div>

              <div className="field-row">
                <div className="field">
                  <label>Unified API Key</label>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <input
                      className="input mono"
                      style={{ flex: 1 }}
                      value={draftConfig.apiKey}
                      onChange={(e) => setDraftConfig({ ...draftConfig, apiKey: e.target.value })}
                    />
                    <button className="btn btn-sm" onClick={handleRegenKey} title="Generate new random key">
                      <RefreshCw size={12} /> Regenerate
                    </button>
                  </div>
                </div>
                <div className="field">
                  <label>Sticky Session TTL (minutes)</label>
                  <input
                    className="input mono"
                    type="number"
                    value={draftConfig.stickyTtlMinutes}
                    onChange={(e) => setDraftConfig({ ...draftConfig, stickyTtlMinutes: Number(e.target.value) })}
                  />
                </div>
              </div>

              <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', marginBottom: 14, fontSize: 12 }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={draftConfig.requireApiKey}
                    onChange={(e) => setDraftConfig({ ...draftConfig, requireApiKey: e.target.checked })}
                  />
                  Require API Key
                </label>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={draftConfig.spilloverWhenBusy}
                    onChange={(e) => setDraftConfig({ ...draftConfig, spilloverWhenBusy: e.target.checked })}
                  />
                  Spillover to idle GPU when sticky GPU busy
                </label>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={draftConfig.staggeredStartup}
                    onChange={(e) => setDraftConfig({ ...draftConfig, staggeredStartup: e.target.checked })}
                  />
                  Staggered GPU startup (safer RAM load)
                </label>
              </div>

              {draftConfig.workers.map((w, idx) => (
                <div
                  key={w.id}
                  style={{
                    background: 'var(--surface-2)',
                    border: '1px solid var(--border)',
                    borderRadius: 10,
                    padding: 10,
                    marginBottom: 10,
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 8, fontWeight: 700 }}>
                    <span style={{ color: idx === 0 ? 'var(--cyan)' : 'var(--emerald)' }}>
                      {w.name} (CUDA:{w.gpu} · :{w.port})
                    </span>
                    <label style={{ fontSize: 11.5, fontWeight: 500, display: 'flex', alignItems: 'center', gap: 5 }}>
                      <input
                        type="checkbox"
                        checked={w.enabled}
                        onChange={(e) => {
                          const next = draftConfig.workers.map((item, i) =>
                            i === idx ? { ...item, enabled: e.target.checked } : item
                          );
                          setDraftConfig({ ...draftConfig, workers: next });
                        }}
                      />
                      Enabled
                    </label>
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: '1.3fr repeat(5, minmax(0, 1fr))', gap: 8 }}>
                    <div className="field">
                      <label>Model</label>
                      <select
                        className="select"
                        value={w.modelKind || 'nemochonk-ultra'}
                        onChange={(e) => {
                          const mk = e.target.value;
                          const labelMap = {
                            'nemochonk-ultra': `GPU ${w.gpu} · Mistral 5 Ultra`,
                            'nemochonk-compact': `GPU ${w.gpu} · Mistral 5 Compact`,
                            'qwen4-35b': `GPU ${w.gpu} · Qwen4 35B`,
                          };
                          const next = draftConfig.workers.map((item, i) =>
                            i === idx
                              ? {
                                  ...item,
                                  modelKind: mk,
                                  name: labelMap[mk] || item.name,
                                  ramGib: mk === 'qwen4-35b' ? 6 : mk === 'nemochonk-compact' ? 26 : 38,
                                  visionMode: mk === 'qwen4-35b' ? 'gpu' : 'cpu',
                                }
                              : item
                          );
                          setDraftConfig({ ...draftConfig, workers: next });
                        }}
                      >
                        <option value="nemochonk-ultra">Mistral 5 Ultra</option>
                        <option value="nemochonk-compact">Mistral 5 Compact</option>
                        <option value="qwen4-35b">Qwen4-35B-A3B</option>
                      </select>
                    </div>
                    <div className="field">
                      <label>Worker Port</label>
                      <input
                        className="input mono"
                        type="number"
                        min={1024}
                        max={65535}
                        value={w.port}
                        onChange={(e) => {
                          const next = draftConfig.workers.map((item, i) =>
                            i === idx ? { ...item, port: Number(e.target.value) } : item
                          );
                          setDraftConfig({ ...draftConfig, workers: next });
                        }}
                      />
                    </div>
                    <div className="field">
                      <label>Context</label>
                      <select
                        className="select mono"
                        value={w.ctx}
                        onChange={(e) => {
                          const next = draftConfig.workers.map((item, i) =>
                            i === idx ? { ...item, ctx: Number(e.target.value) } : item
                          );
                          setDraftConfig({ ...draftConfig, workers: next });
                        }}
                      >
                        <option value={131072}>131K</option>
                        <option value={262144}>262K</option>
                        <option value={393216}>384K</option>
                        <option value={524288}>512K</option>
                        <option value={1048576}>1M</option>
                      </select>
                    </div>
                    <div className="field">
                      <label>RAM Cap (GiB)</label>
                      <input
                        className="input mono"
                        type="number"
                        min={16}
                        max={48}
                        value={w.ramGib}
                        onChange={(e) => {
                          const next = draftConfig.workers.map((item, i) =>
                            i === idx ? { ...item, ramGib: Number(e.target.value) } : item
                          );
                          setDraftConfig({ ...draftConfig, workers: next });
                        }}
                      />
                    </div>
                    <div className="field">
                      <label>Vision Mode</label>
                      <select
                        className="select"
                        value={w.visionMode}
                        onChange={(e) => {
                          const next = draftConfig.workers.map((item, i) =>
                            i === idx ? { ...item, visionMode: e.target.value } : item
                          );
                          setDraftConfig({ ...draftConfig, workers: next });
                        }}
                      >
                        <option value="cpu">CPU (More VRAM)</option>
                        <option value="gpu">GPU (Faster Img)</option>
                        <option value="off">Off</option>
                      </select>
                    </div>
                    <div className="field">
                      <label>DMTP5 Draft</label>
                      <select
                        className="select"
                        value={w.dmtp5 ? 'on' : 'off'}
                        onChange={(e) => {
                          const next = draftConfig.workers.map((item, i) =>
                            i === idx ? { ...item, dmtp5: e.target.value === 'on' } : item
                          );
                          setDraftConfig({ ...draftConfig, workers: next });
                        }}
                      >
                        <option value="on">Enabled</option>
                        <option value="off">Disabled</option>
                      </select>
                    </div>
                  </div>
                </div>
              ))}

              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 10 }}>
                <span className="mono" style={{ fontSize: 12, color: estimatedCustomRam > 70 ? 'var(--amber)' : 'var(--muted)' }}>
                  Estimated pinned RAM: ~{estimatedCustomRam.toFixed(1)} GiB (avail: {telemetry.hostMemory.availableGiB} GiB)
                </span>
                <button className="btn btn-primary" onClick={handleSaveConfig}>
                  Save Configuration
                </button>
              </div>
            </div>

            {/* Client Snippets */}
            <div>
              <div className="section-title" style={{ marginBottom: 10 }}>
                <KeyRound size={14} color="#818cf8" />
                Coding Agent Integration (1 Endpoint · 1 API Key)
              </div>

              <div style={{ marginBottom: 12 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ fontWeight: 600, fontSize: 12 }}>Claude Code (Anthropic Messages API)</span>
                  <button
                    className="btn btn-sm"
                    onClick={() => copyText(claudeSnippet, 'claude', 'Claude Code env')}
                  >
                    {copiedId === 'claude' ? <Check size={12} color="#34d399" /> : <Copy size={12} />} Copy
                  </button>
                </div>
                <div className="code-block">{claudeSnippet}</div>
              </div>

              <div style={{ marginBottom: 12 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ fontWeight: 600, fontSize: 12 }}>OpenCode / Codex / Cline / Roo / Aider (OpenAI API)</span>
                  <button
                    className="btn btn-sm"
                    onClick={() => copyText(openaiSnippet, 'openai', 'OpenAI env')}
                  >
                    {copiedId === 'openai' ? <Check size={12} color="#34d399" /> : <Copy size={12} />} Copy
                  </button>
                </div>
                <div className="code-block">{openaiSnippet}</div>
              </div>

              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ fontWeight: 600, fontSize: 12 }}>Quick cURL Smoke Test</span>
                  <button
                    className="btn btn-sm"
                    onClick={() => copyText(curlSnippet, 'curl', 'cURL command')}
                  >
                    {copiedId === 'curl' ? <Check size={12} color="#34d399" /> : <Copy size={12} />} Copy
                  </button>
                </div>
                <div className="code-block">{curlSnippet}</div>
              </div>
            </div>
          </div>
        )}
      </section>
      </div>

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
