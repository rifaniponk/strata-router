const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { EventEmitter } = require('events');
const { DATA_DIR } = require('./config');

const METRICS_PATH = path.join(DATA_DIR, 'metrics.json');

class Telemetry extends EventEmitter {
  constructor() {
    super();
    this.gpus = [];
    this.hostMemory = {
      totalGiB: 0,
      availableGiB: 0,
      usedGiB: 0,
      swapTotalGiB: 0,
      swapUsedGiB: 0,
    };
    this.timer = null;
    this.saveTimer = null;
    this.activeRequests = new Map();
    this.queuedRequests = [];
    this.resetStats(false);
    this._loadPersisted();
  }

  resetStats(persist = true) {
    this.stats = {
      startedAt: Date.now(),
      totalRequests: 0,
      totalErrors: 0,
      totalPromptTokens: 0,
      totalCachedTokens: 0,
      totalCompletionTokens: 0,
      routes: {
        'prefix-sticky': 0,
        'least-busy': 0,
        'busy-spillover': 0,
        'ctx-overflow': 0,
        'failover': 0,
        'single-worker': 0,
        'queued-dispatch': 0,
      },
      perWorker: {},
      ttftSamples: [],
      tpsSamples: [],
      prefillSamples: [],
    };
    this.recentRequests = [];
    this.speedSeries = [];
    if (persist) {
      this._savePersisted();
      this.emit('update');
    }
  }

  _ensureWorkerStats(workerId) {
    if (!this.stats.perWorker[workerId]) {
      this.stats.perWorker[workerId] = {
        requests: 0,
        errors: 0,
        promptTokens: 0,
        cachedTokens: 0,
        completionTokens: 0,
        totalDecodeMs: 0,
        totalTtftMs: 0,
        ttftCount: 0,
        lastDecodeTps: 0,
        lastTtftMs: 0,
        totalPrefillTps: 0,
        prefillCount: 0,
        lastPrefillTps: 0,
        stickyHits: 0,
        leastBusyHits: 0,
        spilloverHits: 0,
        overflowHits: 0,
        failoverHits: 0,
      };
    }
    return this.stats.perWorker[workerId];
  }

  _loadPersisted() {
    try {
      if (!fs.existsSync(METRICS_PATH)) return;
      const saved = JSON.parse(fs.readFileSync(METRICS_PATH, 'utf8'));
      if (saved.stats) {
        this.stats = {
          ...this.stats,
          ...saved.stats,
          routes: { ...this.stats.routes, ...(saved.stats.routes || {}) },
          perWorker: saved.stats.perWorker || {},
          ttftSamples: Array.isArray(saved.stats.ttftSamples) ? saved.stats.ttftSamples.slice(-200) : [],
          tpsSamples: Array.isArray(saved.stats.tpsSamples) ? saved.stats.tpsSamples.slice(-200) : [],
          prefillSamples: Array.isArray(saved.stats.prefillSamples) ? saved.stats.prefillSamples.slice(-200) : [],
        };
      }
      if (Array.isArray(saved.recentRequests)) {
        this.recentRequests = saved.recentRequests.slice(0, 120);
      }
      if (Array.isArray(saved.speedSeries)) {
        this.speedSeries = saved.speedSeries.slice(-90);
      }
    } catch {
      // ignore corrupt history
    }
  }

  _savePersisted() {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const payload = {
        stats: {
          ...this.stats,
          ttftSamples: this.stats.ttftSamples.slice(-200),
          tpsSamples: this.stats.tpsSamples.slice(-200),
          prefillSamples: (this.stats.prefillSamples || []).slice(-200),
        },
        recentRequests: this.recentRequests.slice(0, 120),
        speedSeries: this.speedSeries.slice(-90),
      };
      fs.writeFileSync(METRICS_PATH, JSON.stringify(payload, null, 2), 'utf8');
    } catch {
      // ignore disk errors
    }
  }

  startPolling(getLiveWorkerTps) {
    this._getLiveWorkerTps = getLiveWorkerTps;
    this._pollHardware();
    this.timer = setInterval(() => this._pollHardware(), 1500);
    this.saveTimer = setInterval(() => this._savePersisted(), 15000);
  }

  stopPolling() {
    if (this.timer) clearInterval(this.timer);
    if (this.saveTimer) clearInterval(this.saveTimer);
    this._savePersisted();
  }

  _pollHardware() {
    this._readHostMemory();
    execFile(
      'nvidia-smi',
      [
        '--query-gpu=index,name,memory.used,memory.total,utilization.gpu,temperature.gpu,power.draw,power.limit',
        '--format=csv,noheader,nounits',
      ],
      { timeout: 3000 },
      (err, stdout) => {
        if (!err && stdout) {
          const parsed = stdout
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((line) => {
              const parts = line.split(',').map((s) => s.trim());
              return {
                index: Number(parts[0]),
                name: parts[1] || `GPU ${parts[0]}`,
                vramUsedMiB: Number(parts[2]) || 0,
                vramTotalMiB: Number(parts[3]) || 0,
                utilizationPct: Number(parts[4]) || 0,
                tempC: Number(parts[5]) || 0,
                powerW: Number(parts[6]) || 0,
                powerLimitW: Number(parts[7]) || 0,
              };
            });
          this.gpus = parsed;
        }
        this._recordTimeSeriesSample();
        this.emit('update');
      }
    );
  }

  _readHostMemory() {
    try {
      const text = fs.readFileSync('/proc/meminfo', 'utf8');
      const map = {};
      for (const line of text.split('\n')) {
        const m = line.match(/^([^:]+):\s+(\d+)/);
        if (m) map[m[1]] = Number(m[2]); // KiB
      }
      const kbToGiB = (kb) => Number(((kb || 0) / (1024 * 1024)).toFixed(2));
      const totalGiB = kbToGiB(map.MemTotal);
      const availableGiB = kbToGiB(map.MemAvailable);
      const usedGiB = Number(Math.max(0, totalGiB - availableGiB).toFixed(2));
      const swapTotalGiB = kbToGiB(map.SwapTotal);
      const swapFreeGiB = kbToGiB(map.SwapFree);
      const swapUsedGiB = Number(Math.max(0, swapTotalGiB - swapFreeGiB).toFixed(2));
      this.hostMemory = { totalGiB, availableGiB, usedGiB, swapTotalGiB, swapUsedGiB };
    } catch {
      // ignore
    }
  }

  _recordTimeSeriesSample() {
    const live = this._getLiveWorkerTps ? this._getLiveWorkerTps() : { gpu0: 0, gpu1: 0 };
    const gpu0Tps = Number((live.gpu0 || 0).toFixed(1));
    const gpu1Tps = Number((live.gpu1 || 0).toFixed(1));
    const point = {
      ts: Date.now(),
      gpu0Tps,
      gpu1Tps,
      totalTps: Number((gpu0Tps + gpu1Tps).toFixed(1)),
      activeReqs: this.activeRequests.size,
      hostRamGiB: this.hostMemory.usedGiB,
    };
    this.speedSeries.push(point);
    if (this.speedSeries.length > 90) {
      this.speedSeries.shift();
    }
  }

  setQueuedRequests(list) {
    this.queuedRequests = list;
    this.emit('update');
  }

  recordRequestStart(reqInfo) {
    this.activeRequests.set(reqInfo.id, {
      ...reqInfo,
      startedAt: Date.now(),
      status: 'running',
      liveTps: 0,
      tokensSeen: 0,
    });
    this.emit('update');
  }

  recordRequestProgress(id, { tokensSeen, liveTps, ttftMs }) {
    const active = this.activeRequests.get(id);
    if (!active) return;
    if (tokensSeen !== undefined) active.tokensSeen = tokensSeen;
    if (liveTps !== undefined) active.liveTps = Number(liveTps.toFixed(1));
    if (ttftMs !== undefined && active.ttftMs == null) active.ttftMs = Math.round(ttftMs);
  }

  recordRequestComplete(result) {
    this.activeRequests.delete(result.id);
    this.stats.totalRequests += 1;
    if (result.statusCode >= 400 || result.error) {
      this.stats.totalErrors += 1;
    }

    const reason = result.routeReason || 'least-busy';
    if (this.stats.routes[reason] !== undefined) {
      this.stats.routes[reason] += 1;
    } else {
      this.stats.routes[reason] = 1;
    }

    const promptTok = Number(result.promptTokens) || 0;
    const cachedTok = Number(result.cachedTokens) || 0;
    const compTok = Number(result.completionTokens) || 0;

    if (result.workerId && result.workerId !== 'queue') {
      const w = this._ensureWorkerStats(result.workerId);
      w.requests += 1;
      if (result.statusCode >= 400 || result.error) w.errors += 1;
      if (reason === 'prefix-sticky') w.stickyHits += 1;
      else if (reason === 'least-busy') w.leastBusyHits += 1;
      else if (reason === 'busy-spillover') w.spilloverHits += 1;
      else if (reason === 'ctx-overflow') w.overflowHits += 1;
      else if (reason === 'failover') w.failoverHits += 1;

      this.stats.totalPromptTokens += promptTok;
      this.stats.totalCachedTokens += cachedTok;
      this.stats.totalCompletionTokens += compTok;

      w.promptTokens += promptTok;
      w.cachedTokens += cachedTok;
      w.completionTokens += compTok;

      if (result.ttftMs != null && result.ttftMs > 0) {
        w.totalTtftMs += result.ttftMs;
        w.ttftCount += 1;
        w.lastTtftMs = Math.round(result.ttftMs);
        this.stats.ttftSamples.push(Math.round(result.ttftMs));
        if (this.stats.ttftSamples.length > 200) this.stats.ttftSamples.shift();
      }

      if (result.decodeTps != null && result.decodeTps > 0 && compTok >= 4) {
        w.lastDecodeTps = Number(result.decodeTps.toFixed(1));
        if (result.decodeMs > 0) {
          w.totalDecodeMs += result.decodeMs;
        }
        this.stats.tpsSamples.push({
          ts: Date.now(),
          workerId: result.workerId,
          tps: Number(result.decodeTps.toFixed(1)),
        });
        if (this.stats.tpsSamples.length > 200) this.stats.tpsSamples.shift();
      }

      if (result.prefillTps != null && result.prefillTps > 0) {
        const ptps = Number(result.prefillTps.toFixed(1));
        w.lastPrefillTps = ptps;
        w.totalPrefillTps = (w.totalPrefillTps || 0) + ptps;
        w.prefillCount = (w.prefillCount || 0) + 1;
        if (!Array.isArray(this.stats.prefillSamples)) this.stats.prefillSamples = [];
        this.stats.prefillSamples.push({ ts: Date.now(), workerId: result.workerId, tps: ptps });
        if (this.stats.prefillSamples.length > 200) this.stats.prefillSamples.shift();
      }
    }

    this.recentRequests.unshift({
      id: result.id,
      ts: Date.now(),
      endpoint: result.endpoint,
      model: result.model,
      workerId: result.workerId,
      workerName: result.workerName,
      routeReason: reason,
      estimatedInputTokens: result.estimatedInputTokens || 0,
      promptTokens: promptTok,
      cachedTokens: cachedTok,
      completionTokens: compTok,
      ttftMs: result.ttftMs != null ? Math.round(result.ttftMs) : null,
      queueWaitMs: result.queueWaitMs != null ? Math.round(result.queueWaitMs) : 0,
      decodeTps: result.decodeTps != null ? Number(result.decodeTps.toFixed(1)) : null,
      prefillTps: result.prefillTps != null ? Number(result.prefillTps.toFixed(1)) : null,
      durationMs: Math.round(result.durationMs || 0),
      statusCode: result.statusCode || 200,
      hasVision: Boolean(result.hasVision),
      stream: Boolean(result.stream),
      prefixHash: result.prefixHash || null,
      error: result.error || null,
    });
    if (this.recentRequests.length > 120) {
      this.recentRequests.length = 120;
    }

    this._savePersisted();
    this.emit('update');
  }

  getSummary() {
    const ttfts = [...this.stats.ttftSamples].sort((a, b) => a - b);
    const avgTtftMs = ttfts.length
      ? Math.round(ttfts.reduce((s, v) => s + v, 0) / ttfts.length)
      : 0;
    const p50TtftMs = ttfts.length ? ttfts[Math.floor(ttfts.length * 0.5)] : 0;
    const p95TtftMs = ttfts.length ? ttfts[Math.min(ttfts.length - 1, Math.floor(ttfts.length * 0.95))] : 0;

    const tpsVals = this.stats.tpsSamples.map((x) => x.tps);
    const avgDecodeTps = tpsVals.length
      ? Number((tpsVals.reduce((s, v) => s + v, 0) / tpsVals.length).toFixed(1))
      : 0;

    const pfVals = (this.stats.prefillSamples || []).map((x) => x.tps);
    const avgPrefillTps = pfVals.length
      ? Math.round(pfVals.reduce((s, v) => s + v, 0) / pfVals.length)
      : 0;

    const cacheHitRatePct =
      this.stats.totalPromptTokens > 0
        ? Number(((this.stats.totalCachedTokens / this.stats.totalPromptTokens) * 100).toFixed(1))
        : 0;

    const totalGpuReqs = Object.values(this.stats.perWorker).reduce((s, w) => s + (w.requests || 0), 0);
    const perWorkerSummary = {};
    for (const [id, w] of Object.entries(this.stats.perWorker)) {
      const avgTps =
        w.totalDecodeMs > 0
          ? Number(((w.completionTokens / w.totalDecodeMs) * 1000).toFixed(1))
          : w.lastDecodeTps || 0;
      const avgTtft = w.ttftCount > 0 ? Math.round(w.totalTtftMs / w.ttftCount) : 0;
      const avgPrefill = w.prefillCount > 0 ? Math.round((w.totalPrefillTps || 0) / w.prefillCount) : Math.round(w.lastPrefillTps || 0);
      const sharePct =
        totalGpuReqs > 0
          ? Number(((w.requests / totalGpuReqs) * 100).toFixed(1))
          : 0;
      perWorkerSummary[id] = {
        ...w,
        avgDecodeTps: avgTps,
        avgPrefillTps: avgPrefill,
        avgTtftMs: avgTtft,
        sharePct,
      };
    }

    return {
      startedAt: this.stats.startedAt,
      totalRequests: this.stats.totalRequests,
      totalErrors: this.stats.totalErrors,
      activeRequests: Array.from(this.activeRequests.values()),
      queuedRequests: this.queuedRequests,
      totalPromptTokens: this.stats.totalPromptTokens,
      totalCachedTokens: this.stats.totalCachedTokens,
      totalCompletionTokens: this.stats.totalCompletionTokens,
      avgDecodeTps,
      avgPrefillTps,
      avgTtftMs,
      p50TtftMs,
      p95TtftMs,
      cacheHitRatePct,
      routes: this.stats.routes,
      perWorker: perWorkerSummary,
      gpus: this.gpus,
      hostMemory: this.hostMemory,
      speedSeries: this.speedSeries,
      recentRequests: this.recentRequests.slice(0, 60),
    };
  }
}

module.exports = { Telemetry };
