const assert = require('assert');
const http = require('http');
const { EventEmitter } = require('events');
const { SmartRouter, analyzePayload } = require('../server/smartRouter');
const { Telemetry } = require('../server/telemetry');

function createMockStrataServer(workerId, behavior) {
  let active = 0;
  let maxConcurrent = 0;
  let served = 0;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      let parsed = {};
      try { parsed = JSON.parse(bodyStr); } catch {}

      if (req.url === '/v1/messages/count_tokens') {
        const out = JSON.stringify({ input_tokens: Math.ceil(bodyStr.length / 4) });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(out) });
        res.end(out);
        return;
      }

      active += 1;
      maxConcurrent = Math.max(maxConcurrent, active);
      served += 1;

      const delayMs = behavior.getDelay ? behavior.getDelay(parsed, req) : 80;
      const secretEcho = (() => {
        const txt = JSON.stringify(parsed);
        const m = txt.match(/(ALPHA-\d+|BETA-\d+|TASK-[A-Z0-9-]+)/);
        return m ? m[1] : 'OK';
      })();

      setTimeout(() => {
        active -= 1;
        if (req.url.startsWith('/v1/messages')) {
          const out = JSON.stringify({
            id: `msg_${workerId}_${served}`,
            type: 'message',
            role: 'assistant',
            content: [{ type: 'text', text: `${workerId}:${secretEcho}` }],
            usage: { input_tokens: 1, cache_creation_input_tokens: 49, cache_read_input_tokens: 150, output_tokens: 12 },
          });
          res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(out) });
          res.end(out);
          return;
        }

        if (parsed.stream) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          const c1 = JSON.stringify({ choices: [{ delta: { content: `${workerId}:` } }] });
          const c2 = JSON.stringify({ choices: [{ delta: { content: secretEcho } }] });
          const c3 = JSON.stringify({
            choices: [{ delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 200, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 100 } },
            timings: { prompt_ms: 45, predicted_ms: 190, predicted_per_second: 105.3, prompt_per_second: 2222, cache_n: 100 },
          });
          res.write(`data: ${c1}\n\ndata: ${c2}\n\ndata: ${c3}\n\ndata: [DONE]\n\n`);
          res.end();
        } else {
          const out = JSON.stringify({
            id: `chat_${workerId}_${served}`,
            choices: [{ message: { role: 'assistant', content: `${workerId}:${secretEcho}` }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 200, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 0 } },
            timings: { prompt_ms: 40, predicted_ms: 180, predicted_per_second: 111.1, cache_n: 0 },
          });
          res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(out) });
          res.end(out);
        }
      }, delayMs);
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        port: server.address().port,
        getStats: () => ({ served, maxConcurrent }),
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function sendReq(port, method, path, headers, body) {
  return new Promise((resolve, reject) => {
    const buf = body ? Buffer.from(JSON.stringify(body)) : null;
    const h = { ...headers };
    if (buf) {
      h['Content-Type'] = 'application/json';
      h['Content-Length'] = buf.length;
    }
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (buf) req.write(buf);
    req.end();
  });
}

async function runTests() {
  let delayMap = { gpu0: 80, gpu1: 80 };
  const m0 = await createMockStrataServer('gpu0', {
    getDelay: (parsed) => {
      const txt = JSON.stringify(parsed);
      if (txt.includes('SLOW-JOB')) return 900;
      return delayMap.gpu0;
    },
  });
  const m1 = await createMockStrataServer('gpu1', {
    getDelay: (parsed) => {
      const txt = JSON.stringify(parsed);
      if (txt.includes('SLOW-JOB')) return 900;
      return delayMap.gpu1;
    },
  });

  const cfg = {
    routerHost: '127.0.0.1',
    routerPort: 19280,
    adminPort: 19289,
    apiKey: 'sk-test-unit-key',
    requireApiKey: true,
    modelId: 'nemochonk-ultra',
    modelAliases: ['mistral-5-nano'],
    stickyTtlMinutes: 30,
    spilloverWhenBusy: true,
    workers: [
      { id: 'gpu0', name: 'GPU 0', gpu: 0, port: m0.port, ctx: 524288, ramGib: 33, visionMode: 'cpu', dmtp5: true, enabled: true },
      { id: 'gpu1', name: 'GPU 1', gpu: 1, port: m1.port, ctx: 262144, ramGib: 30, visionMode: 'cpu', dmtp5: true, enabled: true },
    ],
  };

  class MockManager extends EventEmitter {
    constructor() {
      super();
      this.workers = new Map(
        cfg.workers.map((w) => [
          w.id,
          {
            id: w.id,
            cfg: w,
            status: 'ready',
            loaded: true,
            busy: false,
            inFlight: 0,
            liveTps: 0,
            reportedCtx: w.ctx,
            hasVision: true,
            hotPrefixHash: null,
            hotPrefixTokens: 0,
            lastFinishedAt: 0,
            completedRequests: 0,
          },
        ])
      );
    }
    log() {}
    syncWorkersFromConfig() {}
    getWorkersSnapshot() {
      return Array.from(this.workers.values()).map((w) => ({
        id: w.id,
        gpu: w.cfg.gpu,
        port: w.cfg.port,
        ctx: w.cfg.ctx,
        reportedCtx: w.reportedCtx,
        enabled: w.cfg.enabled,
        status: w.status,
        loaded: w.loaded,
        inFlight: w.inFlight,
        liveTps: w.liveTps,
        hasVision: w.hasVision,
        hotPrefixHash: w.hotPrefixHash,
      }));
    }
  }

  const mgr = new MockManager();
  const telemetry = new Telemetry();
  telemetry.resetStats(false);
  const router = new SmartRouter({
    getConfig: () => cfg,
    saveConfig: () => cfg,
    strataManager: mgr,
    telemetry,
    getFullState: () => ({ config: cfg, workers: mgr.getWorkersSnapshot(), telemetry: telemetry.getSummary() }),
  });
  await router.start();
  const auth = { Authorization: `Bearer ${cfg.apiKey}` };
  let passed = 0;

  try {
    // 1. Long boilerplate prefix divergence test (>4,000 identical chars before task differs!)
    const boilerplate = 'SYSTEM_BOILERPLATE_'.repeat(250); // 4,750 chars identical
    const a1 = analyzePayload({
      messages: [
        { role: 'system', content: boilerplate },
        { role: 'user', content: boilerplate + 'TASK-ALPHA-101' },
      ],
    }, {});
    const a2 = analyzePayload({
      messages: [
        { role: 'system', content: boilerplate },
        { role: 'user', content: boilerplate + 'TASK-BETA-202' },
      ],
    }, {});
    assert.notStrictEqual(a1.prefixHash, a2.prefixHash, 'Divergent tasks after 4.7k boilerplate must hash distinctly!');
    console.log('PASS [1] Full-prefix hashing differentiates long shared-boilerplate contexts');
    passed++;

    // 2. Concurrent distinct contexts -> served in parallel on GPU 0 + GPU 1 with ZERO cross-talk!
    const [rA, rB] = await Promise.all([
      sendReq(cfg.routerPort, 'POST', '/v1/chat/completions', auth, {
        model: 'mistral-5-nano',
        stream: true,
        messages: [
          { role: 'system', content: boilerplate },
          { role: 'user', content: boilerplate + 'ALPHA-991' },
        ],
      }),
      sendReq(cfg.routerPort, 'POST', '/v1/chat/completions', auth, {
        model: 'mistral-5-nano',
        stream: true,
        messages: [
          { role: 'system', content: boilerplate },
          { role: 'user', content: boilerplate + 'BETA-442' },
        ],
      }),
    ]);
    assert.strictEqual(rA.status, 200);
    assert.strictEqual(rB.status, 200);
    assert.notStrictEqual(rA.headers['x-strata-worker'], rB.headers['x-strata-worker'], 'Two concurrent distinct contexts must split across both GPUs');
    assert(rA.body.includes('ALPHA-991') && !rA.body.includes('BETA-442'), 'Context A isolated');
    assert(rB.body.includes('BETA-442') && !rB.body.includes('ALPHA-991'), 'Context B isolated');
    console.log('PASS [2] Concurrent distinct contexts split across GPU 0 & GPU 1 with strict isolation');
    passed++;

    // 3. Work-conserving queue: 1 slow 900ms job on one GPU + 6 fast 70ms jobs -> fast GPU drains while slow GPU busy!
    delayMap = { gpu0: 70, gpu1: 70 };
    const tQueueStart = Date.now();
    const slowP = sendReq(cfg.routerPort, 'POST', '/v1/chat/completions', auth, {
      model: 'nemochonk-ultra',
      messages: [{ role: 'user', content: 'SLOW-JOB TASK-SLOW-1' }],
    });
    await new Promise((r) => setTimeout(r, 25)); // ensure slow job claims one GPU
    const fastBatch = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        sendReq(cfg.routerPort, 'POST', '/v1/chat/completions', auth, {
          model: 'nemochonk-ultra',
          messages: [{ role: 'user', content: `FAST-BATCH TASK-F${i}` }],
        })
      )
    );
    const slowRes = await slowP;
    const queueElapsed = Date.now() - tQueueStart;
    assert.strictEqual(slowRes.status, 200);
    assert(fastBatch.every((r) => r.status === 200));
    const slowWorker = slowRes.headers['x-strata-worker'];
    const fastOnOtherGpu = fastBatch.filter((r) => r.headers['x-strata-worker'] !== slowWorker).length;
    assert(fastOnOtherGpu >= 5, `Expected fast GPU to drain >=5 of 6 jobs without head-of-line blocking, got ${fastOnOtherGpu}`);
    assert.strictEqual(m0.getStats().maxConcurrent, 1, 'GPU 0 never oversubscribed (>1 concurrent)');
    assert.strictEqual(m1.getStats().maxConcurrent, 1, 'GPU 1 never oversubscribed (>1 concurrent)');
    console.log(`PASS [3] Work-conserving queue avoided HOL blocking (${fastOnOtherGpu}/6 drained on fast GPU in ${queueElapsed}ms, maxConcurrent=1/GPU)`);
    passed++;

    // 4. Lightweight count_tokens bypasses busy GPUs immediately!
    const busy1 = sendReq(cfg.routerPort, 'POST', '/v1/chat/completions', auth, {
      model: 'nemochonk-ultra',
      messages: [{ role: 'user', content: 'SLOW-JOB TASK-B1' }],
    });
    const busy2 = sendReq(cfg.routerPort, 'POST', '/v1/chat/completions', auth, {
      model: 'nemochonk-ultra',
      messages: [{ role: 'user', content: 'SLOW-JOB TASK-B2' }],
    });
    await new Promise((r) => setTimeout(r, 30));
    const tCt = Date.now();
    const ctRes = await sendReq(cfg.routerPort, 'POST', '/v1/messages/count_tokens', { 'x-api-key': cfg.apiKey }, {
      model: 'nemochonk-ultra',
      messages: [{ role: 'user', content: 'Count my tokens while both GPUs are busy!' }],
    });
    const ctMs = Date.now() - tCt;
    assert.strictEqual(ctRes.status, 200);
    assert(ctMs < 250, `count_tokens should bypass GPU queue (<250ms), took ${ctMs}ms`);
    await Promise.all([busy1, busy2]);
    console.log(`PASS [4] /v1/messages/count_tokens bypassed busy GPUs in ${ctMs}ms`);
    passed++;

    // 5. Client abort while waiting in queue -> immediately evicted without touching GPU
    const b3 = sendReq(cfg.routerPort, 'POST', '/v1/chat/completions', auth, {
      model: 'nemochonk-ultra',
      messages: [{ role: 'user', content: 'SLOW-JOB TASK-C1' }],
    });
    const b4 = sendReq(cfg.routerPort, 'POST', '/v1/chat/completions', auth, {
      model: 'nemochonk-ultra',
      messages: [{ role: 'user', content: 'SLOW-JOB TASK-C2' }],
    });
    await new Promise((r) => setTimeout(r, 30));
    const servedBeforeAbort = m0.getStats().served + m1.getStats().served;
    await new Promise((resolve) => {
      const body = Buffer.from(JSON.stringify({ model: 'nemochonk-ultra', messages: [{ role: 'user', content: 'ABORT-ME' }] }));
      const req = http.request({
        host: '127.0.0.1',
        port: cfg.routerPort,
        method: 'POST',
        path: '/v1/chat/completions',
        headers: { ...auth, 'Content-Type': 'application/json', 'Content-Length': body.length },
      });
      req.on('error', () => resolve());
      req.write(body);
      req.end();
      setTimeout(() => {
        assert.strictEqual(router.pendingQueue.length, 1, 'Aborted request should be in queue before destroy');
        req.destroy();
        const waitStart = Date.now();
        const poll = () => {
          if (router.pendingQueue.length === 0 || Date.now() - waitStart > 500) return resolve();
          setTimeout(poll, 10);
        };
        poll();
      }, 60);
    });
    assert.strictEqual(router.pendingQueue.length, 0, 'Queue must evict aborted request immediately');
    await Promise.all([b3, b4]);
    assert.strictEqual(m0.getStats().served + m1.getStats().served, servedBeforeAbort, 'Aborted queued request must NEVER reach GPU');
    console.log('PASS [5] Queued client abort evicted immediately with zero wasted GPU compute');
    passed++;

    // 6. Asymmetric Context Overflow (>262K tokens routes exclusively to 512K GPU 0)
    const hugePrompt = 'X'.repeat(950000); // ~279K estimated tokens > 262K!
    const overflowRes = await sendReq(cfg.routerPort, 'POST', '/v1/chat/completions', auth, {
      model: 'nemochonk-ultra',
      messages: [{ role: 'user', content: hugePrompt + ' TASK-HUGE' }],
    });
    assert.strictEqual(overflowRes.status, 200);
    assert.strictEqual(overflowRes.headers['x-strata-worker'], 'gpu0', 'Huge >262K prompt must route to 512K gpu0');
    assert.strictEqual(overflowRes.headers['x-strata-route'], 'ctx-overflow');
    console.log('PASS [6] Context-overflow (>262K) routed exclusively to 512K GPU 0');
    passed++;

    // 7. KV Cache Protection: gpu0 holds fresh large hot session (279K tok); new small session goes to gpu1!
    const protectRes = await sendReq(cfg.routerPort, 'POST', '/v1/chat/completions', auth, {
      model: 'nemochonk-ultra',
      messages: [{ role: 'user', content: 'Small brand new unrelated session TASK-PROTECT' }],
    });
    assert.strictEqual(protectRes.status, 200);
    assert.strictEqual(protectRes.headers['x-strata-worker'], 'gpu1', 'New unrelated request must route to gpu1 to protect gpu0 large hot KV');
    console.log('PASS [7] KV protection preserved large hot session on GPU 0 and placed new session on GPU 1');
    passed++;

    // 8. Anthropic /v1/messages split usage accounting (1 + 49 + 150 = 200 prompt tokens, 150 cached!)
    telemetry.resetStats(false);
    const anthRes = await sendReq(cfg.routerPort, 'POST', '/v1/messages', { 'x-api-key': cfg.apiKey, 'anthropic-version': '2023-06-01' }, {
      model: 'nemochonk-ultra',
      messages: [{ role: 'user', content: 'Anthropic usage test TASK-ANTH' }],
    });
    assert.strictEqual(anthRes.status, 200);
    const sumAnth = telemetry.getSummary();
    assert.strictEqual(sumAnth.totalPromptTokens, 200, `Expected 200 prompt tokens, got ${sumAnth.totalPromptTokens}`);
    assert.strictEqual(sumAnth.totalCachedTokens, 150, `Expected 150 cached tokens, got ${sumAnth.totalCachedTokens}`);
    assert.strictEqual(sumAnth.cacheHitRatePct, 75, `Expected 75% cache hit rate, got ${sumAnth.cacheHitRatePct}`);
    console.log('PASS [8] Anthropic split usage tokens & cache hit % accounted accurately (75%)');
    passed++;

    // 9. Fair balanced distribution across 20 independent requests!
    telemetry.resetStats(false);
    mgr.workers.get('gpu0').completedRequests = 0;
    mgr.workers.get('gpu1').completedRequests = 0;
    mgr.workers.get('gpu0').hotPrefixTokens = 0;
    mgr.workers.get('gpu1').hotPrefixTokens = 0;
    delayMap = { gpu0: 35, gpu1: 35 };
    const batch20 = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        sendReq(cfg.routerPort, 'POST', '/v1/chat/completions', auth, {
          model: 'nemochonk-ultra',
          stream: i % 2 === 0,
          messages: [{ role: 'user', content: `Balanced load request #${i} TASK-BAL-${i}` }],
        })
      )
    );
    assert(batch20.every((r) => r.status === 200));
    const dist = telemetry.getSummary().perWorker;
    const g0n = dist.gpu0?.requests || 0;
    const g1n = dist.gpu1?.requests || 0;
    assert(g0n >= 8 && g1n >= 8, `Expected balanced 20-req split (each >=8), got gpu0=${g0n}, gpu1=${g1n}`);
    console.log(`PASS [9] 20-request concurrent burst evenly balanced: GPU 0=${g0n} (${dist.gpu0.sharePct}%), GPU 1=${g1n} (${dist.gpu1.sharePct}%)`);
    passed++;

    // 10. Automatic Failover when GPU 0 dies mid-flight (before headers)
    await m0.close();
    const failRes = await sendReq(cfg.routerPort, 'POST', '/v1/chat/completions', auth, {
      model: 'nemochonk-ultra',
      messages: [{ role: 'user', content: 'Failover rescue TASK-FAILOVER' }],
    });
    assert.strictEqual(failRes.status, 200, 'Failover request must succeed with 200');
    assert.strictEqual(failRes.headers['x-strata-worker'], 'gpu1');
    console.log(`PASS [10] Automatic failover succeeded cleanly on gpu1 (route=${failRes.headers['x-strata-route']})`);
    passed++;

    console.log(`\nALL ${passed}/10 ROUTER & QUEUE UNIT TESTS PASSED!`);
  } finally {
    await router.stop();
    await m0.close().catch(() => {});
    await m1.close().catch(() => {});
  }
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
