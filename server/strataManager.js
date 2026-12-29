const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn, execFileSync } = require('child_process');
const { EventEmitter } = require('events');
const { DATA_DIR, MODEL_FILES, MODEL_CATALOG } = require('./config');

const MAX_LOG_LINES = 400;

function httpGetJson(port, urlPath, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const req = http.get(
      { host: '127.0.0.1', port, path: urlPath, timeout: timeoutMs },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (body += c));
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try {
              resolve(JSON.parse(body));
            } catch (e) {
              reject(e);
            }
          } else {
            reject(new Error(`HTTP ${res.statusCode}`));
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error('timeout'));
    });
  });
}

function detectGpuCardName(gpuIndex) {
  try {
    const out = execFileSync(
      'nvidia-smi',
      ['--query-gpu=index,name', '--format=csv,noheader'],
      { encoding: 'utf8', timeout: 2500 }
    );
    for (const line of out.split('\n')) {
      const [idx, name] = line.split(',').map((s) => s.trim());
      if (Number(idx) === Number(gpuIndex) && name) {
        return name.replace(/^NVIDIA GeForce\s+/i, '');
      }
    }
  } catch {
    // fallback below
  }
  return `CUDA GPU ${gpuIndex}`;
}

class StrataManager extends EventEmitter {
  constructor(getConfig) {
    super();
    this.getConfig = getConfig;
    this.workers = new Map();
    this.logs = {
      router: [],
    };
    this.pollTimer = null;
    this.startingAll = false;
    this.syncWorkersFromConfig();
  }

  log(channel, message) {
    const entry = {
      ts: Date.now(),
      channel,
      text: String(message).replace(/\r?\n$/, ''),
    };
    if (!this.logs[channel]) this.logs[channel] = [];
    this.logs[channel].push(entry);
    if (this.logs[channel].length > MAX_LOG_LINES) {
      this.logs[channel].shift();
    }
    this.emit('log', entry);
  }

  syncWorkersFromConfig() {
    const cfg = this.getConfig();
    const seen = new Set();
    for (const wCfg of cfg.workers) {
      seen.add(wCfg.id);
      const existing = this.workers.get(wCfg.id);
      if (existing) {
        existing.cfg = { ...wCfg };
      } else {
        this.workers.set(wCfg.id, {
          id: wCfg.id,
          cfg: { ...wCfg },
          proc: null,
          pid: null,
          status: 'stopped', // stopped | starting | ready | busy | stopping | error
          loaded: false,
          busy: false,
          inFlight: 0,
          liveTps: 0,
          meanTps: 0,
          elapsedS: 0,
          reportedCtx: wCfg.ctx,
          hasVision: wCfg.visionMode !== 'off',
          startedAt: null,
          readyAt: null,
          lastError: null,
          vramExpertsInfo: null,
          hotPrefixHash: null,
          hotPrefixTokens: 0,
          lastFinishedAt: 0,
          completedRequests: 0,
          emaTps: 0,
        });
        if (!this.logs[wCfg.id]) this.logs[wCfg.id] = [];
      }
    }
    for (const id of Array.from(this.workers.keys())) {
      if (!seen.has(id)) {
        const w = this.workers.get(id);
        if (w && w.proc) this.stopWorker(id).catch(() => {});
        this.workers.delete(id);
      }
    }
  }

  startHealthPolling() {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => this._pollWorkers(), 1200);
  }

  stopHealthPolling() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  async _pollWorkers() {
    let changed = false;
    for (const w of this.workers.values()) {
      if (!w.proc && (w.status === 'stopped' || w.status === 'error')) continue;
      try {
        const health = await httpGetJson(w.cfg.port, '/health', 1200);
        const wasLoaded = w.loaded;
        w.loaded = Boolean(health.loaded);
        w.reportedCtx = health.max_context || w.cfg.ctx;
        w.hasVision = Boolean(health.images);
        if (w.loaded) {
          if (!wasLoaded) {
            w.readyAt = Date.now();
            this.log(w.id, `READY on GPU ${w.cfg.gpu} (port ${w.cfg.port}, ctx=${w.reportedCtx}, vision=${w.hasVision ? w.cfg.visionMode : 'off'})`);
          }
          try {
            const st = await httpGetJson(w.cfg.port, '/status', 1000);
            w.busy = Boolean(st.busy) || w.inFlight > 0;
            w.liveTps = st.busy ? Number(st.tokens_per_s || 0) : 0;
            w.meanTps = st.busy ? Number(st.tokens_per_s_mean || 0) : 0;
            w.elapsedS = st.busy ? Number(st.elapsed_s || 0) : 0;
          } catch {
            w.busy = w.inFlight > 0;
            w.liveTps = 0;
          }
          const nextStatus = w.busy ? 'busy' : 'ready';
          if (w.status !== nextStatus && w.status !== 'stopping') {
            w.status = nextStatus;
            changed = true;
          }
        } else if (w.status !== 'stopping') {
          w.status = 'starting';
        }
        changed = true;
      } catch {
        if (w.proc && w.status !== 'stopping') {
          w.loaded = false;
          w.liveTps = 0;
          if (w.status !== 'starting') {
            w.status = 'starting';
            changed = true;
          }
        }
      }
    }
    if (changed) this.emit('update');
  }

  _writeStrataConfig(wCfg, globalCfg) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const modelKind = wCfg.modelKind || 'nemochonk-ultra';
    const meta = MODEL_CATALOG[modelKind] || MODEL_CATALOG['nemochonk-ultra'];
    const logPath = path.join(DATA_DIR, `strata-${wCfg.id}.log`);
    let configObj;

    if (modelKind === 'qwen4-35b') {
      const hasVision = wCfg.visionMode && wCfg.visionMode !== 'off';
      const args = [
        '--pack', MODEL_FILES.qwen4Pack,
        '--native', MODEL_FILES.qwen4Trunk,
        '--native-dense-gguf', MODEL_FILES.qwen4Trunk,
        '--ple-gguf', MODEL_FILES.qwen4Ple,
        '--expert-profile', MODEL_FILES.qwen4Profile,
        '--expert-cache', 'auto',
        '--prefill', '4096',
        '--vram-reserve-mib', '512',
        '--kv', 'int8',
        ...(hasVision ? ['--vision'] : []),
        ...(wCfg.dmtp5 ? ['--spec', '2'] : []),
        '--max-context', String(wCfg.ctx || 262144),
        '--kv-resident', '32768',
      ];
      configObj = {
        exe: 'component:strata-q4-lite',
        args,
        args_written: [...args],
        cwd: globalCfg.strataControlDir,
        tokenizer: MODEL_FILES.qwen4Tokenizer,
        model_name: meta.strataModelName,
        arch: 'qwen4exp_q4_lite',
        log: logPath,
        lib_dirs: [],
        port: Number(wCfg.port),
        drafting: 'off',
        effort: 'high',
        thinking: 'on',
        ui_thinking_written: 'on',
        ...(hasVision
          ? {
              vision: {
                exe: MODEL_FILES.qwen4VisionExe,
                mmproj: MODEL_FILES.qwen4Mmproj,
                model: MODEL_FILES.qwen4Trunk,
                gpu: wCfg.visionMode !== 'cpu',
                max_tokens: 1024,
                threads: 16,
              },
            }
          : {}),
        ...(wCfg.dmtp5
          ? {
              qwen4_mtp: MODEL_FILES.qwen4Mtp,
              qwen4_mtp_mode: 'auto',
              qwen4_mtp_spec: 3,
            }
          : {}),
        gpu_roles: { [String(wCfg.gpu)]: 'main' },
        gpu: Number(wCfg.gpu),
        gpu_order: 'as_given',
        gpu_cards: { [String(wCfg.gpu)]: detectGpuCardName(wCfg.gpu) },
        gpus_asked: true,
        shape_title: 'Qwen Qwen4-35B-A3B',
        state_epoch: 2,
      };
    } else {
      const modelPath =
        modelKind === 'nemochonk-compact' ? MODEL_FILES.compactModel : MODEL_FILES.model;
      const args = ['--model', modelPath, '--ctx', String(wCfg.ctx)];
      const hasVision = wCfg.visionMode && wCfg.visionMode !== 'off';
      if (hasVision) {
        args.push('--vision', MODEL_FILES.vision, '--vision-mode', wCfg.visionMode);
      }
      if (wCfg.dmtp5) {
        args.push('--dmtp5', MODEL_FILES.dmtp5);
      }

      const userArgs = [];
      if (wCfg.ramGib && Number(wCfg.ramGib) > 0) {
        userArgs.push('--ram-gib', String(Number(wCfg.ramGib)));
      }
      const convCacheMiB = wCfg.convCacheMiB !== undefined ? Number(wCfg.convCacheMiB) : 2048;
      if (convCacheMiB > 0) {
        userArgs.push('--conversation-cache-mib', String(convCacheMiB));
      }

      configObj = {
        exe: 'component:strata-nemochonk',
        args,
        user_args: userArgs,
        args_written: [...args],
        cwd: globalCfg.strataControlDir,
        tokenizer: MODEL_FILES.tokenizer,
        model_name: meta.strataModelName,
        arch: 'nemochonk',
        family: 'nemochonk',
        log: logPath,
        lib_dirs: [],
        port: Number(wCfg.port),
        drafting: 'off',
        nemochonk_vision: hasVision ? MODEL_FILES.vision : '',
        nemochonk_dmtp5: wCfg.dmtp5 ? MODEL_FILES.dmtp5 : '',
        nemochonk_vision_device: hasVision ? wCfg.visionMode : '',
        nemochonk_vision_ram_gib: hasVision && wCfg.visionMode === 'cpu' ? 1.62 : 0.0,
        sampling: globalCfg.sampling || { temperature: 1.0, top_p: 1.0, min_p: 0.005 },
        gpu_roles: { [String(wCfg.gpu)]: 'main' },
        gpu: Number(wCfg.gpu),
        gpu_order: 'as_given',
        gpu_cards: { [String(wCfg.gpu)]: detectGpuCardName(wCfg.gpu) },
        gpus_asked: true,
        shape_title:
          modelKind === 'nemochonk-compact'
            ? 'Mistral 5 Nano Compact'
            : 'Mistral 5 Nano NemoChonk-Nano-95B-A7B',
        state_epoch: 2,
      };
    }

    const cfgPath = path.join(DATA_DIR, `strata-${wCfg.id}.json`);
    fs.writeFileSync(cfgPath, JSON.stringify(configObj, null, 2) + '\n', 'utf8');
    return { cfgPath, logPath };
  }

  async startWorker(workerId) {
    this.syncWorkersFromConfig();
    const w = this.workers.get(workerId);
    if (!w) throw new Error(`Unknown worker: ${workerId}`);
    if (w.proc && (w.status === 'starting' || w.status === 'ready' || w.status === 'busy')) {
      return;
    }

    const cfg = this.getConfig();
    const controlDir = cfg.strataControlDir;
    const pythonBin = path.join(controlDir, 'python', 'bin', 'python3.12');
    const serverPy = path.join(controlDir, 'serve', 'server.py');

    if (!fs.existsSync(pythonBin) || !fs.existsSync(serverPy)) {
      w.status = 'error';
      w.lastError = `Strata control runtime not found at ${controlDir}`;
      this.log(workerId, `ERROR: ${w.lastError}`);
      this.emit('update');
      throw new Error(w.lastError);
    }

    const modelKind = w.cfg.modelKind || 'nemochonk-ultra';
    const modelMeta = MODEL_CATALOG[modelKind] || MODEL_CATALOG['nemochonk-ultra'];
    if (modelMeta.checkFile && !fs.existsSync(modelMeta.checkFile)) {
      w.status = 'error';
      w.lastError = `${modelMeta.label} not downloaded yet. ${modelMeta.installHint}`;
      this.log(workerId, `ERROR: ${w.lastError}`);
      this.emit('update');
      throw new Error(w.lastError);
    }

    const { cfgPath } = this._writeStrataConfig(w.cfg, cfg);
    w.status = 'starting';
    w.loaded = false;
    w.busy = false;
    w.liveTps = 0;
    w.lastError = null;
    w.startedAt = Date.now();
    w.readyAt = null;
    w.vramExpertsInfo = null;
    this.emit('update');

    this.log(
      workerId,
      `Launching Strata on GPU ${w.cfg.gpu} (port ${w.cfg.port}, ctx=${w.cfg.ctx}, ram=${w.cfg.ramGib}G, vision=${w.cfg.visionMode}, dmtp5=${w.cfg.dmtp5 ? 'on' : 'off'})...`
    );

    const env = {
      ...process.env,
      STRATA_KEEP_LEFTOVERS: '1',
      PYTHONUNBUFFERED: '1',
    };

    const child = spawn(
      pythonBin,
      [serverPy, '--engine', 'strata', '--config', cfgPath, '--port', String(w.cfg.port)],
      {
        cwd: controlDir,
        env,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );

    w.proc = child;
    w.pid = child.pid;

    const handleChunk = (buf) => {
      const lines = buf.toString('utf8').split(/\r?\n/).filter(Boolean);
      for (const line of lines) {
        this.log(workerId, line);
        const expertMatch = line.match(/vram_experts=([^\s]+)/i) || line.match(/(\d+(?:\.\d+)?\s*of\s*\d+(?:\.\d+)?\s*GiB)/i);
        if (expertMatch) {
          w.vramExpertsInfo = expertMatch[1];
        }
      }
    };

    child.stdout.on('data', handleChunk);
    child.stderr.on('data', handleChunk);

    child.on('exit', (code, signal) => {
      const wasStopping = w.status === 'stopping';
      w.proc = null;
      w.pid = null;
      w.loaded = false;
      w.busy = false;
      w.liveTps = 0;
      if (wasStopping || code === 0) {
        w.status = 'stopped';
        this.log(workerId, `Stopped cleanly (code=${code}, signal=${signal || 'none'}).`);
      } else {
        w.status = 'error';
        w.lastError = `Exited unexpectedly (code=${code}, signal=${signal || 'none'})`;
        this.log(workerId, `ERROR: ${w.lastError}`);
      }
      this.emit('update');
    });

    child.on('error', (err) => {
      w.proc = null;
      w.pid = null;
      w.loaded = false;
      w.status = 'error';
      w.lastError = err.message;
      this.log(workerId, `Spawn error: ${err.message}`);
      this.emit('update');
    });
  }

  async waitForWorkerReady(workerId, timeoutMs = 150000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const w = this.workers.get(workerId);
      if (!w || !w.proc || w.status === 'error' || w.status === 'stopped') {
        return false;
      }
      try {
        const health = await httpGetJson(w.cfg.port, '/health', 1200);
        if (health && health.loaded) {
          w.loaded = true;
          w.reportedCtx = health.max_context || w.cfg.ctx;
          w.hasVision = Boolean(health.images);
          w.readyAt = w.readyAt || Date.now();
          w.status = w.inFlight > 0 ? 'busy' : 'ready';
          this.emit('update');
          return true;
        }
      } catch {
        // still booting
      }
      await new Promise((r) => setTimeout(r, 1200));
    }
    return false;
  }

  async stopWorker(workerId) {
    const w = this.workers.get(workerId);
    if (!w || !w.proc) {
      if (w) {
        w.status = 'stopped';
        w.loaded = false;
        w.busy = false;
        w.liveTps = 0;
        this.emit('update');
      }
      return;
    }

    const proc = w.proc;
    const pid = proc.pid;
    w.status = 'stopping';
    w.loaded = false;
    this.log(workerId, `Stopping Strata worker (pid=${pid})...`);
    this.emit('update');

    const killGroup = (sig) => {
      try {
        process.kill(-pid, sig);
      } catch {
        try {
          proc.kill(sig);
        } catch {
          // already gone
        }
      }
    };

    killGroup('SIGTERM');

    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      proc.once('exit', finish);
      setTimeout(() => {
        if (!done) {
          this.log(workerId, `Force-killing stubborn process group -${pid}...`);
          killGroup('SIGKILL');
          setTimeout(finish, 800);
        }
      }, 6500);
    });
  }

  async restartWorker(workerId) {
    await this.stopWorker(workerId);
    await new Promise((r) => setTimeout(r, 600));
    await this.startWorker(workerId);
  }

  async startAll() {
    if (this.startingAll) return;
    this.startingAll = true;
    this.emit('update');
    try {
      this.syncWorkersFromConfig();
      const cfg = this.getConfig();
      const enabled = Array.from(this.workers.values()).filter((w) => w.cfg.enabled);
      this.log('router', `Starting ${enabled.length} Strata worker(s) (staggered=${cfg.staggeredStartup ? 'on' : 'off'})...`);
      for (let i = 0; i < enabled.length; i++) {
        const w = enabled[i];
        await this.startWorker(w.id);
        if (cfg.staggeredStartup && i < enabled.length - 1) {
          this.log('router', `Waiting for ${w.id} (GPU ${w.cfg.gpu}) to finish loading into VRAM/RAM before starting next GPU...`);
          const ok = await this.waitForWorkerReady(w.id, 150000);
          if (!ok) {
            this.log('router', `Worker ${w.id} did not report READY within timeout; continuing to next worker.`);
          }
        }
      }
    } finally {
      this.startingAll = false;
      this.emit('update');
    }
  }

  async stopAll() {
    this.log('router', 'Stopping all Strata workers and freeing memory...');
    const stops = Array.from(this.workers.keys()).map((id) => this.stopWorker(id));
    await Promise.allSettled(stops);
    // Belt-and-suspenders sweep for any child process still referencing our app's data/strata-*.json configs
    try {
      const { execFileSync } = require('child_process');
      const pattern = path.join(DATA_DIR, 'strata-');
      try {
        execFileSync('pkill', ['-TERM', '-f', pattern], { stdio: 'ignore' });
      } catch {
        // none found
      }
    } catch {
      // ignore
    }
    this.emit('update');
  }

  getLiveTpsMap() {
    const out = {};
    for (const w of this.workers.values()) {
      out[w.id] = w.liveTps || 0;
    }
    return out;
  }

  getWorkersSnapshot() {
    return Array.from(this.workers.values()).map((w) => {
      const modelKind = w.cfg.modelKind || 'nemochonk-ultra';
      const meta = MODEL_CATALOG[modelKind] || MODEL_CATALOG['nemochonk-ultra'];
      return {
        id: w.id,
        name: w.cfg.name,
        gpu: w.cfg.gpu,
        port: w.cfg.port,
        modelKind,
        modelLabel: meta.shortLabel,
        strataModelName: meta.strataModelName,
        modelInstalled: meta.checkFile ? fs.existsSync(meta.checkFile) : true,
        installHint: meta.installHint,
        ctx: w.cfg.ctx,
        reportedCtx: w.reportedCtx,
        ramGib: w.cfg.ramGib,
        convCacheMiB: w.cfg.convCacheMiB !== undefined ? w.cfg.convCacheMiB : 2048,
        visionMode: w.cfg.visionMode,
        dmtp5: w.cfg.dmtp5,
        enabled: w.cfg.enabled,
        pid: w.pid,
        status: w.status,
        loaded: w.loaded,
        busy: w.busy,
        inFlight: w.inFlight,
        liveTps: Number((w.liveTps || 0).toFixed(1)),
        meanTps: Number((w.meanTps || 0).toFixed(1)),
        elapsedS: Number((w.elapsedS || 0).toFixed(1)),
        hasVision: w.hasVision,
        startedAt: w.startedAt,
        readyAt: w.readyAt,
        lastError: w.lastError,
        vramExpertsInfo: w.vramExpertsInfo,
        hotPrefixHash: w.hotPrefixHash,
        hotPrefixTokens: w.hotPrefixTokens,
        completedRequests: w.completedRequests || 0,
      };
    });
  }

  getLogsSnapshot() {
    return this.logs;
  }
}

module.exports = { StrataManager };
