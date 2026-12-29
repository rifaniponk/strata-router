const { StrataRouterEngine } = require('./engine');

async function main() {
  const engine = new StrataRouterEngine();
  await engine.start();
  const st = engine.getFullState();
  console.log(`[strata-router] Smart Router: ${st.router.endpoint}`);
  console.log(`[strata-router] Admin API:    ${st.router.adminEndpoint}`);
  console.log(`[strata-router] API Key:      ${st.config.apiKey}`);

  if (process.argv.includes('--autostart')) {
    engine.strataManager.startAll().catch((err) => {
      console.error('[strata-router] Autostart failed:', err);
    });
  }

  let shuttingDown = false;
  const handleExit = async (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[strata-router] Received ${sig}, stopping workers...`);
    await engine.shutdown();
    process.exit(0);
  };

  process.on('SIGINT', () => handleExit('SIGINT'));
  process.on('SIGTERM', () => handleExit('SIGTERM'));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
