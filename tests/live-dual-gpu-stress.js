const assert = require('assert');
const http = require('http');
const { execSync } = require('child_process');
const { defaultConfig } = require('../server/config');
const { StrataManager } = require('../server/strataManager');
const { Telemetry } = require('../server/telemetry');
const { SmartRouter } = require('../server/smartRouter');

function makeRedPngBase64() {
  return execSync(
    'python3 -c "import io,base64; from PIL import Image; b=io.BytesIO(); Image.new(\'RGB\',(224,224),(235,30,30)).save(b,\'PNG\'); print(base64.b64encode(b.getvalue()).decode())"'
  )
    .toString()
    .trim();
}

function req(port, method, path, headers = {}, body = null, timeoutMs = 240000) {
  return new Promise((resolve, reject) => {
    const buf = body ? Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) : null;
    const h = { ...headers };
    if (buf) {
      h['Content-Type'] = 'application/json';
      h['Content-Length'] = buf.length;
    }
    const t0 = Date.now();
    const r = http.request({ host: '127.0.0.1', port, method, path, headers: h, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () =>
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
          elapsedMs: Date.now() - t0,
        })
      );
    });
    r.on('error', reject);
    r.on('timeout', () => r.destroy(new Error(`Timeout after ${timeoutMs}ms`)));
    if (buf) r.write(buf);
    r.end();
  });
}

function extractResponse(resp) {
  let content = '';
  let reasoning = '';
  if (!resp || !resp.body) return { content, reasoning, combined: '' };
  if (resp.headers['content-type'] && resp.headers['content-type'].includes('text/event-stream')) {
    for (const line of resp.body.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const p = line.slice(5).trim();
      if (!p || p === '[DONE]') continue;
      try {
        const obj = JSON.parse(p);
        const d = obj.choices?.[0]?.delta;
        if (d?.content) content += d.content;
        if (d?.reasoning_content) reasoning += d.reasoning_content;
        if (obj.type === 'content_block_delta' && obj.delta?.text) content += obj.delta.text;
        if (obj.type === 'content_block_delta' && obj.delta?.thinking) reasoning += obj.delta.thinking;
      } catch {}
    }
    return { content, reasoning, combined: `${reasoning}\n${content}`.trim() };
  }
  try {
    const obj = JSON.parse(resp.body);
    if (obj.choices?.[0]?.message) {
      content = obj.choices[0].message.content || '';
      reasoning = obj.choices[0].message.reasoning_content || '';
    } else if (Array.isArray(obj.content)) {
      content = obj.content.filter((c) => c.type === 'text').map((c) => c.text || '').join('');
      reasoning = obj.content.filter((c) => c.type === 'thinking').map((c) => c.thinking || '').join('');
    }
  } catch {
    content = resp.body;
  }
  return { content, reasoning, combined: `${reasoning}\n${content}`.trim() };
}

async function main() {
  const RED_PNG_B64 = makeRedPngBase64();

  // Isolated test ports so we never clash with any running desktop window
  const cfg = defaultConfig();
  cfg.routerPort = 8091;
  cfg.adminPort = 19190;
  cfg.workers[0].port = 19191;
  cfg.workers[1].port = 19192;

  const strataManager = new StrataManager(() => cfg);
  const telemetry = new Telemetry();
  telemetry.resetStats(false);
  const router = new SmartRouter({
    getConfig: () => cfg,
    saveConfig: () => cfg,
    strataManager,
    telemetry,
    getFullState: () => ({
      config: cfg,
      workers: strataManager.getWorkersSnapshot(),
      telemetry: telemetry.getSummary(),
    }),
  });

  await router.start();
  strataManager.startHealthPolling();
  telemetry.startPolling(() => strataManager.getLiveTpsMap());

  const auth = { Authorization: `Bearer ${cfg.apiKey}` };
  const results = [];
  const record = (name, ok, detail) => {
    results.push({ name, ok, detail });
    console.log(`${ok ? 'PASS' : 'FAIL'} [${name}] ${detail}`);
  };

  try {
    console.log('=== Booting 2x GPU Strata (2x 262K, 26G pinned + 2G conv-cache, CPU Vision, DMTP5) ===');
    const tBoot = Date.now();
    await strataManager.startAll();
    const ok0 = await strataManager.waitForWorkerReady('gpu0', 150000);
    const ok1 = await strataManager.waitForWorkerReady('gpu1', 150000);
    assert(ok0 && ok1, `Both GPUs must reach READY (gpu0=${ok0}, gpu1=${ok1})`);
    record('Dual-GPU Boot', true, `gpu0 & gpu1 READY in ${((Date.now() - tBoot) / 1000).toFixed(1)}s`);

    // 1. Strict Dual-Context Isolation (Concurrent, 2 totally different secrets & domains)
    console.log('\n=== Test 1: Concurrent Dual-Context Isolation ===');
    const [isoA, isoB] = await Promise.all([
      req(cfg.routerPort, 'POST', '/v1/chat/completions', auth, {
        model: 'nemochonk-ultra',
        stream: true,
        temperature: 0.0,
        max_tokens: 384,
        messages: [
          { role: 'system', content: 'You are Agent A. Secret codename: ORBIT-7731. Be ultra-brief.' },
          { role: 'user', content: 'Output ONLY: ORBIT-7731 and a 1-line Python lambda for x*x.' },
        ],
      }),
      req(cfg.routerPort, 'POST', '/v1/chat/completions', auth, {
        model: 'nemochonk-ultra',
        stream: true,
        temperature: 0.0,
        max_tokens: 384,
        messages: [
          { role: 'system', content: 'You are Agent B. Secret codename: NEBULA-4482. Be ultra-brief.' },
          { role: 'user', content: 'Output ONLY: NEBULA-4482 and a 1-line SQL COUNT(*) from orders.' },
        ],
      }),
    ]);
    const outA = extractResponse(isoA);
    const outB = extractResponse(isoB);
    const isoOk =
      isoA.status === 200 &&
      isoB.status === 200 &&
      isoA.headers['x-strata-worker'] !== isoB.headers['x-strata-worker'] &&
      outA.content.includes('ORBIT-7731') &&
      !outA.combined.includes('NEBULA-4482') &&
      outB.content.includes('NEBULA-4482') &&
      !outB.combined.includes('ORBIT-7731');
    record(
      'Dual-Context Isolation',
      isoOk,
      `A->${isoA.headers['x-strata-worker']} (${isoA.elapsedMs}ms), B->${isoB.headers['x-strata-worker']} (${isoB.elapsedMs}ms), isolated=${isoOk}`
    );

    // 2. Identical 4,000-char boilerplate prefix + divergent tasks at the end
    console.log('\n=== Test 2: Shared 4K Boilerplate + Divergent Tasks ===');
    const sharedEnv = '<environment_context>\n' + 'Workspace rule: keep answers terse and exact.\n'.repeat(85) + '</environment_context>\n';
    const [bp1, bp2] = await Promise.all([
      req(cfg.routerPort, 'POST', '/v1/chat/completions', auth, {
        model: 'mistral-5-nano',
        stream: true,
        temperature: 0.0,
        max_tokens: 256,
        messages: [
          { role: 'system', content: sharedEnv },
          { role: 'user', content: sharedEnv + 'Task: reply with the exact token KESTREL-11 only.' },
        ],
      }),
      req(cfg.routerPort, 'POST', '/v1/chat/completions', auth, {
        model: 'mistral-5-nano',
        stream: true,
        temperature: 0.0,
        max_tokens: 256,
        messages: [
          { role: 'system', content: sharedEnv },
          { role: 'user', content: sharedEnv + 'Task: reply with the exact token FALCON-99 only.' },
        ],
      }),
    ]);
    const bpOk =
      bp1.status === 200 &&
      bp2.status === 200 &&
      bp1.headers['x-strata-prefix'] !== bp2.headers['x-strata-prefix'] &&
      bp1.headers['x-strata-worker'] !== bp2.headers['x-strata-worker'] &&
      extractResponse(bp1).content.includes('KESTREL-11') &&
      extractResponse(bp2).content.includes('FALCON-99');
    record(
      'Shared-Boilerplate Split',
      bpOk,
      `p1=${bp1.headers['x-strata-prefix']}@${bp1.headers['x-strata-worker']} (${bp1.elapsedMs}ms), p2=${bp2.headers['x-strata-prefix']}@${bp2.headers['x-strata-worker']} (${bp2.elapsedMs}ms)`
    );

    // 3. Large ~10K-token Multi-Turn KV Prefix Reuse + KV Protection on the other GPU!
    console.log('\n=== Test 3: ~10K-Token Prefix Cache Reuse + KV Protection ===');
    const bigRepoCtx = Array.from(
      { length: 240 },
      (_, i) =>
        `// file: src/module_${i}.ts\nexport function computeMetric${i}(a: number, b: number): number { return (a * ${i + 3} + b) % 9973; }\n`
    ).join('\n');
    const sysBig = 'You are a senior TypeScript auditor. Answer in one short sentence without long reasoning.';
    const u0Big = `Repository snapshot:\n${bigRepoCtx}\nQuestion 1: What modulo constant is used across all computeMetric functions?`;

    const bigT1 = await req(cfg.routerPort, 'POST', '/v1/chat/completions', auth, {
      model: 'nemochonk-ultra',
      stream: true,
      temperature: 0.0,
      max_tokens: 256,
      messages: [
        { role: 'system', content: sysBig },
        { role: 'user', content: u0Big },
      ],
    });
    const bigGpu = bigT1.headers['x-strata-worker'];
    const bigT1Txt = extractResponse(bigT1).content || 'The modulo constant is 9973.';

    const smallUnrelated = await req(cfg.routerPort, 'POST', '/v1/chat/completions', auth, {
      model: 'nemochonk-ultra',
      stream: true,
      temperature: 0.0,
      max_tokens: 128,
      messages: [{ role: 'user', content: 'What is 17 * 3? Reply with the number only.' }],
    });
    const smallGpu = smallUnrelated.headers['x-strata-worker'];

    const bigT2 = await req(cfg.routerPort, 'POST', '/v1/chat/completions', auth, {
      model: 'nemochonk-ultra',
      stream: true,
      temperature: 0.0,
      max_tokens: 256,
      messages: [
        { role: 'system', content: sysBig },
        { role: 'user', content: u0Big },
        { role: 'assistant', content: bigT1Txt },
        { role: 'user', content: 'Question 2: What is the highest module index in the snapshot?' },
      ],
    });
    const recentAfterBig = telemetry.getSummary().recentRequests;
    const t2Metrics = recentAfterBig.find((r) => r.workerId === bigGpu && r.routeReason === 'prefix-sticky');
    const kvOk =
      bigT1.status === 200 &&
      smallUnrelated.status === 200 &&
      bigT2.status === 200 &&
      smallGpu !== bigGpu &&
      bigT2.headers['x-strata-worker'] === bigGpu &&
      bigT2.headers['x-strata-route'] === 'prefix-sticky' &&
      (t2Metrics?.cachedTokens || 0) > 6000;
    record(
      '10K KV Reuse + Protection',
      kvOk,
      `bigT1@${bigGpu} (${bigT1.elapsedMs}ms), unrelated@${smallGpu} (protected!), bigT2@${bigT2.headers['x-strata-worker']} cached=${t2Metrics?.cachedTokens || 0}/${t2Metrics?.promptTokens || 0} tok (${bigT2.elapsedMs}ms)`
    );

    // 4. Token Length Variants (Tiny non-stream + Medium-prompt Longer-output stream)
    console.log('\n=== Test 4: Token Variants (Short / Medium / Long Output) ===');
    const medCtx = 'Log entry: service=payments status=200 latency_ms=14 region=ap-southeast-1\n'.repeat(100);
    const [vShort, vLong] = await Promise.all([
      req(cfg.routerPort, 'POST', '/v1/chat/completions', auth, {
        model: 'nemochonk-ultra',
        stream: false,
        temperature: 0.0,
        max_tokens: 128,
        messages: [{ role: 'user', content: 'Reply with ONLY the word PONG.' }],
      }),
      req(cfg.routerPort, 'POST', '/v1/chat/completions', auth, {
        model: 'nemochonk-ultra',
        stream: true,
        temperature: 0.2,
        max_tokens: 1800,
        messages: [
          { role: 'system', content: 'You are a concise SRE. Keep thinking to 1 sentence and output code directly.' },
          { role: 'user', content: `${medCtx}\nWrite a 12-line Python log parser class with type annotations.` },
        ],
      }),
    ]);
    const longOut = extractResponse(vLong);
    const varOk = vShort.status === 200 && vLong.status === 200 && longOut.content.length > 80;
    record(
      'Token Variants',
      varOk,
      `short@${vShort.headers['x-strata-worker']} (${vShort.elapsedMs}ms), long@${vLong.headers['x-strata-worker']} (${vLong.elapsedMs}ms, content=${longOut.content.length} chars, reasoning=${longOut.reasoning.length} chars)`
    );

    // 5. Concurrent CPU Vision (224x224 PNG) + Anthropic /v1/messages + count_tokens
    console.log('\n=== Test 5: Concurrent CPU Vision + Anthropic /v1/messages + count_tokens ===');
    const [visRes, anthRes, ctRes] = await Promise.all([
      req(cfg.routerPort, 'POST', '/v1/chat/completions', auth, {
        model: 'nemochonk-ultra',
        stream: false,
        temperature: 0.0,
        max_tokens: 256,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'What single color fills this image? Reply with one word only.' },
              { type: 'image_url', image_url: { url: `data:image/png;base64,${RED_PNG_B64}` } },
            ],
          },
        ],
      }),
      req(cfg.routerPort, 'POST', '/v1/messages', { 'x-api-key': cfg.apiKey, 'anthropic-version': '2023-06-01' }, {
        model: 'nemochonk-ultra',
        max_tokens: 192,
        messages: [{ role: 'user', content: 'What is the capital of Japan? Reply in one word.' }],
      }),
      req(cfg.routerPort, 'POST', '/v1/messages/count_tokens', { 'x-api-key': cfg.apiKey, 'anthropic-version': '2023-06-01' }, {
        model: 'nemochonk-ultra',
        messages: [{ role: 'user', content: 'Count tokens in this sentence please.' }],
      }),
    ]);
    const visTxt = extractResponse(visRes).content.toLowerCase();
    const anthTxt = extractResponse(anthRes).content.toLowerCase();
    const mixedOk =
      visRes.status === 200 &&
      anthRes.status === 200 &&
      ctRes.status === 200 &&
      visTxt.includes('red') &&
      anthTxt.includes('tokyo');
    record(
      'Vision + Anthropic + Count',
      mixedOk,
      `vision@${visRes.headers['x-strata-worker']}="${visTxt.trim().slice(0, 32)}" (${visRes.elapsedMs}ms) | anthropic@${anthRes.headers['x-strata-worker']}="${anthTxt.trim().slice(0, 32)}" (${anthRes.elapsedMs}ms) | count_tokens=${ctRes.status} (${ctRes.elapsedMs}ms)`
    );

    // 6. Multi-Agent Bloat Stress Test: 6 parallel coding agents × 3 multi-turn steps + 6 one-shot bursts = 24 requests!
    console.log('\n=== Test 6: Multi-Agent Bloat Wave (6 Parallel Agents × 3 Turns + 6 Burst = 24 Requests, Zero Drops) ===');
    const tBloat = Date.now();
    const runAgent = async (agentIdx) => {
      const secret = `AGENT-${agentIdx}-SECRET-${100 + agentIdx}`;
      const sys = `You are coding agent #${agentIdx}. Your secret ID is ${secret}. Always include ${secret} in every reply and be ultra-concise.`;
      const msgs = [
        { role: 'system', content: sys },
        { role: 'user', content: `Turn 1: repeat your secret ID ${secret} and name 1 data structure.` },
      ];
      const turnResults = [];
      for (let turn = 1; turn <= 3; turn++) {
        const r = await req(cfg.routerPort, 'POST', '/v1/chat/completions', auth, {
          model: 'nemochonk-ultra',
          stream: true,
          temperature: 0.0,
          max_tokens: 220,
          messages: msgs,
        });
        const out = extractResponse(r);
        turnResults.push({
          agentIdx,
          turn,
          status: r.status,
          worker: r.headers['x-strata-worker'],
          route: r.headers['x-strata-route'],
          queueMs: Number(r.headers['x-strata-queue-ms'] || 0),
          hasSecret: out.combined.includes(secret),
          elapsedMs: r.elapsedMs,
        });
        msgs.push({ role: 'assistant', content: out.content || `${secret} ok.` });
        msgs.push({ role: 'user', content: `Turn ${turn + 1}: repeat ${secret} and give 1 short tip.` });
      }
      return turnResults;
    };

    const oneShots = Array.from({ length: 6 }, (_, i) =>
      req(cfg.routerPort, 'POST', '/v1/chat/completions', auth, {
        model: 'nemochonk-ultra',
        stream: true,
        temperature: 0.0,
        max_tokens: 160,
        messages: [
          { role: 'system', content: `One-shot burst #${i} (${Date.now()})` },
          { role: 'user', content: `Reply with ONLY: BURST-${i}-OK` },
        ],
      }).then((r) => ({
        agentIdx: `burst-${i}`,
        turn: 1,
        status: r.status,
        worker: r.headers['x-strata-worker'],
        route: r.headers['x-strata-route'],
        queueMs: Number(r.headers['x-strata-queue-ms'] || 0),
        hasSecret: extractResponse(r).combined.includes(`BURST-${i}-OK`),
        elapsedMs: r.elapsedMs,
      }))
    );

    const [agentArrays, burstArray] = await Promise.all([
      Promise.all(Array.from({ length: 6 }, (_, i) => runAgent(i))),
      Promise.all(oneShots),
    ]);
    const allBloat = [...agentArrays.flat(), ...burstArray];
    const bloatMs = Date.now() - tBloat;
    const bloatOkCount = allBloat.filter((x) => x.status === 200).length;
    const bloatSecretOk = allBloat.filter((x) => x.hasSecret).length;
    const bloatG0 = allBloat.filter((x) => x.worker === 'gpu0').length;
    const bloatG1 = allBloat.filter((x) => x.worker === 'gpu1').length;
    const bloatQueued = allBloat.filter((x) => x.queueMs > 50).length;
    const bloatSticky = allBloat.filter((x) => x.route === 'prefix-sticky').length;
    const bloatPass =
      bloatOkCount === 24 &&
      bloatSecretOk >= 22 &&
      bloatG0 >= 7 &&
      bloatG1 >= 7 &&
      bloatQueued >= 8;
    record(
      'Multi-Agent Bloat (24 Reqs)',
      bloatPass,
      `${bloatOkCount}/24 served (0 drops) in ${(bloatMs / 1000).toFixed(1)}s | split gpu0=${bloatG0} / gpu1=${bloatG1} | queued=${bloatQueued} | sticky=${bloatSticky} | isolated=${bloatSecretOk}/24`
    );

    // 7. Live Queued Client Cancellation
    console.log('\n=== Test 7: Live Queued Client Cancellation ===');
    const q1 = req(cfg.routerPort, 'POST', '/v1/chat/completions', auth, {
      model: 'nemochonk-ultra', stream: true, max_tokens: 180,
      messages: [{ role: 'user', content: 'Write a 8-line Go HTTP handler.' }],
    });
    const q2 = req(cfg.routerPort, 'POST', '/v1/chat/completions', auth, {
      model: 'nemochonk-ultra', stream: true, max_tokens: 180,
      messages: [{ role: 'user', content: 'Write a 8-line Rust CLI parser.' }],
    });
    await new Promise((r) => setTimeout(r, 150));
    await new Promise((resolve) => {
      const body = Buffer.from(JSON.stringify({
        model: 'nemochonk-ultra', stream: true, max_tokens: 180,
        messages: [{ role: 'user', content: 'Cancel me while queued!' }],
      }));
      const r = http.request({
        host: '127.0.0.1', port: cfg.routerPort, method: 'POST', path: '/v1/chat/completions',
        headers: { ...auth, 'Content-Type': 'application/json', 'Content-Length': body.length },
      });
      r.on('error', () => resolve());
      r.write(body);
      r.end();
      setTimeout(() => { r.destroy(); setTimeout(resolve, 100); }, 120);
    });
    const [q1r, q2r] = await Promise.all([q1, q2]);
    const cancelOk = q1r.status === 200 && q2r.status === 200 && router.pendingQueue.length === 0;
    record('Queued Client Abort', cancelOk, `q1=${q1r.status}, q2=${q2r.status}, remainingQueue=${router.pendingQueue.length}`);

    // Final Telemetry & Hardware Audit
    const summary = telemetry.getSummary();
    console.log('\n=== LIVE HARDWARE & TELEMETRY AUDIT ===');
    console.log('NVIDIA-SMI:\n' + execSync('nvidia-smi --query-gpu=index,name,memory.used,memory.total,temperature.gpu,power.draw --format=csv,noheader').toString().trim());
    console.log('FREE -H:\n' + execSync('free -h').toString().trim());
    console.log('TELEMETRY:', JSON.stringify({
      totalRequests: summary.totalRequests,
      totalErrors: summary.totalErrors,
      avgDecodeTps: summary.avgDecodeTps,
      avgTtftMs: summary.avgTtftMs,
      p50TtftMs: summary.p50TtftMs,
      p95TtftMs: summary.p95TtftMs,
      cacheHitRatePct: summary.cacheHitRatePct,
      totalPromptTokens: summary.totalPromptTokens,
      totalCachedTokens: summary.totalCachedTokens,
      totalCompletionTokens: summary.totalCompletionTokens,
      routes: summary.routes,
      perWorker: Object.fromEntries(
        Object.entries(summary.perWorker).map(([k, v]) => [
          k,
          { reqs: v.requests, sharePct: v.sharePct, avgDecodeTps: v.avgDecodeTps, avgTtftMs: v.avgTtftMs, compTok: v.completionTokens },
        ])
      ),
    }, null, 2));

    const passedCount = results.filter((r) => r.ok).length;
    console.log(`\n=== SUMMARY: ${passedCount}/${results.length} LIVE DUAL-GPU TESTS PASSED ===`);
    if (passedCount !== results.length) process.exitCode = 1;
  } finally {
    console.log('\nShutting down live test workers cleanly...');
    strataManager.stopHealthPolling();
    telemetry.stopPolling();
    await strataManager.stopAll();
    await router.stop();
    const leftovers = execSync('pgrep -af strata-nemochonk || echo NONE').toString().trim();
    console.log('LEFTOVER STRATA PROCESSES:', leftovers);
  }
}

main().catch((err) => {
  console.error('LIVE STRESS SUITE ERROR:', err);
  process.exit(1);
});
