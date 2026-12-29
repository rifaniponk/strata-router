const { loadConfig, saveConfig, PRESETS, getModelAvailability } = require('./config');
const { StrataManager } = require('./strataManager');
const { Telemetry } = require('./telemetry');
const { SmartRouter } = require('./smartRouter');

class StrataRouterEngine {
  constructor() {
    this.config = loadConfig();
    this.strataManager = new StrataManager(() => this.config);
    this.telemetry = new Telemetry();
    this.router = new SmartRouter({
      getConfig: () => this.config,
      saveConfig: (next) => {
        this.config = saveConfig(next);
        return this.config;
      },
      strataManager: this.strataManager,
      telemetry: this.telemetry,
      getFullState: () => this.getFullState(),
    });

    const push = () => this.router.broadcastState();
    this.strataManager.on('update', push);
    this.strataManager.on('log', push);
    this.telemetry.on('update', push);
  }

  getFullState() {
    const workers = this.strataManager.getWorkersSnapshot();
    const telemetry = this.telemetry.getSummary();
    const aggregateLiveTps = Number(
      workers.reduce((sum, w) => sum + (w.liveTps || 0), 0).toFixed(1)
    );
    const readyCount = workers.filter((w) => w.loaded).length;
    const enabledCount = workers.filter((w) => w.enabled).length;

    return {
      ts: Date.now(),
      config: this.config,
      presets: Object.values(PRESETS),
      models: getModelAvailability(),
      router: {
        running: this.router.routerRunning,
        error: this.router.routerError,
        endpoint: `http://${this.config.routerHost}:${this.config.routerPort}`,
        adminEndpoint: `http://127.0.0.1:${this.router.actualAdminPort || this.config.adminPort}`,
        readyCount,
        enabledCount,
        startingAll: this.strataManager.startingAll,
        aggregateLiveTps,
      },
      workers,
      telemetry,
      logs: this.strataManager.getLogsSnapshot(),
    };
  }

  async start() {
    await this.router.start();
    this.strataManager.startHealthPolling();
    this.telemetry.startPolling(() => this.strataManager.getLiveTpsMap());
  }

  async shutdown() {
    this.strataManager.stopHealthPolling();
    this.telemetry.stopPolling();
    await this.strataManager.stopAll();
    await this.router.stop();
  }
}

module.exports = { StrataRouterEngine };
