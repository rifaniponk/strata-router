import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Download,
  ExternalLink,
  Globe,
  Image as ImageIcon,
  Layers,
  Monitor,
  PanelRightClose,
  PanelRightOpen,
  Play,
  Plus,
  RefreshCw,
  Send,
  SlidersHorizontal,
  Smartphone,
  Sparkles,
  Square,
  Tablet,
  Terminal,
  Trash2,
  User,
  X,
} from 'lucide-react';

function uid() {
  return Math.random().toString(36).slice(2, 10);
}

const STARTER_PROMPTS = [
  {
    label: 'Interactive Dashboard',
    prompt:
      'Build a single-file interactive dark-mode GPU Cluster Monitor dashboard in HTML/CSS/JS with animated sparkline charts, live toggleable alerts, and interactive node filters. Output one complete ```html``` block.',
  },
  {
    label: 'Canvas Particle Toy',
    prompt:
      'Create a single-file interactive neon gravity particle sandbox using HTML5 Canvas where clicking spawns glowing orbs and sliders control gravity and trails. Output one complete ```html``` block.',
  },
  {
    label: 'SVG Architecture',
    prompt:
      'Design a crisp modern dark-theme SVG architecture diagram showing a Smart Router load-balancing coding agents across Dual GPUs with KV prefix caching. Output one ```svg``` block.',
  },
  {
    label: 'Algorithm Check',
    prompt:
      'Write a clean, well-typed TypeScript LRU cache with O(1) get/set and TTL expiration, plus 3 brief usage examples.',
  },
];

// Parse markdown into structured text & fenced code segments
function parseSegments(text) {
  if (!text) return [];
  const segments = [];
  const regex = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)(?:```|$)/g;
  let lastIndex = 0;
  let match;
  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ type: 'text', content: text.slice(lastIndex, match.index) });
    }
    const lang = (match[1] || 'text').toLowerCase();
    const code = match[2] || '';
    const closed = match[0].endsWith('```');
    segments.push({ type: 'code', lang, code, closed });
    lastIndex = regex.lastIndex;
  }
  if (lastIndex < text.length) {
    segments.push({ type: 'text', content: text.slice(lastIndex) });
  }
  return segments;
}

// Extract the best previewable HTML/SVG artifact from a message's markdown
function extractArtifactFromText(text) {
  if (!text) return null;
  const segs = parseSegments(text);
  const codeBlocks = segs.filter((s) => s.type === 'code');

  // 1. Explicit HTML block
  const htmlBlock = [...codeBlocks]
    .reverse()
    .find(
      (b) =>
        b.lang === 'html' ||
        b.lang === 'htm' ||
        /<!doctype html|<html[\s>]/i.test(b.code)
    );

  if (htmlBlock) {
    // If model also wrote separate css/js blocks alongside partial html, weave them in
    let html = htmlBlock.code.trim();
    const cssBlock = codeBlocks.find((b) => b.lang === 'css');
    const jsBlock = codeBlocks.find((b) => b.lang === 'js' || b.lang === 'javascript');
    if (!/<html[\s>]/i.test(html)) {
      html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<style>body{margin:0;background:#0b1120;color:#e2e8f0;font-family:system-ui,sans-serif;}${cssBlock ? '\n' + cssBlock.code : ''}</style>
</head>
<body>
${html}
${jsBlock ? `<script>\n${jsBlock.code}\n</script>` : ''}
</body>
</html>`;
    }
    return { kind: 'html', code: html, closed: htmlBlock.closed };
  }

  // 2. SVG block
  const svgBlock = [...codeBlocks]
    .reverse()
    .find((b) => b.lang === 'svg' || b.lang === 'xml' || /<svg[\s>]/i.test(b.code));
  if (svgBlock && /<svg[\s>]/i.test(svgBlock.code)) {
    const svg = svgBlock.code.trim();
    const wrapped = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<style>
  html,body{margin:0;width:100%;height:100%;background:#090d14;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;}
  svg{max-width:100%;max-height:100%;height:auto;border-radius:12px;}
</style>
</head>
<body>${svg}</body>
</html>`;
    return { kind: 'svg', code: wrapped, raw: svg, closed: svgBlock.closed };
  }

  // 3. Raw inline <!DOCTYPE html> outside fences
  const rawHtmlMatch = text.match(/(<!DOCTYPE html[\s\S]*<\/html>)/i);
  if (rawHtmlMatch) {
    return { kind: 'html', code: rawHtmlMatch[1], closed: true };
  }

  return null;
}

// Inject console & runtime error capture bridge into preview HTML
function buildInstrumentedSrcDoc(html, previewId) {
  const bridge = `<script>
(function(){
  const pid = ${JSON.stringify(previewId)};
  function send(level, args) {
    try {
      const msg = Array.from(args).map(a => {
        if (a instanceof Error) return a.stack || a.message;
        if (typeof a === 'object') { try { return JSON.stringify(a); } catch { return String(a); } }
        return String(a);
      }).join(' ');
      window.parent.postMessage({ type: 'strata-preview-console', previewId: pid, level, message: msg, ts: Date.now() }, '*');
    } catch {}
  }
  ['log','warn','error','info'].forEach(fn => {
    const orig = console[fn];
    console[fn] = function(){ send(fn, arguments); return orig && orig.apply(console, arguments); };
  });
  window.addEventListener('error', function(e){
    send('error', [e.message + (e.lineno ? ' (line ' + e.lineno + ')' : '')]);
  });
  window.addEventListener('unhandledrejection', function(e){
    send('error', ['Unhandled Promise Rejection: ' + (e.reason && e.reason.message ? e.reason.message : String(e.reason))]);
  });
})();
</script>`;
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head[^>]*>/i, (m) => m + '\n' + bridge);
  }
  return bridge + '\n' + html;
}

function createEmptySession(idx = 1) {
  return {
    id: uid(),
    title: `Chat ${idx}`,
    systemPrompt:
      'You are an expert software engineer and UI builder. When asked to build a web app, UI, or visualization, output a complete, self-contained single-file ```html``` code block with modern styling and clean interactivity.',
    messages: [],
    streaming: false,
    abortCtrl: null,
  };
}

export function ChatPlayground({ router, config, workers, onToast }) {
  const [sessions, setSessions] = useState(() => [createEmptySession(1)]);
  const [activeSessionId, setActiveSessionId] = useState(() => null);
  const [input, setInput] = useState('');
  const [attachments, setAttachments] = useState([]); // { id, name, dataUrl }
  const [temperature, setTemperature] = useState(0.7);
  const [maxTokens, setMaxTokens] = useState(4096);
  const [selectedModel, setSelectedModel] = useState('auto');
  const [showSettings, setShowSettings] = useState(false);
  const [expandedThink, setExpandedThink] = useState({});
  const [copiedKey, setCopiedKey] = useState('');

  // Built-in browser / artifact preview state
  const [showPreview, setShowPreview] = useState(true);
  const [autoPreview, setAutoPreview] = useState(true);
  const [previewMode, setPreviewMode] = useState('artifact'); // artifact | url
  const [previewTab, setPreviewTab] = useState('render'); // render | source | console
  const [viewport, setViewport] = useState('desktop'); // desktop | tablet | mobile
  const [artifact, setArtifact] = useState(null); // { id, kind, code, title }
  const [urlInput, setUrlInput] = useState('http://127.0.0.1:8080/health');
  const [activeUrl, setActiveUrl] = useState('');
  const [reloadNonce, setReloadNonce] = useState(0);
  const [consoleLogs, setConsoleLogs] = useState([]);

  const chatEndRef = useRef(null);
  const fileInputRef = useRef(null);
  const sessionCounter = useRef(1);

  const currentSession = useMemo(() => {
    return sessions.find((s) => s.id === activeSessionId) || sessions[0];
  }, [sessions, activeSessionId]);

  useEffect(() => {
    if (!activeSessionId && sessions[0]) {
      setActiveSessionId(sessions[0].id);
    }
  }, [activeSessionId, sessions]);

  // Listen for console / runtime errors from preview iframe
  useEffect(() => {
    const onMsg = (ev) => {
      if (!ev.data || ev.data.type !== 'strata-preview-console') return;
      setConsoleLogs((prev) => [
        ...prev.slice(-80),
        { level: ev.data.level, message: ev.data.message, ts: ev.data.ts },
      ]);
    };
    window.addEventListener('message', onMsg);
    return () => window.removeEventListener('message', onMsg);
  }, []);

  useEffect(() => {
    if (chatEndRef.current) {
      chatEndRef.current.scrollIntoView({ behavior: 'smooth' });
    }
  }, [currentSession?.messages?.length, currentSession?.streaming]);

  const updateSession = (sid, updater) => {
    setSessions((prev) => prev.map((s) => (s.id === sid ? updater(s) : s)));
  };

  const handleNewSession = () => {
    sessionCounter.current += 1;
    const next = createEmptySession(sessionCounter.current);
    setSessions((prev) => [...prev, next]);
    setActiveSessionId(next.id);
  };

  const handleCloseSession = (sid, e) => {
    e.stopPropagation();
    const target = sessions.find((s) => s.id === sid);
    if (target?.abortCtrl) target.abortCtrl.abort();
    setSessions((prev) => {
      const rest = prev.filter((s) => s.id !== sid);
      if (rest.length === 0) {
        sessionCounter.current += 1;
        const fresh = createEmptySession(sessionCounter.current);
        setActiveSessionId(fresh.id);
        return [fresh];
      }
      if (sid === currentSession?.id) {
        setActiveSessionId(rest[rest.length - 1].id);
      }
      return rest;
    });
  };

  const copyCode = async (text, key) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      if (onToast) onToast('Copied to clipboard');
      setTimeout(() => setCopiedKey((cur) => (cur === key ? '' : cur)), 1400);
    } catch {}
  };

  const openArtifactInBrowser = (code, kind = 'html', title = 'Generated Preview') => {
    const nextArt = { id: uid(), kind, code, title };
    setArtifact(nextArt);
    setConsoleLogs([]);
    setPreviewMode('artifact');
    setPreviewTab('render');
    setShowPreview(true);
    setReloadNonce((n) => n + 1);
  };

  const handleFiles = (files) => {
    Array.from(files || []).forEach((file) => {
      if (!file.type.startsWith('image/')) return;
      const reader = new FileReader();
      reader.onload = () => {
        setAttachments((prev) => [
          ...prev,
          { id: uid(), name: file.name, dataUrl: String(reader.result) },
        ]);
      };
      reader.readAsDataURL(file);
    });
  };

  const handlePaste = (e) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const imgs = [];
    for (const item of items) {
      if (item.type.startsWith('image/')) {
        const f = item.getAsFile();
        if (f) imgs.push(f);
      }
    }
    if (imgs.length > 0) handleFiles(imgs);
  };

  const handleStop = () => {
    if (currentSession?.abortCtrl) {
      currentSession.abortCtrl.abort();
    }
  };

  const handleSend = async (overrideText = null) => {
    const text = (overrideText !== null ? overrideText : input).trim();
    if (!text && attachments.length === 0) return;
    if (!currentSession || currentSession.streaming) return;

    if (router.readyCount === 0) {
      if (onToast) onToast('Start the Strata Engine first (0 GPUs online)');
      return;
    }

    const sid = currentSession.id;
    const attached = overrideText !== null ? [] : [...attachments];
    if (overrideText === null) {
      setInput('');
      setAttachments([]);
    }

    const userMsg = {
      id: uid(),
      role: 'user',
      content: text,
      images: attached,
      ts: Date.now(),
    };
    const assistantMsgId = uid();
    const assistantMsg = {
      id: assistantMsgId,
      role: 'assistant',
      content: '',
      reasoning: '',
      streaming: true,
      ts: Date.now(),
      meta: null,
    };

    const nextTitle =
      currentSession.messages.length === 0 && text
        ? text.slice(0, 26) + (text.length > 26 ? '…' : '')
        : currentSession.title;

    const historyForApi = [];
    if (currentSession.systemPrompt?.trim()) {
      historyForApi.push({ role: 'system', content: currentSession.systemPrompt.trim() });
    }
    for (const m of [...currentSession.messages, userMsg]) {
      if (m.role === 'user' && m.images && m.images.length > 0) {
        const parts = [];
        if (m.content) parts.push({ type: 'text', text: m.content });
        for (const img of m.images) {
          parts.push({ type: 'image_url', image_url: { url: img.dataUrl } });
        }
        historyForApi.push({ role: 'user', content: parts });
      } else {
        historyForApi.push({ role: m.role, content: m.content });
      }
    }

    const abortCtrl = new AbortController();
    updateSession(sid, (s) => ({
      ...s,
      title: nextTitle,
      streaming: true,
      abortCtrl,
      messages: [...s.messages, userMsg, assistantMsg],
    }));

    const t0 = Date.now();
    let firstTokenAt = null;
    let contentAcc = '';
    let reasoningAcc = '';
    let meta = {
      worker: null,
      route: null,
      queueMs: 0,
      ttftMs: null,
      decodeTps: null,
      prefillTps: null,
      promptTokens: 0,
      cachedTokens: 0,
      completionTokens: 0,
      durationMs: 0,
    };

    try {
      const res = await fetch(`${router.endpoint}/v1/chat/completions`, {
        method: 'POST',
        signal: abortCtrl.signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.apiKey}`,
          'x-session-id': `playground-${sid}`,
        },
        body: JSON.stringify({
          model: selectedModel === 'auto' ? config.modelId : selectedModel,
          messages: historyForApi,
          temperature: Number(temperature),
          max_tokens: Number(maxTokens),
          stream: true,
          stream_options: { include_usage: true },
        }),
      });

      meta.worker = res.headers.get('x-strata-worker');
      meta.route = res.headers.get('x-strata-route');
      meta.queueMs = Number(res.headers.get('x-strata-queue-ms') || 0);

      if (!res.ok) {
        const errText = await res.text();
        throw new Error(`HTTP ${res.status}: ${errText.slice(0, 220)}`);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      let chunkCount = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() || '';

        let dirty = false;
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          try {
            const obj = JSON.parse(payload);
            const delta = obj.choices?.[0]?.delta;
            if (delta) {
              if (delta.reasoning_content || delta.reasoning) {
                if (!firstTokenAt) {
                  firstTokenAt = Date.now();
                  meta.ttftMs = firstTokenAt - t0;
                }
                reasoningAcc += delta.reasoning_content || delta.reasoning;
                chunkCount += 1;
                dirty = true;
              }
              if (delta.content) {
                if (!firstTokenAt) {
                  firstTokenAt = Date.now();
                  meta.ttftMs = firstTokenAt - t0;
                }
                contentAcc += delta.content;
                chunkCount += 1;
                dirty = true;
              }
            }
            if (obj.usage) {
              meta.promptTokens = obj.usage.prompt_tokens || meta.promptTokens;
              meta.completionTokens = obj.usage.completion_tokens || meta.completionTokens;
              meta.cachedTokens =
                obj.usage.prompt_tokens_details?.cached_tokens || meta.cachedTokens;
            }
            if (obj.timings) {
              if (obj.timings.predicted_per_second > 0) {
                meta.decodeTps = Number(obj.timings.predicted_per_second.toFixed(1));
              }
              if (obj.timings.prompt_per_second > 0) {
                meta.prefillTps = Math.round(obj.timings.prompt_per_second);
              }
              if (obj.timings.cache_n > meta.cachedTokens) {
                meta.cachedTokens = obj.timings.cache_n;
              }
            }
          } catch {}
        }

        if (dirty) {
          const elapsedDecode = firstTokenAt ? Date.now() - firstTokenAt : 0;
          const liveTps =
            meta.decodeTps ||
            (elapsedDecode > 100 ? Number(((chunkCount / elapsedDecode) * 1000).toFixed(1)) : null);
          const snapMeta = { ...meta, decodeTps: liveTps, durationMs: Date.now() - t0 };
          updateSession(sid, (s) => ({
            ...s,
            messages: s.messages.map((m) =>
              m.id === assistantMsgId
                ? { ...m, content: contentAcc, reasoning: reasoningAcc, meta: snapMeta }
                : m
            ),
          }));
        }
      }

      meta.durationMs = Date.now() - t0;
      if (!meta.decodeTps && firstTokenAt && meta.completionTokens > 0) {
        const dMs = Date.now() - firstTokenAt;
        if (dMs > 30) meta.decodeTps = Number(((meta.completionTokens / dMs) * 1000).toFixed(1));
      }

      updateSession(sid, (s) => ({
        ...s,
        streaming: false,
        abortCtrl: null,
        messages: s.messages.map((m) =>
          m.id === assistantMsgId
            ? { ...m, content: contentAcc, reasoning: reasoningAcc, streaming: false, meta }
            : m
        ),
      }));

      // Auto-preview generated HTML/SVG in the built-in browser!
      if (autoPreview) {
        const extracted = extractArtifactFromText(contentAcc);
        if (extracted) {
          openArtifactInBrowser(extracted.code, extracted.kind, nextTitle);
        }
      }
    } catch (err) {
      const aborted = err.name === 'AbortError';
      meta.durationMs = Date.now() - t0;
      updateSession(sid, (s) => ({
        ...s,
        streaming: false,
        abortCtrl: null,
        messages: s.messages.map((m) =>
          m.id === assistantMsgId
            ? {
                ...m,
                content: contentAcc || (aborted ? '[Generation stopped]' : `Error: ${err.message}`),
                reasoning: reasoningAcc,
                streaming: false,
                error: !aborted ? err.message : null,
                meta,
              }
            : m
        ),
      }));
    }
  };

  const handleDownloadArtifact = () => {
    if (!artifact?.code) return;
    const blob = new Blob([artifact.code], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `strata-artifact-${Date.now()}.html`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleFixConsoleError = () => {
    const errors = consoleLogs.filter((l) => l.level === 'error').map((l) => l.message);
    if (errors.length === 0) return;
    handleSend(
      `The previewed app threw these runtime console error(s):\n\`\`\`\n${errors.slice(0, 6).join('\n')}\n\`\`\`\nPlease fix the bug and output the updated complete \`\`\`html\`\`\` file.`
    );
  };

  const errorCount = consoleLogs.filter((l) => l.level === 'error').length;
  const iframeSrcDoc = useMemo(() => {
    if (!artifact?.code) return '';
    return buildInstrumentedSrcDoc(artifact.code, artifact.id);
  }, [artifact]);

  const viewportWidth =
    viewport === 'mobile' ? '390px' : viewport === 'tablet' ? '768px' : '100%';

  return (
    <div className="playground-shell">
      {/* Left Pane: Agentic Chat Harness */}
      <div className="playground-chat card" style={{ padding: 0, overflow: 'hidden' }}>
        {/* Chat Sessions Tab Bar */}
        <div className="chat-header">
          <div className="chat-sessions">
            {sessions.map((s) => (
              <div
                key={s.id}
                className={`session-tab ${s.id === currentSession?.id ? 'active' : ''}`}
                onClick={() => setActiveSessionId(s.id)}
              >
                <span className={`dot ${s.streaming ? 'dot-pulse' : ''}`} style={{
                  width: 6,
                  height: 6,
                  background: s.streaming ? 'var(--cyan)' : s.id === currentSession?.id ? 'var(--emerald)' : 'var(--dim)',
                }} />
                <span className="session-tab-title">{s.title}</span>
                {sessions.length > 1 && (
                  <button
                    className="session-close"
                    onClick={(e) => handleCloseSession(s.id, e)}
                    title="Close chat tab"
                  >
                    <X size={11} />
                  </button>
                )}
              </div>
            ))}
            <button className="btn btn-sm btn-icon" onClick={handleNewSession} title="New parallel chat session">
              <Plus size={13} />
            </button>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <select
              className="select mono"
              style={{ padding: '4px 8px', fontSize: 11.5 }}
              value={selectedModel}
              onChange={(e) => setSelectedModel(e.target.value)}
              title="Target specific model or let Smart Router auto-select"
            >
              <option value="auto">Auto (Smart Route)</option>
              {Array.from(
                new Map(
                  (workers || [])
                    .filter((w) => w.enabled)
                    .map((w) => [w.strataModelName || w.modelKind, w.modelLabel || w.modelKind])
                ).entries()
              ).map(([id, label]) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </select>
            <button
              className={`btn btn-sm ${showSettings ? 'btn-primary' : ''}`}
              onClick={() => setShowSettings((v) => !v)}
              title="Prompt & sampling settings"
            >
              <SlidersHorizontal size={12} />
            </button>
            <button
              className="btn btn-sm btn-icon"
              onClick={() =>
                updateSession(currentSession.id, (s) => ({
                  ...s,
                  messages: [],
                  title: 'New Chat',
                }))
              }
              disabled={currentSession?.streaming}
              title="Clear chat messages"
            >
              <Trash2 size={12} />
            </button>
            <button
              className="btn btn-sm"
              onClick={() => setShowPreview((v) => !v)}
              title={showPreview ? 'Hide built-in browser' : 'Show built-in browser'}
            >
              {showPreview ? <PanelRightClose size={13} /> : <PanelRightOpen size={13} />}
              Browser
            </button>
          </div>
        </div>

        {/* Collapsible Sampling & System Prompt Bar */}
        {showSettings && currentSession && (
          <div className="chat-settings-bar">
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 110px 120px auto', gap: 8, alignItems: 'end' }}>
              <div className="field">
                <label>System Prompt</label>
                <input
                  className="input"
                  value={currentSession.systemPrompt}
                  onChange={(e) =>
                    updateSession(currentSession.id, (s) => ({ ...s, systemPrompt: e.target.value }))
                  }
                />
              </div>
              <div className="field">
                <label>Temperature</label>
                <input
                  className="input mono"
                  type="number"
                  step="0.1"
                  min="0"
                  max="1.5"
                  value={temperature}
                  onChange={(e) => setTemperature(Number(e.target.value))}
                />
              </div>
              <div className="field">
                <label>Max Tokens</label>
                <select
                  className="select mono"
                  value={maxTokens}
                  onChange={(e) => setMaxTokens(Number(e.target.value))}
                >
                  <option value={1024}>1,024</option>
                  <option value={2048}>2,048</option>
                  <option value={4096}>4,096</option>
                  <option value={8192}>8,192</option>
                  <option value={16384}>16,384</option>
                  <option value={32768}>32,768</option>
                </select>
              </div>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, paddingBottom: 8, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={autoPreview}
                  onChange={(e) => setAutoPreview(e.target.checked)}
                />
                Auto-Preview
              </label>
            </div>
          </div>
        )}

        {/* Messages Feed */}
        <div
          className="chat-messages"
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            handleFiles(e.dataTransfer.files);
          }}
        >
          {currentSession?.messages.length === 0 ? (
            <div className="chat-empty">
              <div className="chat-empty-icon">
                <Sparkles size={24} color="#38bdf8" />
              </div>
              <h2 style={{ margin: '10px 0 4px', fontSize: 16 }}>Strata Dual-GPU Playground</h2>
              <p style={{ color: 'var(--muted)', margin: '0 0 18px', maxWidth: 440, lineHeight: 1.5 }}>
                Test prompts, vision screenshots, and interactive HTML/SVG apps directly through your Smart Router. Open multiple chat tabs to stress both GPUs in parallel.
              </p>
              <div className="starter-grid">
                {STARTER_PROMPTS.map((sp) => (
                  <button
                    key={sp.label}
                    className="starter-card"
                    onClick={() => handleSend(sp.prompt)}
                  >
                    <div style={{ fontWeight: 600, marginBottom: 4, color: 'var(--text)' }}>{sp.label}</div>
                    <div style={{ fontSize: 11.5, color: 'var(--muted)', lineHeight: 1.4 }}>
                      {sp.prompt.slice(0, 88)}…
                    </div>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            currentSession.messages.map((m) => {
              const segs = m.role === 'assistant' ? parseSegments(m.content) : [];
              const thinkOpen = Boolean(expandedThink[m.id]);
              return (
                <div key={m.id} className={`chat-msg ${m.role}`}>
                  <div className="chat-avatar">
                    {m.role === 'user' ? <User size={14} /> : <Bot size={14} />}
                  </div>
                  <div className="chat-bubble">
                    {/* Attached images */}
                    {m.images && m.images.length > 0 && (
                      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
                        {m.images.map((img) => (
                          <img
                            key={img.id}
                            src={img.dataUrl}
                            alt={img.name}
                            style={{ maxHeight: 140, borderRadius: 8, border: '1px solid var(--border-strong)' }}
                          />
                        ))}
                      </div>
                    )}

                    {/* Collapsible Thinking / Reasoning block */}
                    {m.reasoning && (
                      <div className="think-box">
                        <button
                          className="think-toggle"
                          onClick={() =>
                            setExpandedThink((prev) => ({ ...prev, [m.id]: !prev[m.id] }))
                          }
                        >
                          {thinkOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                          <span>
                            {m.streaming && !m.content ? 'Thinking…' : 'Thought process'} ({m.reasoning.length} chars)
                          </span>
                        </button>
                        {thinkOpen && <div className="think-content mono">{m.reasoning}</div>}
                      </div>
                    )}

                    {/* Message Body */}
                    {m.role === 'user' ? (
                      <div style={{ whiteSpace: 'pre-wrap', lineHeight: 1.55 }}>{m.content}</div>
                    ) : (
                      <div>
                        {segs.length === 0 && m.streaming && !m.reasoning && (
                          <span style={{ color: 'var(--muted)' }}>Generating…</span>
                        )}
                        {segs.map((seg, idx) => {
                          if (seg.type === 'text') {
                            return (
                              <div key={idx} style={{ whiteSpace: 'pre-wrap', lineHeight: 1.6, margin: '4px 0' }}>
                                {seg.content}
                              </div>
                            );
                          }
                          const canPreview =
                            seg.lang === 'html' ||
                            seg.lang === 'htm' ||
                            seg.lang === 'svg' ||
                            /<!doctype html|<html[\s>]|<svg[\s>]/i.test(seg.code);
                          const cKey = `${m.id}-${idx}`;
                          return (
                            <div key={idx} className="chat-code-card">
                              <div className="chat-code-head">
                                <span className="mono" style={{ fontSize: 11, color: 'var(--muted)' }}>
                                  {seg.lang}
                                </span>
                                <div style={{ display: 'flex', gap: 6 }}>
                                  {canPreview && (
                                    <button
                                      className="btn btn-sm btn-primary"
                                      style={{ padding: '2px 8px', fontSize: 11 }}
                                      onClick={() => {
                                        const art = extractArtifactFromText('```' + seg.lang + '\n' + seg.code + '\n```');
                                        if (art) openArtifactInBrowser(art.code, art.kind, currentSession.title);
                                      }}
                                    >
                                      <Play size={11} /> Preview
                                    </button>
                                  )}
                                  <button
                                    className="btn btn-sm"
                                    style={{ padding: '2px 8px', fontSize: 11 }}
                                    onClick={() => copyCode(seg.code, cKey)}
                                  >
                                    {copiedKey === cKey ? <Check size={11} color="#34d399" /> : <Copy size={11} />}
                                    Copy
                                  </button>
                                </div>
                              </div>
                              <pre className="chat-code-pre mono">{seg.code}</pre>
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {/* Per-Reply Router Telemetry Strip */}
                    {m.role === 'assistant' && m.meta && (
                      <div className="msg-meta mono">
                        {m.meta.worker && (
                          <span
                            style={{
                              color: m.meta.worker === 'gpu1' ? 'var(--emerald)' : 'var(--cyan)',
                              fontWeight: 700,
                            }}
                          >
                            {m.meta.worker.toUpperCase()}
                          </span>
                        )}
                        {m.meta.route && <span>· {m.meta.route}</span>}
                        {m.meta.ttftMs != null && <span>· TTFT {m.meta.ttftMs}ms</span>}
                        {m.meta.prefillTps != null && (
                          <span style={{ color: 'var(--indigo)' }}>
                            · Prefill {m.meta.prefillTps >= 1000 ? `${(m.meta.prefillTps / 1000).toFixed(1)}K` : m.meta.prefillTps} t/s
                          </span>
                        )}
                        {m.meta.decodeTps != null && (
                          <span style={{ color: 'var(--emerald)' }}>· Decode {m.meta.decodeTps} t/s</span>
                        )}
                        {m.meta.cachedTokens > 0 && (
                          <span style={{ color: 'var(--indigo)' }}>· {m.meta.cachedTokens} KV cached</span>
                        )}
                        {m.meta.completionTokens > 0 && <span>· {m.meta.completionTokens} tok</span>}
                        {m.meta.queueMs > 25 && (
                          <span style={{ color: 'var(--amber)' }}>· +{(m.meta.queueMs / 1000).toFixed(1)}s queue</span>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              );
            })
          )}
          <div ref={chatEndRef} />
        </div>

        {/* Composer */}
        <div className="chat-composer">
          {attachments.length > 0 && (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
              {attachments.map((img) => (
                <div key={img.id} className="attach-thumb">
                  <img src={img.dataUrl} alt={img.name} />
                  <button
                    className="attach-remove"
                    onClick={() => setAttachments((p) => p.filter((x) => x.id !== img.id))}
                  >
                    <X size={10} />
                  </button>
                </div>
              ))}
            </div>
          )}

          <div className="composer-row">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              multiple
              style={{ display: 'none' }}
              onChange={(e) => {
                handleFiles(e.target.files);
                e.target.value = '';
              }}
            />
            <button
              className="btn btn-icon"
              onClick={() => fileInputRef.current?.click()}
              title="Attach image for Vision (or paste / drag-drop)"
              disabled={currentSession?.streaming}
            >
              <ImageIcon size={15} />
            </button>
            <textarea
              className="composer-input"
              rows={2}
              placeholder={
                router.readyCount > 0
                  ? 'Ask Mistral 5 Nano… (Paste images for Vision, or ask for an HTML/SVG app to preview live!)'
                  : 'Start the Strata Engine first to chat…'
              }
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onPaste={handlePaste}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  handleSend();
                }
              }}
            />
            {currentSession?.streaming ? (
              <button className="btn btn-danger" onClick={handleStop} title="Stop generation">
                <Square size={14} /> Stop
              </button>
            ) : (
              <button
                className="btn btn-primary"
                onClick={() => handleSend()}
                disabled={router.readyCount === 0 || (!input.trim() && attachments.length === 0)}
              >
                <Send size={14} /> Send
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Right Pane: Built-In Live Browser & Artifact Preview */}
      {showPreview && (
        <div className="playground-browser card" style={{ padding: 0, overflow: 'hidden' }}>
          {/* Browser Toolbar */}
          <div className="browser-toolbar">
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <button
                className={`btn btn-sm ${previewMode === 'artifact' ? 'btn-primary' : ''}`}
                onClick={() => setPreviewMode('artifact')}
              >
                <Layers size={12} /> Artifact
              </button>
              <button
                className={`btn btn-sm ${previewMode === 'url' ? 'btn-primary' : ''}`}
                onClick={() => setPreviewMode('url')}
              >
                <Globe size={12} /> URL
              </button>
            </div>

            {previewMode === 'url' ? (
              <form
                style={{ flex: 1, display: 'flex', gap: 5 }}
                onSubmit={(e) => {
                  e.preventDefault();
                  const u = urlInput.trim();
                  if (!u) return;
                  setActiveUrl(/^https?:\/\//i.test(u) ? u : `http://${u}`);
                  setReloadNonce((n) => n + 1);
                }}
              >
                <input
                  className="input mono"
                  style={{ flex: 1, padding: '4px 9px', fontSize: 11.5 }}
                  value={urlInput}
                  onChange={(e) => setUrlInput(e.target.value)}
                  placeholder="http://localhost:3000"
                />
                <button className="btn btn-sm" type="submit">Go</button>
              </form>
            ) : (
              <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                <button
                  className={`btn btn-sm ${previewTab === 'render' ? 'btn-primary' : ''}`}
                  onClick={() => setPreviewTab('render')}
                >
                  Preview
                </button>
                <button
                  className={`btn btn-sm ${previewTab === 'source' ? 'btn-primary' : ''}`}
                  onClick={() => setPreviewTab('source')}
                >
                  <Code2 size={12} /> Code
                </button>
                <button
                  className={`btn btn-sm ${previewTab === 'console' ? 'btn-primary' : ''}`}
                  onClick={() => setPreviewTab('console')}
                  style={errorCount > 0 ? { borderColor: 'rgba(251,113,133,0.55)', color: '#fda4af' } : undefined}
                >
                  <Terminal size={12} />
                  {errorCount > 0 ? `${errorCount} Err` : `Console (${consoleLogs.length})`}
                </button>
              </div>
            )}

            <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
              <button
                className={`btn btn-sm btn-icon ${viewport === 'desktop' ? 'btn-primary' : ''}`}
                onClick={() => setViewport('desktop')}
                title="Desktop viewport (100%)"
              >
                <Monitor size={12} />
              </button>
              <button
                className={`btn btn-sm btn-icon ${viewport === 'tablet' ? 'btn-primary' : ''}`}
                onClick={() => setViewport('tablet')}
                title="Tablet viewport (768px)"
              >
                <Tablet size={12} />
              </button>
              <button
                className={`btn btn-sm btn-icon ${viewport === 'mobile' ? 'btn-primary' : ''}`}
                onClick={() => setViewport('mobile')}
                title="Mobile viewport (390px)"
              >
                <Smartphone size={12} />
              </button>
              <button
                className="btn btn-sm btn-icon"
                onClick={() => {
                  setConsoleLogs([]);
                  setReloadNonce((n) => n + 1);
                }}
                title="Reload preview"
              >
                <RefreshCw size={12} />
              </button>
              {previewMode === 'artifact' && artifact && (
                <button
                  className="btn btn-sm btn-icon"
                  onClick={handleDownloadArtifact}
                  title="Download HTML file"
                >
                  <Download size={12} />
                </button>
              )}
              {previewMode === 'url' && activeUrl && (
                <a
                  className="btn btn-sm btn-icon"
                  href={activeUrl}
                  target="_blank"
                  rel="noreferrer"
                  title="Open externally"
                >
                  <ExternalLink size={12} />
                </a>
              )}
            </div>
          </div>

          {/* Runtime Error Banner */}
          {previewMode === 'artifact' && errorCount > 0 && previewTab === 'render' && (
            <div className="preview-error-banner">
              <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <AlertTriangle size={13} />
                {errorCount} runtime console error{errorCount > 1 ? 's' : ''} detected in preview
              </span>
              <div style={{ display: 'flex', gap: 6 }}>
                <button className="btn btn-sm" onClick={() => setPreviewTab('console')}>
                  Inspect
                </button>
                <button
                  className="btn btn-sm btn-primary"
                  onClick={handleFixConsoleError}
                  disabled={currentSession?.streaming}
                >
                  Ask Model to Fix
                </button>
              </div>
            </div>
          )}

          {/* Browser Viewport Stage */}
          <div className="browser-stage">
            {previewMode === 'url' ? (
              activeUrl ? (
                <iframe
                  key={`url-${reloadNonce}-${activeUrl}`}
                  title="Live URL Preview"
                  src={activeUrl}
                  className="preview-iframe"
                  style={{ width: viewportWidth }}
                />
              ) : (
                <div className="browser-empty">
                  <Globe size={28} color="#64748b" />
                  <div style={{ fontWeight: 600, marginTop: 10 }}>Built-In Live Browser</div>
                  <div style={{ color: 'var(--muted)', fontSize: 12, marginTop: 4 }}>
                    Enter any local dev server URL above (e.g. <code>http://localhost:3000</code>) and click Go.
                  </div>
                </div>
              )
            ) : !artifact ? (
              <div className="browser-empty">
                <Monitor size={28} color="#38bdf8" />
                <div style={{ fontWeight: 600, marginTop: 10 }}>Live Artifact Browser Ready</div>
                <div style={{ color: 'var(--muted)', fontSize: 12, marginTop: 4, maxWidth: 320, lineHeight: 1.5 }}>
                  Ask Mistral 5 Nano to build an HTML page, dashboard, Canvas toy, or SVG diagram — it will render interactively right here.
                </div>
              </div>
            ) : previewTab === 'source' ? (
              <pre className="source-view mono">{artifact.code}</pre>
            ) : previewTab === 'console' ? (
              <div className="console-view mono">
                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 8 }}>
                  <span style={{ color: 'var(--muted)' }}>Captured Preview Console</span>
                  {errorCount > 0 && (
                    <button
                      className="btn btn-sm btn-primary"
                      onClick={handleFixConsoleError}
                      disabled={currentSession?.streaming}
                    >
                      Send Error to Chat to Fix
                    </button>
                  )}
                </div>
                {consoleLogs.length === 0 ? (
                  <div style={{ color: 'var(--dim)' }}>No console output or runtime errors.</div>
                ) : (
                  consoleLogs.map((l, i) => (
                    <div
                      key={i}
                      style={{
                        padding: '4px 6px',
                        borderBottom: '1px solid rgba(148,163,184,0.08)',
                        color:
                          l.level === 'error'
                            ? '#fda4af'
                            : l.level === 'warn'
                            ? '#fcd34d'
                            : '#cbd5e1',
                      }}
                    >
                      [{l.level.toUpperCase()}] {l.message}
                    </div>
                  ))
                )}
              </div>
            ) : (
              <iframe
                key={`art-${artifact.id}-${reloadNonce}`}
                title="Live Artifact Preview"
                sandbox="allow-scripts allow-forms allow-modals allow-popups allow-downloads"
                srcDoc={iframeSrcDoc}
                className="preview-iframe"
                style={{ width: viewportWidth }}
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
}
