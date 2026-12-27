# EmberProbe

EmberProbe is an **Agent-friendly Cortex-M and RISC-V debugging extension** for VS Code (and CLion), bringing firmware flashing, built-in debugging, live variable watch with waveform and FFT analysis, an RTT terminal, and MCP Agent integration into one workflow.

> [Install in VS Code](https://bakesheep.github.io/EmberProbe-MCU-Flash-Debug/en/install/) | [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=BakeSheep.emberprobe) | [Open VSX](https://open-vsx.org/extension/BakeSheep/emberprobe) | [Website](https://bakesheep.github.io/EmberProbe-MCU-Flash-Debug/en/) | [中文文档](README.md)

## Features

- **Auto-detection & multi-backend**: automatically matches ELF, MCU, and probe across OpenOCD, probe-rs, XR-DAP, and Near-DAP wired/wireless backends.
- **One-click flash & multi-image**: flash, verify, and run with optional pre-flash build, plus experimental Bootloader and external Flash deployment.
- **Built-in debugging & RTOS**: supports reset/attach debugging, GDB console, hardware data breakpoints, and FreeRTOS task inspection.
- **Live variable read & write**: inspect C/C++ types and common STL containers while running, with live writes and read-back verification.
- **High-rate waveforms & FFT**: plot across multiple chart windows with high-rate/unlimited sampling, CSV export, and split-pane live FFT analysis.
- **RTT terminal & `defmt`**: built-in multi-channel RTT terminal with interactive input, search, source links, log recording, and Rust `defmt` decoding.
- **Peripherals & memory**: read and edit SVD peripheral registers live, and inspect Flash and RAM usage at a glance.
- **Agent integration (MCP)**: one-click MCP setup for 18+ AI clients with guarded flashing, variable tuning, debugging, and CubeMX generation.

## Requirements & Platforms

- **Visual Studio Code 1.85 or later** — platform packages for Windows x64, Linux x64, and macOS ARM64 on VS Code Marketplace and Open VSX.
- **CLion 2026.3+** — companion plugin reusing the same UI and core (see below).
- **Toolchains**: all three platform packages bundle probe-rs; Windows x64 and Linux x64 also bundle OpenOCD, while macOS ARM64 uses a system OpenOCD installation. Debugging automatically discovers your installed ARM GDB toolchain (including STM32CubeCLT, STM32CubeIDE, and `PATH`). Build with a Debug preset to keep full symbol information.

The current extension version is `0.9.7-beta.1`.

## Agent Access via MCP

In a trusted workspace, open **Agent Configuration** in the sidebar, enable **Workspace Agent Access**, and configure your client under **MCP server**. Sensitive operations such as flashing, writes, RTT input, and CubeMX generation present a concrete plan for your confirmation first (with optional 24-hour workspace approval where supported).

Full user documentation is currently maintained in Chinese under [docs/guide/](docs/guide/getting-started.md) (including [MCP & Agent setup](docs/guide/agent.md)).

## CLion Plugin

The CLion 2026.3+ plugin shares the extension UI, debug adapter, and MCP server with VS Code.

To build locally, use Node.js 24 LTS, JDK 25, CMake, and Ninja (optionally pointing `CLION_HOME` or `-PlocalIdePath` to a local CLion installation):

```sh
npm ci
npm run bundle
node clion/host/test/run.js
./clion/plugin/gradlew -p clion/plugin test buildPlugin
```

In CLion, choose **Settings → Plugins → Install Plugin from Disk** and select the ZIP in `clion/plugin/build/distributions/`. See [clion/README.md](clion/README.md) and the [CLion development guide](docs/development/clion.md) for details.

## Development & Build

```sh
npm ci
npm run check
npm run quality
npm run bundle
npm run test:e2e
npm run package
```

Normal tests run across up to eight isolated child processes by default (`npm run test:fast`, `npm run test:integration`, or `npm run test:unit`). Use `--jobs 1` for serial debugging and `--keep-logs` to retain passing logs. See [docs/development/releasing.md](docs/development/releasing.md) for the release workflow and [test/hil/README.md](test/hil/README.md) for hardware testing.

## License & Attribution

The extension code is licensed under MIT. License and source information for runtime dependencies and bundled third-party components (including OpenOCD, probe-rs, and XR-DAP) is in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
