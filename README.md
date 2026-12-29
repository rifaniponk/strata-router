# Strata Router

A Linux desktop control center, work-conserving **Smart Router**, and integrated **Chat & Live Browser** playground for running multiple local [Strata](https://github.com/strata-ai) inference servers across multi-GPU NVIDIA rigs behind a **single endpoint and single API key**.

Designed for local coding agents (Claude Code, OpenCode, Codex, Cline, Roo, Aider, Oh My Pi) that need parallel multi-GPU throughput, KV prefix-cache stickiness, and live telemetry without managing separate ports or keys.

## Key Features

- **Single Endpoint & Single API Key (`http://127.0.0.1:8080`)**
  - Unified **OpenAI** (`/v1/chat/completions`, `/v1/completions`, `/v1/responses`, `/v1/models`) and **Anthropic** (`/v1/messages`, `/v1/messages/count_tokens`) proxy.
  - Inline live port editing with automatic `EADDRINUSE` rollback and 1-click API key rotation.
  - Supports explicit per-model targeting (e.g. `nemochonk-ultra`, `nemochonk-compact`, `qwen4-35b`) or unified `auto` / `strata-router` balancing across all online GPUs.
- **Work-Conserving Smart Dispatch Queue (512-slot buffer)**
  - Enforces 1 active inference slot per GPU to match Strata's single-slot architecture and prevent head-of-line blocking when one GPU handles a long prompt.
  - **Full-Prefix Context Isolation:** Streams the entire system prompt, tool definitions, and initial user message into SHA-256 (no truncation collisions on shared boilerplate).
  - **KV Prefix-Cache Stickiness & Protection:** Pins multi-turn agent sessions to their warm GPU and protects GPUs holding large hot KV sessions (`>8K` tokens) from unrelated eviction.
  - **Dynamic Speed-Weighted Balancing & Failover:** Balances load dynamically by throughput and transparently fails over to a healthy worker if an upstream worker drops before headers are sent.
  - **Immediate Queued Cancellation:** Aborting a client mid-queue or mid-stream cancels immediately without wasting GPU compute.
- **Live Telemetry & Hardware Console**
  - Real-time `nvidia-smi` VRAM, utilization, temperature, and power monitoring per GPU plus Host RAM / Swap headroom.
  - Live and historical **Decode Speed (`tok/s`)**, **Prefill Speed (`tok/s`)**, **TTFT (Avg / P50 / P95)**, **KV Cache Hit %**, **GPU Request Distribution**, and active queue table.
  - Safe close confirmation dialog that stops all Strata child processes and frees 100% of VRAM & RAM on exit.
- **Integrated Chat Playground & Built-In Live Browser**
  - Multi-tab parallel chat sessions, collapsible reasoning/thinking blocks, Vision image attach / paste / drag-and-drop, and per-message GPU / Route / Prefill / Decode / KV metrics.
  - Built-in split-pane HTML/SVG artifact browser with Desktop/Tablet/Mobile viewports, source & console error tabs, 1-click **"Ask Model to Fix"** on runtime JS errors, `.html` download, and a live URL bar.

## Built-In Presets

Switch presets from the top bar or customize each GPU's model, port, context size (`131K`–`1M`), RAM cap, vision mode (`cpu`/`gpu`/`off`), and speculative drafting in **Configuration & Agent Setup**:

- **Ultra + Qwen4 Hybrid (0 Swap):** GPU 0 `Mistral 5 Nano Ultra (262K)` + GPU 1 `Qwen4-35B-A3B (262K)` (~50 GiB Host RAM)
- **2× Mistral 5 Compact 262K (0 Swap):** Two symmetric `Mistral 5 Nano Compact` workers (~61 GiB Host RAM)
- **1× Mistral 5 Ultra Solo (0 Swap):** Single-GPU full-speed `Mistral 5 Nano Ultra` (~46 GiB Host RAM)
- **Asymmetric 512K Ultra + 262K Qwen4:** Context-aware overflow routing for >262K prompts
- **2× Mistral 5 Ultra 262K:** Dual symmetric `Ultra` workers (recommended for 128 GB+ RAM hosts)

## Prerequisites

- Linux with NVIDIA CUDA GPUs and `nvidia-smi`
- [Strata](https://github.com/strata-ai) installed (control runtime in `~/.local/share/strata/components/control/` and models in `~/Strata-data/`)
- Node.js `>= 20` and Python 3 with Pillow (`PIL`, optional for icon generation in `install.sh`)

## Quick Start

```bash
git clone https://github.com/rifaniponk/strata-router.git
cd strata-router
npm install
./install.sh
```

> **Note:** If your npm config blocks package install scripts (`ignore-scripts`), run:
> ```bash
> node node_modules/esbuild/install.js && node node_modules/electron/install.js
> ```

### Launch

- **Desktop App:** Open **Strata Router** from your application launcher, or run:
  ```bash
  ./launch.sh
  ```
- **Headless CLI Mode:**
  ```bash
  node server/standalone.js --autostart
  ```

## Environment Variables (Optional)

| Variable | Default | Purpose |
|---|---|---|
| `STRATA_ROOT` | `~/.local/share/strata` | Base Strata installation directory |
| `STRATA_CONTROL_ROOT` | `$STRATA_ROOT/components/control` | Strata control component directory |
| `STRATA_DATA_DIR` | `~/Strata-data` | Directory containing Strata models and packs |
| `STRATA_QWEN4_VISION_EXE` | Auto-detected | Override path to `strata-vision` binary |

## Testing

```bash
# Fast deterministic router, smart queue, abort, KV-protection, & failover unit suite (10 tests)
npm test

# Live multi-GPU stress suite (requires Strata models and 2 GPUs)
npm run test:live
```

## License

[MIT](LICENSE)
