const http = require('http');
const crypto = require('crypto');
const { URL } = require('url');
const { PRESETS, MODEL_CATALOG, generateApiKey } = require('./config');

const INFERENCE_PATHS = new Set([
  '/v1/chat/completions',
  '/v1/completions',
  '/v1/responses',
  '/v1/messages',
  '/v1/messages/count_tokens',
  '/completion',
]);

const LIGHTWEIGHT_PATHS = new Set(['/v1/messages/count_tokens']);
const MAX_QUEUE_SIZE = 512;
const STARVATION_WAIT_MS = 15000;
const HOT_KV_PROTECT_TOKENS = 8000;
const HOT_KV_PROTECT_WINDOW_MS = 120000;

function readBody(req, maxBytes = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error('Request payload too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, obj, extraHeaders = {}) {
  const payload = JSON.stringify(obj);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-API-Key, anthropic-version, x-session-id, x-conversation-id',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    ...extraHeaders,
  });
  res.end(payload);
}

function feedContentIntoHash(content, hash) {
  let chars = 0;
  let images = 0;
  if (typeof content === 'string') {
    chars += content.length;
    if (hash) hash.update(content);
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (!part || typeof part !== 'object') continue;
      if (part.type === 'text' && typeof part.text === 'string') {
        chars += part.text.length;
        if (hash) hash.update(part.text);
      } else if (
        part.type === 'image_url' ||
        part.type === 'image' ||
        part.type === 'input_image'
      ) {
        images += 1;
        const urlSample =
          (part.image_url && typeof part.image_url.url === 'string' && part.image_url.url.slice(0, 128)) ||
          (part.source && typeof part.source.data === 'string' && part.source.data.slice(0, 128)) ||
          'img';
        if (hash) hash.update(`[img:${urlSample}]`);
      } else if (typeof part.content === 'string') {
        chars += part.content.length;
        if (hash) hash.update(part.content);
      } else if (part.type === 'tool_result' && part.content) {
        const sub = feedContentIntoHash(part.content, hash);
        chars += sub.chars;
        images += sub.images;
      }
    }
  }
  return { chars, images };
}

function analyzePayload(parsed, headers) {
  let totalChars = 0;
  let imageCount = 0;
  let seeded = false;

  const hash = crypto.createHash('sha256');
  const explicitSession =
    headers['x-session-id'] ||
    headers['x-conversation-id'] ||
    headers['x-strata-session'] ||
    '';

  if (explicitSession) {
    hash.update(`sid:${explicitSession}`);
    seeded = true;
  }

  const useHash = explicitSession ? null : hash;

  if (parsed && typeof parsed === 'object') {
    if (parsed.system) {
      if (useHash) useHash.update('sys:');
      const s = feedContentIntoHash(parsed.system, useHash);
      totalChars += s.chars;
      imageCount += s.images;
      if (useHash) {
        useHash.update('|');
        seeded = true;
      }
    }
    if (typeof parsed.instructions === 'string') {
      totalChars += parsed.instructions.length;
      if (useHash) {
        useHash.update(`inst:${parsed.instructions}|`);
        seeded = true;
      }
    }
    if (Array.isArray(parsed.tools) && parsed.tools.length) {
      const toolsStr = JSON.stringify(parsed.tools);
      totalChars += toolsStr.length;
      if (useHash) {
        useHash.update(`tools:${toolsStr}|`);
        seeded = true;
      }
    }
    if (Array.isArray(parsed.messages)) {
      let firstNonSysCaptured = false;
      for (const m of parsed.messages) {
        if (!m || typeof m !== 'object') continue;
        const isSys = m.role === 'system' || m.role === 'developer';
        if (isSys) {
          if (useHash) useHash.update('sys:');
          const info = feedContentIntoHash(m.content, useHash);
          totalChars += info.chars;
          imageCount += info.images;
          if (useHash) {
            useHash.update('|');
            seeded = true;
          }
        } else if (!firstNonSysCaptured) {
          firstNonSysCaptured = true;
          if (useHash) useHash.update(`u0:${m.role || ''}:`);
          const info = feedContentIntoHash(m.content, useHash);
          totalChars += info.chars;
          imageCount += info.images;
          if (useHash) {
            useHash.update('|');
            seeded = true;
          }
        } else {
          // Count later turns toward context estimate without altering stable session prefixHash
          const info = feedContentIntoHash(m.content, null);
          totalChars += info.chars;
          imageCount += info.images;
        }
      }
    } else if (typeof parsed.prompt === 'string') {
      totalChars += parsed.prompt.length;
      if (useHash) {
        useHash.update(`p:${parsed.prompt}`);
        seeded = true;
      }
    } else if (typeof parsed.input === 'string') {
      totalChars += parsed.input.length;
      if (useHash) {
        useHash.update(`in:${parsed.input}`);
        seeded = true;
      }
    } else if (Array.isArray(parsed.input)) {
      for (let i = 0; i < parsed.input.length; i++) {
        const item = parsed.input[i];
        const h = i < 2 ? useHash : null;
        if (h) h.update(`in${i}:`);
        const info = feedContentIntoHash(item?.content ?? item, h);
        totalChars += info.chars;
        imageCount += info.images;
        if (h) {
          h.update('|');
          seeded = true;
        }
      }
    }
  }

  const estimatedInputTokens = Math.ceil(totalChars / 3.4) + imageCount * 1600;
  const prefixHash = seeded ? hash.digest('hex').slice(0, 16) : null;

  return {
    estimatedInputTokens,
    imageCount,
    hasVision: imageCount > 0,
    prefixHash,
    stream: Boolean(parsed && parsed.stream),
    model: (parsed && parsed.model) || '',
    messageCount: Array.isArray(parsed?.messages) ? parsed.messages.length : 1,
  };
}

class SmartRouter {
  constructor({ getConfig, saveConfig, strataManager, telemetry, getFullState }) {
    this.getConfig = getConfig;
    this.saveConfig = saveConfig;
    this.strataManager = strataManager;
    this.telemetry = telemetry;
    this.getFullState = getFullState;

    this.routerServer = null;
    this.adminServer = null;
    this.actualAdminPort = null;
    this.sseClients = new Set();
    this.affinityMap = new Map(); // prefixHash -> { workerId, lastUsed }
    this.pendingQueue = []; // work-conserving dispatch queue
    this.routerRunning = false;
    this.routerError = null;
  }

  start() {
    return Promise.all([this._startRouterServer(), this._startAdminServer()]);
  }

  async stop() {
    // Drain any queued requests cleanly
    while (this.pendingQueue.length > 0) {
      const item = this.pendingQueue.shift();
      if (item && !item.clientRes.headersSent) {
        sendJson(item.clientRes, 503, {
          error: { message: 'Router shutting down', type: 'service_unavailable' },
        });
      }
      if (item && item.resolve) item.resolve();
    }
    this._publishQueueState();

    for (const res of this.sseClients) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    this.sseClients.clear();

    const closeSrv = (srv) =>
      new Promise((resolve) => {
        if (!srv) return resolve();
        srv.close(() => resolve());
      });

    await Promise.all([closeSrv(this.routerServer), closeSrv(this.adminServer)]);
    this.routerServer = null;
    this.adminServer = null;
    this.routerRunning = false;
  }

  async restartRouterServer() {
    await new Promise((resolve) => {
      if (!this.routerServer) return resolve();
      this.routerServer.close(() => resolve());
    });
    this.routerServer = null;
    this.routerRunning = false;
    return this._startRouterServer();
  }

  broadcastState() {
    if (this.sseClients.size === 0) return;
    const data = `data: ${JSON.stringify(this.getFullState())}\n\n`;
    for (const res of Array.from(this.sseClients)) {
      try {
        res.write(data);
      } catch {
        this.sseClients.delete(res);
      }
    }
  }

  _publishQueueState() {
    this.telemetry.setQueuedRequests(
      this.pendingQueue.map((q) => ({
        id: q.id,
        endpoint: q.pathname,
        enqueuedAt: q.enqueuedAt,
        estimatedInputTokens: q.analysis.estimatedInputTokens,
        prefixHash: q.analysis.prefixHash,
        hasVision: q.analysis.hasVision,
        preferredWorkerId: q.preferredWorkerId || null,
      }))
    );
  }

  _startRouterServer() {
    return new Promise((resolve) => {
      const cfg = this.getConfig();
      const srv = http.createServer((req, res) => {
        this._handleInferenceRequest(req, res).catch((err) => {
          this.strataManager.log('router', `Unhandled router error: ${err.message}`);
          if (!res.headersSent) {
            sendJson(res, 500, { error: { message: err.message, type: 'router_error' } });
          } else {
            res.end();
          }
        });
      });

      srv.keepAliveTimeout = 65000;
      srv.headersTimeout = 66000;
      srv.requestTimeout = 0;

      srv.on('error', (err) => {
        this.routerRunning = false;
        this.routerError = err.message;
        this.strataManager.log('router', `Router listen error on ${cfg.routerHost}:${cfg.routerPort}: ${err.message}`);
        resolve({ ok: false, error: err.message });
      });

      srv.listen(cfg.routerPort, cfg.routerHost, () => {
        this.routerServer = srv;
        this.routerRunning = true;
        this.routerError = null;
        this.strataManager.log('router', `Smart Router listening on http://${cfg.routerHost}:${cfg.routerPort}`);
        resolve({ ok: true });
      });
    });
  }

  _startAdminServer() {
    return new Promise((resolve) => {
      const cfg = this.getConfig();
      const tryListen = (port) => {
        const srv = http.createServer((req, res) => {
          this._handleAdminRequest(req, res).catch((err) => {
            if (!res.headersSent) {
              sendJson(res, 500, { error: err.message });
            }
          });
        });
        srv.on('error', (err) => {
          if (err.code === 'EADDRINUSE' && port !== 0) {
            this.strataManager.log('router', `Admin port ${port} in use; binding automatic free local port...`);
            tryListen(0);
            return;
          }
          this.strataManager.log('router', `Admin API listen error on 127.0.0.1:${port}: ${err.message}`);
          resolve();
        });
        srv.listen(port, '127.0.0.1', () => {
          this.adminServer = srv;
          this.actualAdminPort = srv.address().port;
          this.strataManager.log('router', `Admin Control API listening on http://127.0.0.1:${this.actualAdminPort}`);
          resolve();
        });
      };
      tryListen(cfg.adminPort || 19180);
    });
  }

  _checkApiKey(req) {
    const cfg = this.getConfig();
    if (!cfg.requireApiKey) return true;
    const expected = cfg.apiKey;
    if (!expected) return true;

    const auth = req.headers.authorization || '';
    if (auth.startsWith('Bearer ') && auth.slice(7).trim() === expected) return true;
    const xKey = (req.headers['x-api-key'] || '').trim();
    if (xKey && xKey === expected) return true;
    return false;
  }

  _pruneAffinity() {
    const cfg = this.getConfig();
    const ttlMs = (cfg.stickyTtlMinutes || 30) * 60 * 1000;
    const now = Date.now();
    for (const [k, v] of this.affinityMap.entries()) {
      if (now - v.lastUsed > ttlMs) this.affinityMap.delete(k);
    }
    if (this.affinityMap.size > 500) {
      const oldest = Array.from(this.affinityMap.entries()).sort((a, b) => a[1].lastUsed - b[1].lastUsed);
      for (let i = 0; i < 100; i++) this.affinityMap.delete(oldest[i][0]);
    }
  }

  _resolveModelKind(requestedModel) {
    const raw = String(requestedModel || '').trim().toLowerCase();
    if (!raw || raw === 'auto' || raw === 'strata-router') return null; // any online worker
    for (const [kind, meta] of Object.entries(MODEL_CATALOG)) {
      if (kind === raw || meta.strataModelName.toLowerCase() === raw) return kind;
      if (meta.aliases && meta.aliases.some((a) => a.toLowerCase() === raw)) return kind;
    }
    return null;
  }

  _eligibleWorkersFor(analysis, excludeIds = new Set()) {
    const allOnline = Array.from(this.strataManager.workers.values()).filter(
      (w) =>
        w.loaded &&
        w.status !== 'stopping' &&
        w.status !== 'stopped' &&
        w.status !== 'error' &&
        !excludeIds.has(w.id)
    );
    if (allOnline.length === 0) return { eligible: [], ctxOverflow: false };

    // Model-aware filtering (if caller explicitly asked for a specific model that matches a subset of online GPUs)
    let pool = allOnline;
    const requestedKind = this._resolveModelKind(analysis.model);
    if (requestedKind) {
      const modelMatched = allOnline.filter((w) => (w.cfg.modelKind || 'nemochonk-ultra') === requestedKind);
      if (modelMatched.length > 0) {
        pool = modelMatched;
      }
    }

    const needCtx = Math.max(analysis.estimatedInputTokens + 4096, 16384);
    let eligible = pool.filter((w) => (w.reportedCtx || w.cfg.ctx) >= needCtx);
    let ctxOverflow = false;
    if (eligible.length === 0) {
      eligible = [...pool]
        .sort((a, b) => (b.reportedCtx || b.cfg.ctx) - (a.reportedCtx || a.cfg.ctx))
        .slice(0, 1);
      ctxOverflow = true;
    } else if (eligible.length < pool.length) {
      ctxOverflow = true;
    }

    if (analysis.hasVision) {
      const visionCapable = eligible.filter((w) => w.hasVision);
      if (visionCapable.length > 0) eligible = visionCapable;
    }
    return { eligible, ctxOverflow };
  }

  _pickIdleWorker(analysis, excludeIds = new Set()) {
    const cfg = this.getConfig();
    const { eligible, ctxOverflow } = this._eligibleWorkersFor(analysis, excludeIds);
    if (eligible.length === 0) return { worker: null, reason: 'none-online', anyOnline: false };

    const idle = eligible.filter((w) => w.inFlight === 0);
    if (idle.length === 0) {
      // All eligible workers are currently executing -> caller should queue!
      this._pruneAffinity();
      const aff = analysis.prefixHash ? this.affinityMap.get(analysis.prefixHash) : null;
      return {
        worker: null,
        reason: 'all-busy',
        anyOnline: true,
        preferredWorkerId: aff ? aff.workerId : null,
        ctxOverflow,
      };
    }

    this._pruneAffinity();
    const hash = analysis.prefixHash;

    // 1. Direct HOT KV hit on an idle GPU (this exact prefix is resident in VRAM/RAM KV right now!)
    if (hash) {
      const hotMatch = idle.find((w) => w.hotPrefixHash === hash);
      if (hotMatch) {
        this.affinityMap.set(hash, { workerId: hotMatch.id, lastUsed: Date.now() });
        return { worker: hotMatch, reason: 'prefix-sticky', anyOnline: true };
      }
    }

    // 2. Warm affinity hit on an idle GPU (or spillover if sticky GPU is busy while another is idle)
    if (hash && this.affinityMap.has(hash)) {
      const entry = this.affinityMap.get(hash);
      const stickyIdle = idle.find((w) => w.id === entry.workerId);
      if (stickyIdle) {
        entry.lastUsed = Date.now();
        return { worker: stickyIdle, reason: 'prefix-sticky', anyOnline: true };
      }
      // Sticky worker is busy, another eligible worker is idle
      const stickyOnline = eligible.find((w) => w.id === entry.workerId);
      if (stickyOnline && stickyOnline.inFlight > 0 && idle.length > 0) {
        if (cfg.spilloverWhenBusy) {
          const chosen = this._pickBestBalancedIdle(idle, hash);
          return { worker: chosen, reason: 'busy-spillover', anyOnline: true };
        }
        // User explicitly disabled spillover -> queue for sticky worker
        return {
          worker: null,
          reason: 'sticky-wait',
          anyOnline: true,
          preferredWorkerId: stickyOnline.id,
          ctxOverflow,
        };
      }
    }

    // 3. Only one eligible GPU
    if (eligible.length === 1) {
      const chosen = idle[0];
      if (hash) this.affinityMap.set(hash, { workerId: chosen.id, lastUsed: Date.now() });
      return {
        worker: chosen,
        reason: ctxOverflow ? 'ctx-overflow' : 'single-worker',
        anyOnline: true,
      };
    }

    // 4. Multiple idle eligible GPUs: smart KV-preserving + balanced placement
    const chosen = this._pickBestBalancedIdle(idle, hash);
    if (hash) this.affinityMap.set(hash, { workerId: chosen.id, lastUsed: Date.now() });
    return {
      worker: chosen,
      reason: ctxOverflow ? 'ctx-overflow' : 'least-busy',
      anyOnline: true,
    };
  }

  _pickBestBalancedIdle(idleWorkers, incomingHash) {
    if (idleWorkers.length === 1) return idleWorkers[0];
    const now = Date.now();

    const avgEma =
      idleWorkers.reduce((s, w) => s + (w.emaTps > 0 ? w.emaTps : 0), 0) /
        Math.max(1, idleWorkers.filter((w) => w.emaTps > 0).length) || 0;

    // Score each idle worker: lower score wins
    // - Protect a GPU holding a recent large hot KV session (>8K tok within 120s) from unrelated eviction
    // - Dynamically weight completedRequests by normalized speed when one GPU is faster, staying 50/50 when symmetric
    const scored = idleWorkers.map((w) => {
      const hasProtectedHotKv =
        w.hotPrefixHash &&
        w.hotPrefixHash !== incomingHash &&
        (w.hotPrefixTokens || 0) >= HOT_KV_PROTECT_TOKENS &&
        now - (w.lastFinishedAt || 0) < HOT_KV_PROTECT_WINDOW_MS;

      const relSpeed =
        avgEma > 0 && w.emaTps > 0
          ? Math.max(0.5, Math.min(1.5, w.emaTps / avgEma))
          : 1.0;

      return {
        w,
        protectPenalty: hasProtectedHotKv ? 1 : 0,
        weightedLoad: (w.completedRequests || 0) / relSpeed,
        lastFinished: w.lastFinishedAt || 0,
      };
    });

    scored.sort((a, b) => {
      if (a.protectPenalty !== b.protectPenalty) return a.protectPenalty - b.protectPenalty;
      if (Math.abs(a.weightedLoad - b.weightedLoad) > 0.15) return a.weightedLoad - b.weightedLoad;
      return a.lastFinished - b.lastFinished;
    });

    return scored[0].w;
  }

  _dispatchNextForWorker(worker) {
    if (!worker || !worker.loaded || worker.inFlight > 0 || worker.status === 'stopping') return;
    if (this.pendingQueue.length === 0) return;

    const now = Date.now();
    this._pruneAffinity();

    // Find all queued requests eligible for this specific worker
    const candidates = [];
    for (let i = 0; i < this.pendingQueue.length; i++) {
      const item = this.pendingQueue[i];
      if (item.cancelled || item.clientRes.writableEnded) continue;
      const { eligible, ctxOverflow } = this._eligibleWorkersFor(item.analysis, item.tried);
      if (!eligible.some((e) => e.id === worker.id)) continue;
      candidates.push({ index: i, item, eligibleCount: eligible.length, ctxOverflow });
    }

    if (candidates.length === 0) return;

    // 1. Starvation guard: oldest candidate waiting > STARVATION_WAIT_MS wins immediately
    let picked = candidates.find((c) => now - c.item.enqueuedAt >= STARVATION_WAIT_MS);
    let reason = 'queued-dispatch';

    // 2. Hot KV match for THIS worker (instant cache hit!)
    if (!picked && worker.hotPrefixHash) {
      picked = candidates.find((c) => c.item.analysis.prefixHash === worker.hotPrefixHash);
      if (picked) reason = 'prefix-sticky';
    }

    // 3. Affinity match for THIS worker
    if (!picked) {
      picked = candidates.find((c) => {
        const h = c.item.analysis.prefixHash;
        if (!h) return false;
        const aff = this.affinityMap.get(h);
        return aff && aff.workerId === worker.id;
      });
      if (picked) reason = 'prefix-sticky';
    }

    // 4. Context/vision constrained request that ONLY fits this worker
    if (!picked) {
      picked = candidates.find((c) => c.eligibleCount === 1 && c.ctxOverflow);
      if (picked) reason = 'ctx-overflow';
    }

    // 5. Fair FIFO fallback (oldest eligible queued request)
    if (!picked) {
      picked = candidates[0];
      reason = picked.ctxOverflow ? 'ctx-overflow' : 'queued-dispatch';
    }

    this.pendingQueue.splice(picked.index, 1);
    this._publishQueueState();

    const item = picked.item;
    item.cleanupCancel();
    if (item.analysis.prefixHash) {
      this.affinityMap.set(item.analysis.prefixHash, { workerId: worker.id, lastUsed: Date.now() });
    }

    const queueWaitMs = Date.now() - item.enqueuedAt;
    this._executeOnWorker({
      reqId: item.id,
      clientReq: item.clientReq,
      clientRes: item.clientRes,
      pathWithQuery: item.pathWithQuery,
      forwardBody: item.forwardBody,
      analysis: item.analysis,
      worker,
      routeReason: reason,
      tried: item.tried,
      queueWaitMs,
    }).finally(() => item.resolve());
  }

  async _handleInferenceRequest(req, res) {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-API-Key, anthropic-version, x-session-id, x-conversation-id',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      });
      res.end();
      return;
    }

    const url = new URL(req.url, 'http://127.0.0.1');
    const pathname = url.pathname;
    const cfg = this.getConfig();

    if (req.method === 'GET' && (pathname === '/health' || pathname === '/api/health')) {
      const workers = this.strataManager.getWorkersSnapshot();
      const ready = workers.filter((w) => w.loaded);
      const maxCtx = ready.reduce((m, w) => Math.max(m, w.reportedCtx || w.ctx || 0), 0);
      const hasVision = ready.some((w) => w.hasVision);
      sendJson(res, ready.length > 0 ? 200 : 503, {
        status: ready.length > 0 ? 'ok' : 'starting_or_offline',
        service: 'strata-router',
        model: cfg.modelId,
        workers_online: ready.length,
        workers_total: workers.filter((w) => w.enabled).length,
        queue_depth: this.pendingQueue.length,
        max_context: maxCtx,
        images: hasVision,
        workers: workers.map((w) => ({
          id: w.id,
          gpu: w.gpu,
          status: w.status,
          loaded: w.loaded,
          ctx: w.reportedCtx,
          in_flight: w.inFlight,
          live_tps: w.liveTps,
          hot_prefix: w.hotPrefixHash,
        })),
      });
      return;
    }

    if (!this._checkApiKey(req)) {
      sendJson(res, 401, {
        error: {
          message: 'Invalid or missing API key. Provide Authorization: Bearer <key> or x-api-key: <key>.',
          type: 'authentication_error',
          code: 'invalid_api_key',
        },
      });
      return;
    }

    if (req.method === 'GET' && (pathname === '/v1/models' || pathname === '/models' || pathname.startsWith('/v1/models/'))) {
      const workers = this.strataManager.getWorkersSnapshot();
      const ready = workers.filter((w) => w.loaded);
      const maxCtx =
        ready.reduce((m, w) => Math.max(m, w.reportedCtx || w.ctx || 0), 0) ||
        workers.reduce((m, w) => Math.max(m, w.ctx || 0), 262144);
      const hasVision = ready.length ? ready.some((w) => w.hasVision) : workers.some((w) => w.visionMode !== 'off');
      const created = Math.floor(this.telemetry.stats.startedAt / 1000);
      const makeEntry = (id, ctx, vision, extra = {}) => ({
        id,
        object: 'model',
        created,
        owned_by: 'strata-router',
        status: { value: ready.length > 0 ? 'loaded' : 'offline' },
        max_model_len: ctx,
        context_length: ctx,
        max_context_length: ctx,
        limit: { context: ctx, output: 65536 },
        meta: { n_ctx: ctx, workers_online: ready.length },
        architecture: {
          input_modalities: vision ? ['text', 'image'] : ['text'],
          output_modalities: ['text'],
        },
        ...extra,
      });

      const seen = new Set();
      const data = [];
      const add = (id, ctx, vision, extra = {}) => {
        if (!id || seen.has(id)) return;
        seen.add(id);
        data.push(makeEntry(id, ctx, vision, extra));
      };

      // Unified smart-routed model IDs
      add(cfg.modelId || 'strata-router', maxCtx, hasVision);
      add('auto', maxCtx, hasVision, { alias_of: cfg.modelId || 'strata-router' });

      // Active worker models & their aliases
      const activeList = ready.length ? ready : workers.filter((w) => w.enabled);
      for (const w of activeList) {
        const meta = MODEL_CATALOG[w.modelKind || 'nemochonk-ultra'] || MODEL_CATALOG['nemochonk-ultra'];
        const wCtx = w.reportedCtx || w.ctx || 262144;
        const wVis = w.hasVision || w.visionMode !== 'off';
        add(meta.strataModelName, wCtx, wVis, { worker_model: w.modelKind });
        for (const alias of meta.aliases || []) {
          add(alias, wCtx, wVis, { alias_of: meta.strataModelName });
        }
      }

      if (pathname.startsWith('/v1/models/')) {
        const asked = decodeURIComponent(pathname.slice('/v1/models/'.length));
        const found = data.find((m) => m.id === asked);
        if (!found) {
          sendJson(res, 404, { error: { message: `Model '${asked}' not found`, type: 'invalid_request_error' } });
          return;
        }
        sendJson(res, 200, found);
        return;
      }
      sendJson(res, 200, { object: 'list', data });
      return;
    }

    if (req.method !== 'POST' || !INFERENCE_PATHS.has(pathname)) {
      sendJson(res, 404, {
        error: {
          message: `Unsupported route: ${req.method} ${pathname}`,
          type: 'invalid_request_error',
        },
      });
      return;
    }

    const rawBody = await readBody(req);
    let parsed = null;
    let forwardBody = rawBody;
    try {
      parsed = JSON.parse(rawBody.toString('utf8'));
    } catch {
      parsed = null;
    }

    const analysis = analyzePayload(parsed, req.headers);

    if (parsed && typeof parsed === 'object') {
      if (
        pathname === '/v1/chat/completions' &&
        parsed.stream === true &&
        (!parsed.stream_options || parsed.stream_options.include_usage === undefined)
      ) {
        parsed.stream_options = { ...(parsed.stream_options || {}), include_usage: true };
        forwardBody = Buffer.from(JSON.stringify(parsed), 'utf8');
      }
    }

    // Fast path for lightweight non-GPU tokenizer routes (e.g., /v1/messages/count_tokens)
    if (LIGHTWEIGHT_PATHS.has(pathname)) {
      const { eligible } = this._eligibleWorkersFor(analysis);
      if (eligible.length === 0) {
        sendJson(res, 503, { error: { message: 'No Strata GPU workers are online.', type: 'service_unavailable' } });
        return;
      }
      await this._proxyLightweight(req, res, pathname + url.search, forwardBody, eligible[0]);
      return;
    }

    const reqId = crypto.randomBytes(6).toString('hex');
    const tried = new Set();
    const pick = this._pickIdleWorker(analysis, tried);

    if (!pick.anyOnline) {
      sendJson(res, 503, {
        error: {
          message: 'No Strata GPU workers are online. Start the engine in Strata Router.',
          type: 'service_unavailable',
        },
      });
      return;
    }

    if (pick.worker) {
      await this._executeOnWorker({
        reqId,
        clientReq: req,
        clientRes: res,
        pathWithQuery: pathname + url.search,
        forwardBody,
        analysis,
        worker: pick.worker,
        routeReason: pick.reason,
        tried,
        queueWaitMs: 0,
      });
      return;
    }

    // All eligible GPUs are busy -> enqueue in work-conserving smart dispatch queue!
    if (this.pendingQueue.length >= MAX_QUEUE_SIZE) {
      sendJson(
        res,
        429,
        {
          error: {
            message: `Router queue full (${MAX_QUEUE_SIZE} pending requests). Retry shortly.`,
            type: 'rate_limit_error',
          },
        },
        { 'Retry-After': '2' }
      );
      return;
    }

    await new Promise((resolve) => {
      const item = {
        id: reqId,
        pathname,
        pathWithQuery: pathname + url.search,
        clientReq: req,
        clientRes: res,
        forwardBody,
        analysis,
        tried,
        enqueuedAt: Date.now(),
        preferredWorkerId: pick.preferredWorkerId || null,
        cancelled: false,
        resolve,
        cleanupCancel: () => {},
      };

      const onClose = () => {
        if (item.cancelled || res.writableEnded) return;
        const idx = this.pendingQueue.indexOf(item);
        if (idx !== -1) {
          item.cancelled = true;
          this.pendingQueue.splice(idx, 1);
          this._publishQueueState();
          this.telemetry.recordRequestComplete({
            id: reqId,
            endpoint: pathname,
            model: analysis.model || this.getConfig().modelId,
            workerId: 'queue',
            workerName: 'Router Queue',
            routeReason: 'queued-dispatch',
            estimatedInputTokens: analysis.estimatedInputTokens,
            promptTokens: 0,
            cachedTokens: 0,
            completionTokens: 0,
            ttftMs: null,
            queueWaitMs: Date.now() - item.enqueuedAt,
            decodeTps: null,
            durationMs: Date.now() - item.enqueuedAt,
            statusCode: 499,
            hasVision: analysis.hasVision,
            stream: analysis.stream,
            prefixHash: analysis.prefixHash,
            error: 'Client disconnected while queued',
          });
          resolve();
        }
      };

      res.on('close', onClose);
      item.cleanupCancel = () => res.removeListener('close', onClose);

      this.pendingQueue.push(item);
      this._publishQueueState();
    });
  }

  _proxyLightweight(clientReq, clientRes, pathWithQuery, forwardBody, worker) {
    return new Promise((resolve) => {
      const headers = {
        'content-type': clientReq.headers['content-type'] || 'application/json',
        'content-length': String(forwardBody.length),
      };
      if (clientReq.headers['anthropic-version']) headers['anthropic-version'] = clientReq.headers['anthropic-version'];
      const up = http.request(
        { host: '127.0.0.1', port: worker.cfg.port, method: 'POST', path: pathWithQuery, headers },
        (upRes) => {
          clientRes.writeHead(upRes.statusCode || 200, {
            ...upRes.headers,
            'x-strata-worker': worker.id,
            'access-control-allow-origin': '*',
          });
          upRes.pipe(clientRes);
          upRes.on('end', resolve);
          upRes.on('error', resolve);
        }
      );
      up.on('error', (err) => {
        if (!clientRes.headersSent) sendJson(clientRes, 502, { error: { message: err.message } });
        resolve();
      });
      up.write(forwardBody);
      up.end();
    });
  }

  async _executeOnWorker({
    reqId,
    clientReq,
    clientRes,
    pathWithQuery,
    forwardBody,
    analysis,
    worker,
    routeReason,
    tried,
    queueWaitMs = 0,
  }) {
    const startMs = Date.now();
    const endpoint = pathWithQuery.split('?')[0];

    // Normalize body.model to the exact strataModelName expected by this chosen worker!
    let workerBody = forwardBody;
    try {
      const workerKind = worker.cfg.modelKind || 'nemochonk-ultra';
      const workerMeta = MODEL_CATALOG[workerKind] || MODEL_CATALOG['nemochonk-ultra'];
      const obj = JSON.parse(forwardBody.toString('utf8'));
      if (obj && typeof obj === 'object' && obj.model !== workerMeta.strataModelName) {
        obj.model = workerMeta.strataModelName;
        workerBody = Buffer.from(JSON.stringify(obj), 'utf8');
      }
    } catch {
      // keep raw buffer
    }

    worker.inFlight += 1;
    worker.busy = true;
    worker.status = 'busy';

    this.telemetry.recordRequestStart({
      id: reqId,
      endpoint,
      model: analysis.model || worker.cfg.modelKind || this.getConfig().modelId,
      workerId: worker.id,
      workerName: worker.cfg.name,
      routeReason,
      estimatedInputTokens: analysis.estimatedInputTokens,
      hasVision: analysis.hasVision,
      stream: analysis.stream,
      queueWaitMs,
      prefixHash: analysis.prefixHash,
    });
    this.strataManager.emit('update');

    const upstreamHeaders = {
      'content-type': clientReq.headers['content-type'] || 'application/json',
      'content-length': String(workerBody.length),
      accept: clientReq.headers.accept || '*/*',
    };
    if (clientReq.headers['anthropic-version']) {
      upstreamHeaders['anthropic-version'] = clientReq.headers['anthropic-version'];
    }
    if (clientReq.headers['anthropic-beta']) {
      upstreamHeaders['anthropic-beta'] = clientReq.headers['anthropic-beta'];
    }

    let firstTokenMs = null;
    let promptTokens = 0;
    let cachedTokens = 0;
    let completionTokens = 0;
    let deltaChunkCount = 0;
    let timingTtftMs = null;
    let timingDecodeMs = null;
    let timingTps = null;
    let timingPrefillTps = null;
    let timingCacheN = 0;
    let sseBuffer = '';
    const jsonBodyChunks = [];
    let completed = false;

    const releaseWorker = (statusCode, measuredTps = null) => {
      worker.inFlight = Math.max(0, worker.inFlight - 1);
      if (worker.inFlight === 0) {
        worker.busy = false;
        if (worker.loaded && worker.status === 'busy') worker.status = 'ready';
      }
      worker.lastFinishedAt = Date.now();
      worker.completedRequests = (worker.completedRequests || 0) + 1;
      if (measuredTps && measuredTps > 0) {
        worker.emaTps = worker.emaTps > 0 ? worker.emaTps * 0.65 + measuredTps * 0.35 : measuredTps;
      }
      if (statusCode < 400 && analysis.prefixHash) {
        worker.hotPrefixHash = analysis.prefixHash;
        worker.hotPrefixTokens = Math.max(promptTokens, analysis.estimatedInputTokens);
        this.affinityMap.set(analysis.prefixHash, { workerId: worker.id, lastUsed: Date.now() });
      }
    };

    const finalize = (statusCode, errorMsg = null) => {
      if (completed) return;
      completed = true;

      const endMs = Date.now();
      const durationMs = endMs - startMs;
      const measuredTtftMs = firstTokenMs != null ? firstTokenMs - startMs : null;

      if (!analysis.stream && jsonBodyChunks.length > 0) {
        try {
          const obj = JSON.parse(Buffer.concat(jsonBodyChunks).toString('utf8'));
          this._extractUsageAndTimings(obj, (u) => {
            if (u.promptTokens) promptTokens = Math.max(promptTokens, u.promptTokens);
            if (u.cachedTokens) cachedTokens = Math.max(cachedTokens, u.cachedTokens);
            if (u.completionTokens) completionTokens = Math.max(completionTokens, u.completionTokens);
            if (u.promptMs != null) timingTtftMs = u.promptMs;
            if (u.decodeMs != null) timingDecodeMs = u.decodeMs;
            if (u.decodeTps != null) timingTps = u.decodeTps;
            if (u.prefillTps != null) timingPrefillTps = u.prefillTps;
            if (u.cacheN) timingCacheN = Math.max(timingCacheN, u.cacheN);
          });
        } catch {
          // ignore
        }
      }

      if (timingCacheN > cachedTokens) cachedTokens = timingCacheN;
      if (completionTokens === 0 && deltaChunkCount > 0) {
        completionTokens = deltaChunkCount;
      }
      if (promptTokens === 0 && analysis.estimatedInputTokens > 0 && statusCode < 400) {
        promptTokens = analysis.estimatedInputTokens;
      }

      const finalTtftMs = measuredTtftMs != null ? measuredTtftMs : timingTtftMs;
      const decodeMs =
        timingDecodeMs != null && timingDecodeMs > 0
          ? timingDecodeMs
          : firstTokenMs != null && endMs > firstTokenMs
          ? endMs - firstTokenMs
          : durationMs;
      const decodeTps =
        timingTps != null && timingTps > 0
          ? timingTps
          : completionTokens > 0 && decodeMs > 20
          ? (completionTokens / decodeMs) * 1000
          : null;

      const uncachedPrompt = Math.max(0, promptTokens - cachedTokens);
      const finalPrefillTps =
        timingPrefillTps != null && timingPrefillTps > 0
          ? timingPrefillTps
          : uncachedPrompt > 0 && finalTtftMs != null && finalTtftMs > 10
          ? (uncachedPrompt / finalTtftMs) * 1000
          : null;

      releaseWorker(statusCode, decodeTps);

      this.telemetry.recordRequestComplete({
        id: reqId,
        endpoint,
        model: analysis.model || this.getConfig().modelId,
        workerId: worker.id,
        workerName: worker.cfg.name,
        routeReason,
        estimatedInputTokens: analysis.estimatedInputTokens,
        promptTokens,
        cachedTokens,
        completionTokens,
        ttftMs: finalTtftMs,
        queueWaitMs,
        decodeMs,
        decodeTps,
        prefillTps: finalPrefillTps,
        durationMs,
        statusCode,
        hasVision: analysis.hasVision,
        stream: analysis.stream,
        prefixHash: analysis.prefixHash,
        error: errorMsg,
      });
      this.strataManager.emit('update');

      // Immediately dispatch next best queued request to this newly idle GPU!
      setImmediate(() => this._dispatchNextForWorker(worker));
    };

    const parseSseLine = (line) => {
      if (!line.startsWith('data:')) return;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') return;
      try {
        const obj = JSON.parse(payload);
        const hasOpenAiDelta =
          obj.choices &&
          obj.choices[0] &&
          obj.choices[0].delta &&
          (obj.choices[0].delta.content ||
            obj.choices[0].delta.reasoning_content ||
            obj.choices[0].delta.reasoning ||
            obj.choices[0].delta.tool_calls);
        const hasAnthropicDelta =
          obj.type === 'content_block_delta' ||
          (obj.type === 'response.output_text.delta' && obj.delta);

        if (hasOpenAiDelta || hasAnthropicDelta) {
          if (firstTokenMs === null) firstTokenMs = Date.now();
          deltaChunkCount += 1;
          const elapsedDecode = Date.now() - firstTokenMs;
          const liveTps = elapsedDecode > 80 ? (deltaChunkCount / elapsedDecode) * 1000 : 0;
          this.telemetry.recordRequestProgress(reqId, {
            tokensSeen: deltaChunkCount,
            liveTps,
            ttftMs: firstTokenMs - startMs,
          });
        }

        this._extractUsageAndTimings(obj, (u) => {
          if (u.promptTokens) promptTokens = Math.max(promptTokens, u.promptTokens);
          if (u.cachedTokens) cachedTokens = Math.max(cachedTokens, u.cachedTokens);
          if (u.completionTokens) completionTokens = Math.max(completionTokens, u.completionTokens);
          if (u.promptMs != null) timingTtftMs = u.promptMs;
          if (u.decodeMs != null) timingDecodeMs = u.decodeMs;
          if (u.decodeTps != null) timingTps = u.decodeTps;
          if (u.prefillTps != null) timingPrefillTps = u.prefillTps;
          if (u.cacheN) timingCacheN = Math.max(timingCacheN, u.cacheN);
        });
      } catch {
        // ignore partial json
      }
    };

    return new Promise((resolve) => {
      const upstreamReq = http.request(
        {
          host: '127.0.0.1',
          port: worker.cfg.port,
          method: 'POST',
          path: pathWithQuery,
          headers: upstreamHeaders,
        },
        (upstreamRes) => {
          const outHeaders = {
            ...upstreamRes.headers,
            'x-strata-worker': worker.id,
            'x-strata-gpu': String(worker.cfg.gpu),
            'x-strata-route': routeReason,
            'x-strata-queue-ms': String(queueWaitMs),
            'x-strata-prefix': analysis.prefixHash || '',
            'access-control-allow-origin': '*',
            'access-control-expose-headers': 'x-strata-worker, x-strata-gpu, x-strata-route, x-strata-queue-ms, x-strata-prefix',
          };
          const isSse =
            analysis.stream ||
            String(upstreamRes.headers['content-type'] || '').includes('text/event-stream');
          if (isSse) {
            outHeaders['cache-control'] = 'no-cache';
            outHeaders['x-accel-buffering'] = 'no';
          }
          clientRes.writeHead(upstreamRes.statusCode || 200, outHeaders);
          if (typeof clientRes.flushHeaders === 'function') clientRes.flushHeaders();

          upstreamRes.on('data', (chunk) => {
            clientRes.write(chunk);
            if (isSse) {
              sseBuffer += chunk.toString('utf8');
              const lines = sseBuffer.split('\n');
              sseBuffer = lines.pop() || '';
              for (const line of lines) parseSseLine(line.trim());
            } else if (jsonBodyChunks.length < 128) {
              jsonBodyChunks.push(chunk);
            }
          });

          upstreamRes.on('end', () => {
            if (isSse && sseBuffer.trim()) parseSseLine(sseBuffer.trim());
            clientRes.end();
            finalize(upstreamRes.statusCode || 200);
            resolve();
          });

          upstreamRes.on('error', (err) => {
            clientRes.end();
            finalize(502, err.message);
            resolve();
          });
        }
      );

      clientRes.on('close', () => {
        if (!completed && !clientRes.writableEnded) {
          upstreamReq.destroy();
          finalize(499, 'Client disconnected');
          resolve();
        }
      });

      upstreamReq.on('error', async (err) => {
        if (!clientRes.headersSent) {
          worker.inFlight = Math.max(0, worker.inFlight - 1);
          if (worker.inFlight === 0) worker.busy = false;
          this.telemetry.activeRequests.delete(reqId);
          tried.add(worker.id);
          const { eligible } = this._eligibleWorkersFor(analysis, tried);
          const fallback = eligible.find((w) => w.inFlight === 0) || eligible[0];
          if (fallback) {
            this.strataManager.log(
              'router',
              `Worker ${worker.id} failed (${err.message}); failing over to ${fallback.id}`
            );
            completed = true;
            await this._executeOnWorker({
              reqId,
              clientReq,
              clientRes,
              pathWithQuery,
              forwardBody,
              analysis,
              worker: fallback,
              routeReason: 'failover',
              tried,
              queueWaitMs,
            });
            resolve();
            return;
          }
          sendJson(clientRes, 502, {
            error: {
              message: `Upstream worker ${worker.id} error: ${err.message}`,
              type: 'upstream_error',
            },
          });
        }
        finalize(502, err.message);
        resolve();
      });

      upstreamReq.write(workerBody);
      upstreamReq.end();
    });
  }

  _extractUsageAndTimings(obj, cb) {
    if (!obj || typeof obj !== 'object') return;
    const out = {};
    const u = obj.usage || (obj.message && obj.message.usage) || (obj.response && obj.response.usage);
    if (u && typeof u === 'object') {
      // Handle both OpenAI prompt_tokens and Anthropic split input_tokens + cache_creation + cache_read
      if (u.prompt_tokens !== undefined) {
        out.promptTokens = Number(u.prompt_tokens) || 0;
      } else if (
        u.input_tokens !== undefined ||
        u.cache_creation_input_tokens !== undefined ||
        u.cache_read_input_tokens !== undefined
      ) {
        out.promptTokens =
          (Number(u.input_tokens) || 0) +
          (Number(u.cache_creation_input_tokens) || 0) +
          (Number(u.cache_read_input_tokens) || 0);
      }
      out.cachedTokens = Number(
        (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) ||
          u.cache_read_input_tokens ||
          u.cached_tokens ||
          0
      );
      out.completionTokens = Number(u.completion_tokens || u.output_tokens || 0);
    }
    const t = obj.timings;
    if (t && typeof t === 'object') {
      if (t.prompt_ms > 0) out.promptMs = Number(t.prompt_ms);
      if (t.predicted_ms > 0) out.decodeMs = Number(t.predicted_ms);
      if (t.predicted_per_second > 0) out.decodeTps = Number(t.predicted_per_second);
      if (t.prompt_per_second > 0) out.prefillTps = Number(t.prompt_per_second);
      if (t.cache_n > 0) out.cacheN = Number(t.cache_n);
      if (!out.completionTokens && t.predicted_n > 0) out.completionTokens = Number(t.predicted_n);
    }
    if (Object.keys(out).length > 0) cb(out);
  }

  async _handleAdminRequest(req, res) {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      });
      res.end();
      return;
    }

    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;

    if (req.method === 'GET' && p === '/router-api/state') {
      sendJson(res, 200, this.getFullState());
      return;
    }

    if (req.method === 'GET' && p === '/router-api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'Access-Control-Allow-Origin': '*',
      });
      res.write(`data: ${JSON.stringify(this.getFullState())}\n\n`);
      this.sseClients.add(res);
      req.on('close', () => this.sseClients.delete(res));
      return;
    }

    if (req.method === 'POST' && p === '/router-api/engine/start') {
      this.strataManager.startAll().catch((e) => this.strataManager.log('router', `Start error: ${e.message}`));
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === 'POST' && p === '/router-api/engine/stop') {
      await this.strataManager.stopAll();
      sendJson(res, 200, { ok: true });
      return;
    }

    const workerMatch = p.match(/^\/router-api\/worker\/([^/]+)\/(start|stop|restart)$/);
    if (req.method === 'POST' && workerMatch) {
      const [, id, action] = workerMatch;
      if (action === 'start') {
        this.strataManager.startWorker(id).catch((e) => this.strataManager.log(id, `Start error: ${e.message}`));
      } else if (action === 'stop') {
        await this.strataManager.stopWorker(id);
      } else if (action === 'restart') {
        this.strataManager.restartWorker(id).catch((e) => this.strataManager.log(id, `Restart error: ${e.message}`));
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === 'POST' && p === '/router-api/preset') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const preset = PRESETS[body.presetId];
      if (!preset) {
        sendJson(res, 400, { error: 'Unknown preset' });
        return;
      }
      const cfg = this.getConfig();
      cfg.activePreset = preset.id;
      cfg.workers = preset.workers.map((w) => ({ ...w }));
      this.saveConfig(cfg);
      this.strataManager.syncWorkersFromConfig();
      this.strataManager.log('router', `Switched preset to "${preset.name}". Restart running workers to apply.`);
      this.broadcastState();
      sendJson(res, 200, { ok: true, config: cfg });
      return;
    }

    if (req.method === 'POST' && p === '/router-api/config') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const cfg = this.getConfig();
      const prevHost = cfg.routerHost;
      const prevPort = cfg.routerPort;

      if (body.routerPort !== undefined) {
        const nextPort = Number(body.routerPort);
        if (!Number.isInteger(nextPort) || nextPort < 1 || nextPort > 65535) {
          sendJson(res, 400, { ok: false, error: 'Port must be an integer between 1 and 65535.' });
          return;
        }
        cfg.routerPort = nextPort;
      }
      if (body.routerHost !== undefined && String(body.routerHost).trim()) {
        cfg.routerHost = String(body.routerHost).trim();
      }
      if (body.apiKey !== undefined && String(body.apiKey).trim()) cfg.apiKey = String(body.apiKey).trim();
      if (body.requireApiKey !== undefined) cfg.requireApiKey = Boolean(body.requireApiKey);
      if (body.spilloverWhenBusy !== undefined) cfg.spilloverWhenBusy = Boolean(body.spilloverWhenBusy);
      if (body.staggeredStartup !== undefined) cfg.staggeredStartup = Boolean(body.staggeredStartup);
      if (body.stickyTtlMinutes !== undefined) cfg.stickyTtlMinutes = Number(body.stickyTtlMinutes) || 30;
      if (Array.isArray(body.workers)) {
        cfg.activePreset = 'custom';
        cfg.workers = body.workers.map((w) => ({
          id: String(w.id),
          name: String(w.name),
          gpu: Number(w.gpu),
          port: Number(w.port),
          modelKind: String(w.modelKind || 'nemochonk-ultra'),
          ctx: Number(w.ctx),
          ramGib: Number(w.ramGib),
          convCacheMiB: w.convCacheMiB !== undefined ? Number(w.convCacheMiB) : 2048,
          visionMode: String(w.visionMode || 'cpu'),
          dmtp5: Boolean(w.dmtp5),
          enabled: Boolean(w.enabled),
        }));
      }

      const portChanged = cfg.routerPort !== prevPort;
      const hostChanged = cfg.routerHost !== prevHost;

      if (portChanged || hostChanged) {
        const bindRes = await this.restartRouterServer();
        if (!bindRes || !bindRes.ok) {
          const errMsg = bindRes?.error || `Failed to bind ${cfg.routerHost}:${cfg.routerPort}`;
          cfg.routerHost = prevHost;
          cfg.routerPort = prevPort;
          await this.restartRouterServer();
          this.broadcastState();
          sendJson(res, 409, {
            ok: false,
            error: `Could not bind port ${body.routerPort}: ${errMsg}. Kept ${prevHost}:${prevPort}.`,
            config: cfg,
          });
          return;
        }
      }

      this.saveConfig(cfg);
      this.strataManager.syncWorkersFromConfig();
      this.broadcastState();
      sendJson(res, 200, { ok: true, config: cfg });
      return;
    }

    if (req.method === 'POST' && p === '/router-api/api-key/regenerate') {
      const cfg = this.getConfig();
      cfg.apiKey = generateApiKey();
      this.saveConfig(cfg);
      this.strataManager.log('router', 'Generated new Router API key.');
      this.broadcastState();
      sendJson(res, 200, { ok: true, apiKey: cfg.apiKey });
      return;
    }

    if (req.method === 'POST' && p === '/router-api/stats/reset') {
      this.telemetry.resetStats(true);
      this.affinityMap.clear();
      for (const w of this.strataManager.workers.values()) {
        w.completedRequests = 0;
        w.hotPrefixHash = null;
        w.hotPrefixTokens = 0;
      }
      this.broadcastState();
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === 'POST' && p === '/router-api/test-dual') {
      const result = await this._runDualGpuTest();
      sendJson(res, 200, result);
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  }

  async _runDualGpuTest() {
    const cfg = this.getConfig();
    const ready = this.strataManager.getWorkersSnapshot().filter((w) => w.loaded);
    if (ready.length === 0) {
      return { ok: false, error: 'No online GPU workers. Start the engine first.' };
    }

    const count = Math.max(1, ready.length);
    const prompts = [
      'Write a concise 3-line Python function to merge two sorted lists. Reply briefly.',
      'Write a concise 3-line JavaScript function to debounce a callback. Reply briefly.',
    ];

    const fireOne = (idx) =>
      new Promise((resolve) => {
        const body = JSON.stringify({
          model: cfg.modelId,
          messages: [
            { role: 'system', content: `Parallel dual-GPU test session #${idx + 1} (${Date.now()})` },
            { role: 'user', content: prompts[idx % prompts.length] },
          ],
          max_tokens: 96,
          stream: true,
        });
        const t0 = Date.now();
        const req = http.request(
          {
            host: cfg.routerHost === '0.0.0.0' ? '127.0.0.1' : cfg.routerHost,
            port: cfg.routerPort,
            method: 'POST',
            path: '/v1/chat/completions',
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(body),
              Authorization: `Bearer ${cfg.apiKey}`,
            },
          },
          (res) => {
            const worker = res.headers['x-strata-worker'] || '?';
            const route = res.headers['x-strata-route'] || '?';
            let bytes = 0;
            res.on('data', (c) => (bytes += c.length));
            res.on('end', () => {
              resolve({
                ok: res.statusCode === 200,
                statusCode: res.statusCode,
                worker,
                route,
                durationMs: Date.now() - t0,
                bytes,
              });
            });
          }
        );
        req.on('error', (err) => resolve({ ok: false, error: err.message }));
        req.write(body);
        req.end();
      });

    const tAll = Date.now();
    const results = await Promise.all(Array.from({ length: count }, (_, i) => fireOne(i)));
    return {
      ok: results.every((r) => r.ok),
      totalMs: Date.now() - tAll,
      results,
    };
  }
}

module.exports = { SmartRouter, analyzePayload };
