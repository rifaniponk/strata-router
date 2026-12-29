const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const APP_ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(APP_ROOT, 'data');
const CONFIG_PATH = path.join(DATA_DIR, 'config.json');

const HOME_DIR = os.homedir();
const STRATA_ROOT = process.env.STRATA_ROOT || path.join(HOME_DIR, '.local', 'share', 'strata');
const STRATA_CONTROL_ROOT =
  process.env.STRATA_CONTROL_ROOT || path.join(STRATA_ROOT, 'components', 'control');
const STRATA_DATA_DIR = process.env.STRATA_DATA_DIR || path.join(HOME_DIR, 'Strata-data');

const NEMOCHONK_DIR = path.join(STRATA_DATA_DIR, 'models', 'nemochonk');
const QWEN4_DIR = path.join(STRATA_DATA_DIR, 'models', 'qwen4-35b-a3b');
const QWEN4_PACK_DIR = path.join(STRATA_DATA_DIR, 'packs', 'qwen4-35b-a3b-ud-q4_k_xl');

function detectQwen4VisionExe() {
  if (process.env.STRATA_QWEN4_VISION_EXE) return process.env.STRATA_QWEN4_VISION_EXE;
  const engineRoot = path.join(STRATA_ROOT, 'components', 'shapes', 'q4_lite', 'engine');
  try {
    if (fs.existsSync(engineRoot)) {
      const dirs = fs
        .readdirSync(engineRoot)
        .filter((d) => fs.existsSync(path.join(engineRoot, d, 'strata-vision')))
        .sort()
        .reverse();
      if (dirs.length > 0) {
        return path.join(engineRoot, dirs[0], 'strata-vision');
      }
    }
  } catch {
    // fallback below
  }
  return path.join(engineRoot, 'current', 'strata-vision');
}

const MODEL_FILES = {
  // Mistral 5 Nano (NemoChonk)
  model: path.join(NEMOCHONK_DIR, 'NemoChonk-Nano-95B-A7B-Ultra.strata'),
  compactModel: path.join(NEMOCHONK_DIR, 'NemoChonk-Nano-95B-A7B-Compact.strata'),
  vision: path.join(NEMOCHONK_DIR, 'NemoChonk-Nano-95B-A7B-Vision.strata'),
  dmtp5: path.join(NEMOCHONK_DIR, 'NemoChonk-Nano-95B-A7B-DMTP5.strata'),
  tokenizer: path.join(NEMOCHONK_DIR, 'tokenizer-serve'),

  // Qwen4-35B-A3B (q4-lite)
  qwen4Pack: QWEN4_PACK_DIR,
  qwen4Tokenizer: path.join(QWEN4_PACK_DIR, 'tokenizer'),
  qwen4Trunk: path.join(QWEN4_DIR, 'trunk40.gguf'),
  qwen4Ple: path.join(QWEN4_DIR, 'Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf'),
  qwen4Profile: path.join(QWEN4_DIR, 'expert-profile-40x256.bin'),
  qwen4Mmproj: path.join(QWEN4_DIR, 'mmproj-BF16.gguf'),
  qwen4Mtp: path.join(QWEN4_DIR, 'mtp-rt'),
  qwen4VisionExe: detectQwen4VisionExe(),
};

const MODEL_CATALOG = {
  'nemochonk-ultra': {
    kind: 'nemochonk-ultra',
    label: 'Mistral 5 Nano Ultra',
    shortLabel: 'Mistral 5 Ultra',
    strataModelName: 'nemochonk-ultra',
    aliases: ['nemochonk-ultra', 'mistral-5-nano', 'mistral-5-nano-ultra', 'nemochonk'],
    checkFile: MODEL_FILES.model,
    installHint: 'Install Mistral 5 Nano Ultra via Strata into ~/Strata-data/models/nemochonk/',
  },
  'nemochonk-compact': {
    kind: 'nemochonk-compact',
    label: 'Mistral 5 Nano Compact',
    shortLabel: 'Mistral 5 Compact',
    strataModelName: 'nemochonk-compact',
    aliases: ['nemochonk-compact', 'mistral-5-nano-compact', 'compact'],
    checkFile: MODEL_FILES.compactModel,
    installHint: 'Download Compact (~35.5 GiB) via Strata into ~/Strata-data/models/nemochonk/NemoChonk-Nano-95B-A7B-Compact.strata',
  },
  'qwen4-35b': {
    kind: 'qwen4-35b',
    label: 'Qwen4-35B-A3B (Q4_K_XL)',
    shortLabel: 'Qwen4 35B',
    strataModelName: 'qwen4-35b-a3b-ud-q4_k_xl',
    aliases: ['qwen4-35b-a3b-ud-q4_k_xl', 'qwen4-35b-a3b', 'qwen4-35b', 'qwen4'],
    checkFile: MODEL_FILES.qwen4Trunk,
    installHint: 'Install Qwen4-35B-A3B UD-Q4_K_XL via Strata into ~/Strata-data/models/qwen4-35b-a3b/',
  },
};

function getModelAvailability() {
  const out = {};
  for (const [k, info] of Object.entries(MODEL_CATALOG)) {
    out[k] = {
      ...info,
      installed: fs.existsSync(info.checkFile),
    };
  }
  return out;
}

const PRESETS = {
  hybrid_ultra_qwen4: {
    id: 'hybrid_ultra_qwen4',
    name: 'Ultra + Qwen4 Hybrid (0 Swap)',
    badge: 'Recommended',
    description: 'GPU 0 runs Mistral 5 Nano Ultra (262K) + GPU 1 runs Qwen4-35B-A3B (262K). Uses ~50 GiB RAM total with zero swap on 96 GB hosts.',
    estimatedRamGiB: 50.0,
    workers: [
      { id: 'gpu0', name: 'GPU 0 · Mistral 5 Ultra', gpu: 0, port: 19181, modelKind: 'nemochonk-ultra', ctx: 262144, ramGib: 38, convCacheMiB: 4096, visionMode: 'cpu', dmtp5: true, enabled: true },
      { id: 'gpu1', name: 'GPU 1 · Qwen4 35B', gpu: 1, port: 19182, modelKind: 'qwen4-35b', ctx: 262144, ramGib: 6, convCacheMiB: 0, visionMode: 'gpu', dmtp5: true, enabled: true },
    ],
  },
  compact_2x_262k: {
    id: 'compact_2x_262k',
    name: '2× Mistral 5 Compact 262K (0 Swap)',
    badge: 'Dual Mistral Fast',
    description: 'Two symmetric Mistral 5 Nano Compact workers (30.7 GiB experts each, >52% in VRAM per 24 GiB GPU, ~61 GiB RAM total).',
    estimatedRamGiB: 61.4,
    workers: [
      { id: 'gpu0', name: 'GPU 0 · Mistral 5 Compact', gpu: 0, port: 19181, modelKind: 'nemochonk-compact', ctx: 262144, ramGib: 26, convCacheMiB: 2048, visionMode: 'cpu', dmtp5: true, enabled: true },
      { id: 'gpu1', name: 'GPU 1 · Mistral 5 Compact', gpu: 1, port: 19182, modelKind: 'nemochonk-compact', ctx: 262144, ramGib: 26, convCacheMiB: 2048, visionMode: 'cpu', dmtp5: true, enabled: true },
    ],
  },
  solo_ultra_262k: {
    id: 'solo_ultra_262k',
    name: '1× Mistral 5 Ultra Solo (0 Swap)',
    badge: 'Max Solo Speed',
    description: 'Single GPU running Mistral 5 Nano Ultra at full speed (~46 GiB RAM, zero swap). GPU 1 stays idle.',
    estimatedRamGiB: 46.0,
    workers: [
      { id: 'gpu0', name: 'GPU 0 · Mistral 5 Ultra', gpu: 0, port: 19181, modelKind: 'nemochonk-ultra', ctx: 262144, ramGib: 40, convCacheMiB: 6144, visionMode: 'cpu', dmtp5: true, enabled: true },
      { id: 'gpu1', name: 'GPU 1 · Standby', gpu: 1, port: 19182, modelKind: 'nemochonk-ultra', ctx: 262144, ramGib: 26, convCacheMiB: 2048, visionMode: 'cpu', dmtp5: true, enabled: false },
    ],
  },
  balanced_262k: {
    id: 'balanced_262k',
    name: '2× Mistral 5 Ultra 262K (Needs >100G RAM)',
    badge: 'Heavy RAM',
    description: 'Two Mistral 5 Nano Ultra workers (42.2 GiB host copy each = ~90 GiB RAM; recommended for 128 GB+ RAM hosts).',
    estimatedRamGiB: 88.0,
    workers: [
      { id: 'gpu0', name: 'GPU 0 · Mistral 5 Ultra', gpu: 0, port: 19181, modelKind: 'nemochonk-ultra', ctx: 262144, ramGib: 26, convCacheMiB: 2048, visionMode: 'cpu', dmtp5: true, enabled: true },
      { id: 'gpu1', name: 'GPU 1 · Mistral 5 Ultra', gpu: 1, port: 19182, modelKind: 'nemochonk-ultra', ctx: 262144, ramGib: 26, convCacheMiB: 2048, visionMode: 'cpu', dmtp5: true, enabled: true },
    ],
  },
  asym_512k_262k: {
    id: 'asym_512k_262k',
    name: 'Asymmetric 512K Ultra + 262K Qwen4',
    badge: 'Mega Context · 0 Swap',
    description: 'GPU 0 runs 512K Mistral 5 Ultra (handles >262K repos); GPU 1 runs 262K Qwen4-35B (~52 GiB RAM total).',
    estimatedRamGiB: 52.0,
    workers: [
      { id: 'gpu0', name: 'GPU 0 · Mistral 5 Ultra (512K)', gpu: 0, port: 19181, modelKind: 'nemochonk-ultra', ctx: 524288, ramGib: 38, convCacheMiB: 4096, visionMode: 'cpu', dmtp5: true, enabled: true },
      { id: 'gpu1', name: 'GPU 1 · Qwen4 35B (262K)', gpu: 1, port: 19182, modelKind: 'qwen4-35b', ctx: 262144, ramGib: 6, convCacheMiB: 0, visionMode: 'gpu', dmtp5: true, enabled: true },
    ],
  },
};

function generateApiKey() {
  return 'sk-strata-' + crypto.randomBytes(24).toString('base64url');
}

function detectStrataControlDir() {
  try {
    const activePath = path.join(STRATA_CONTROL_ROOT, 'active.json');
    if (fs.existsSync(activePath)) {
      const parsed = JSON.parse(fs.readFileSync(activePath, 'utf8'));
      const folder = parsed.folder || parsed.version;
      if (folder) {
        const candidate = path.join(STRATA_CONTROL_ROOT, folder);
        if (fs.existsSync(path.join(candidate, 'serve', 'server.py'))) {
          return candidate;
        }
      }
    }
    if (fs.existsSync(STRATA_CONTROL_ROOT)) {
      const dirs = fs
        .readdirSync(STRATA_CONTROL_ROOT)
        .filter((d) => fs.existsSync(path.join(STRATA_CONTROL_ROOT, d, 'serve', 'server.py')))
        .sort()
        .reverse();
      if (dirs.length > 0) return path.join(STRATA_CONTROL_ROOT, dirs[0]);
    }
  } catch {
    // fallback below
  }
  return path.join(STRATA_CONTROL_ROOT, 'current');
}

function defaultConfig() {
  const preset = PRESETS.hybrid_ultra_qwen4;
  return {
    version: 2,
    activePreset: preset.id,
    routerHost: '127.0.0.1',
    routerPort: 8080,
    adminPort: 19180,
    apiKey: generateApiKey(),
    requireApiKey: true,
    modelId: 'strata-router',
    modelAliases: ['auto', 'nemochonk-ultra', 'mistral-5-nano', 'nemochonk-compact', 'qwen4-35b', 'qwen4-35b-a3b-ud-q4_k_xl'],
    stickyTtlMinutes: 30,
    spilloverWhenBusy: true,
    staggeredStartup: true,
    strataControlDir: detectStrataControlDir(),
    sampling: {
      temperature: 1.0,
      top_p: 1.0,
      min_p: 0.005,
    },
    workers: preset.workers.map((w) => ({ ...w })),
  };
}

function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function normalizeWorker(w) {
  return {
    ...w,
    modelKind: w.modelKind || 'nemochonk-ultra',
    convCacheMiB: w.convCacheMiB !== undefined ? Number(w.convCacheMiB) : 2048,
  };
}

function loadConfig() {
  ensureDataDir();
  if (!fs.existsSync(CONFIG_PATH)) {
    const cfg = defaultConfig();
    saveConfig(cfg);
    return cfg;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    const base = defaultConfig();
    const merged = {
      ...base,
      ...raw,
      sampling: { ...base.sampling, ...(raw.sampling || {}) },
      workers:
        Array.isArray(raw.workers) && raw.workers.length
          ? raw.workers.map(normalizeWorker)
          : base.workers,
    };
    if (!merged.apiKey) merged.apiKey = generateApiKey();
    if (!fs.existsSync(path.join(merged.strataControlDir || '', 'serve', 'server.py'))) {
      merged.strataControlDir = detectStrataControlDir();
    }
    return merged;
  } catch {
    const cfg = defaultConfig();
    saveConfig(cfg);
    return cfg;
  }
}

function saveConfig(cfg) {
  ensureDataDir();
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  return cfg;
}

module.exports = {
  APP_ROOT,
  DATA_DIR,
  CONFIG_PATH,
  STRATA_ROOT,
  STRATA_CONTROL_ROOT,
  STRATA_DATA_DIR,
  MODEL_FILES,
  MODEL_CATALOG,
  PRESETS,
  getModelAvailability,
  generateApiKey,
  detectStrataControlDir,
  defaultConfig,
  loadConfig,
  saveConfig,
};
