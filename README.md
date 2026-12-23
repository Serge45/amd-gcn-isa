# AMDGPU ISA Language Support

[![VS Code Marketplace](https://vsmarketplacebadges.dev/version-short/serge45-md-draw.amdgpu-isa-support.svg)](https://marketplace.visualstudio.com/items?itemName=serge45-md-draw.amdgpu-isa-support)
[![VS Code Marketplace Downloads](https://vsmarketplacebadges.dev/downloads-short/serge45-md-draw.amdgpu-isa-support.svg)](https://marketplace.visualstudio.com/items?itemName=serge45-md-draw.amdgpu-isa-support)
[![Open VSX](https://img.shields.io/open-vsx/v/serge45-md-draw/amdgpu-isa-support?label=Open%20VSX)](https://open-vsx.org/extension/serge45-md-draw/amdgpu-isa-support)
[![Open VSX Downloads](https://img.shields.io/open-vsx/dt/serge45-md-draw/amdgpu-isa-support?label=Open%20VSX%20Downloads)](https://open-vsx.org/extension/serge45-md-draw/amdgpu-isa-support)

VS Code language support and `rocgdb` debugging tools for AMD GPU assembly files (`.s`, `.S`, `.gcn`), driven directly by the official AMD GPU ISA XML specifications across **CDNA 1–5** and **RDNA 1–4 (including RDNA 3.5)**.

![Syntax Highlighting, ISA Hover, and Breakpoints](images/screenshot-editor.png)

## Features

- **TextMate Syntax Highlighting** (`syntaxes/gcn-asm.tmLanguage.json`):
  - All 2,300+ instructions and aliases from the AMD ISA XML specs (including `_e32`, `_e64`, `_dpp`, `_sdwa` suffixes, case-insensitive).
  - Registers: `s0`–`s105`, `v0`–`v255`, `a0`–`a255`, register ranges (`s[a:b]`, `v[a:b]`, `a[a:b]`), `ttmp*`, and special registers (`vcc`, `exec`, `scc`, `m0`, `null`, `off`, `flat_scratch`, etc.).
  - Labels, assembler directives (`.text`, `.globl`, `.set`, `.equ`, `.equiv`, `.amdhsa_kernel`, `.amdgcn_target`, `.macro`/`.endm`, etc.), preprocessor directives (`#define`, `#include`, etc.), comments (`//`, `/* */`, `;`), numbers, strings, and instruction modifiers (`offset:`, `glc`, `slc`, `dlc`, `sc0`, `sc1`, `nt`, `clamp`, `omod:`, `vmcnt(...)`, `lgkmcnt(...)`, `expcnt(...)`).
- **ISA Hover Documentation**:
  - Hover over any GCN/CDNA/RDNA instruction to view its canonical mnemonic, functional group, encodings, supported architectures (`CDNA1`–`CDNA5`, `RDNA1`–`RDNA4`, `RDNA3.5`), description, syntax, operands table, and aliases.
  - Handles case-insensitivity, `_e32`/`_e64`/`_dpp`/`_sdwa` variants, and legacy/new instruction aliases (e.g. `s_load_dword` / `s_load_b32`, `ds_read_b32` / `ds_load_b32`).
  - Hover over any defined SGPR/VGPR/AGPR or constant alias to inspect its definition and resolved register/value.
- **Go-to-Definition (`Ctrl + Click` / `F12`)**:
  - **Labels**: Jump from branch targets (e.g., `s_branch .L_loop`, `s_cbranch_scc0 target`) to label definitions (`.L_loop:`, `target:`).
  - **SGPR/VGPR/AGPR Aliases**: Jump from any alias identifier (including inside register ranges like `s[base:base+3]`, `v[my_vreg]`, `a[acc_reg]`) to its definition via `.set`, `.equ`, `.equiv`, `=`, or `#define`. Handles redefinitions by preferring the nearest preceding definition.
- **Debugger Breakpoints**:
  - Enables setting breakpoints directly in the editor gutter on `.s`, `.S`, and `.gcn` assembly source files (for use with AMDGPU debuggers such as `rocgdb` when assembled with DWARF `-g`).
- **AMDGPU Memory Inspector (`cppdbg` + `rocgdb`)**:
  - Adds an **AMDGPU Memory Inspector** panel in the **Run and Debug** sidebar that auto-refreshes when stopped (only when visible) and resets Step Diff snapshots on session restart.
  - **LDS Viewer**: Inspects `local#<offset>` memory in a 2D stride grid with Step Diff highlighting.
  - **Vector Memory Viewer**: Supports both **Uniform** global memory inspection and **Per-Lane** inspection across active/inactive wavefront lanes (using `$exec` and single-shot `rocgdb` Python queries), expanding register pairs (`s[0:1]`, `v[2:3]`) and `.s` aliases.
  - **Multi-Arch SRD Decoder**: Automatically detects the target GPU architecture from `rocgdb` (`show architecture`) — with manual override for **GFX9 / CDNA**, **GFX10 / RDNA1–2**, **GFX11 / RDNA3**, and **GFX12 / RDNA4** — and provides one-click navigation into Vector Memory.
  - **Extensible Low-Precision Formats**:
    - 32-bit: `hex32`, `uint32`, `int32`, `fp32`
    - 16-bit: `hex16`, `uint16`, `int16`, `fp16`, `bf16`
    - 8-bit: `hex8`, `uint8`, `int8`, `fp8_e4m3` (OCP E4M3FN), `fp8_e4m3fnuz` (MI300), `bf8_e5m2` (OCP E5M2), `bf8_e5m2fnuz` (MI300)
    - Sub-byte packed (OCP MX): `fp6_e2m3`, `fp6_e3m2`, `fp4_e2m1`, `int4`

![AMDGPU Memory Inspector (LDS, Per-Lane Vector Memory, Multi-Arch SRD)](images/screenshot-inspector.png)

## Debugging with `cppdbg` + `rocgdb`

1. Assemble your `.s` kernel (or compile your `.hip` source) with DWARF debug info (`-g`).
2. Configure `.vscode/launch.json` to use `cppdbg` with `rocgdb`:

```json
{
  "version": "0.2.0",
  "configurations": [
    {
      "name": "Debug AMDGPU (rocgdb)",
      "type": "cppdbg",
      "request": "launch",
      "program": "${workspaceFolder}/host",
      "cwd": "${workspaceFolder}",
      "MIMode": "gdb",
      "miDebuggerPath": "/usr/bin/rocgdb",
      "setupCommands": [
        {
          "description": "Enable pending breakpoints for GPU kernels",
          "text": "-gdb-set breakpoint pending on",
          "ignoreFailures": true
        }
      ]
    }
  ]
}
```

3. Set breakpoints in your `.s` or `.hip` file, press `F5`, and open **AMDGPU Memory Inspector** in the **Run and Debug** sidebar.
   - **LDS**: Enter `Offset` (e.g. `0x0`), `Size`, `Format`, and `Cols / Stride`. Toggle **Diff** to highlight modified elements after stepping.
   - **Vector Mem**: Enter a register expression (e.g. `s[2:3]` for Uniform mode, or `s[2:3] + v1` / `.s` aliases for Per-Lane mode).
   - **SRD**: Enter the starting SGPR (e.g. `s4` or `s[4:7]`). Leave **Arch Layout** on `Auto (rocgdb)` or pick `GFX9` / `GFX10` / `GFX11` / `GFX12`, then click **Inspect Base in Vector Memory**.

## Development

### Prerequisites

- Node.js 20+
- AMD GPU ISA XML specs directory (default: `F:\Downloads\AMD_GPU_ISA`)

### Commands

```bash
# Install dependencies
npm install

# Regenerate data/instructions.json and syntaxes/gcn-asm.tmLanguage.json from XML specs
npm run generate

# Override XML directory via CLI arg or environment variable
node scripts/generate.mjs --xml-dir /path/to/AMD_GPU_ISA
AMD_GPU_ISA_DIR=/path/to/AMD_GPU_ISA npm run generate

# Compile TypeScript
npm run compile

# Run automated unit tests (Node 20 & 22 compatible)
npm test
```

## Project Layout

```text
amd-gcn-isa/
├── data/
│   └── instructions.json          # Generated compact ISA instruction database
├── images/
│   ├── icon.png                   # Marketplace extension icon
│   ├── screenshot-editor.png      # Editor, hover & breakpoint showcase
│   └── screenshot-inspector.png   # AMDGPU Memory Inspector showcase
├── samples/
│   └── example.s                  # Sample AMDGPU assembly kernel
├── scripts/
│   ├── generate.mjs               # XML -> JSON DB & TextMate grammar generator
│   └── run-tests.mjs              # Cross-platform Node 20/22 test runner
├── src/
│   ├── extension.ts               # Extension entry point
│   ├── instructionDb.ts           # ISA lookup & Markdown hover formatter
│   ├── symbolParser.ts            # Label & alias parser + expression resolver
│   ├── hoverProvider.ts           # VS Code HoverProvider
│   ├── definitionProvider.ts      # VS Code DefinitionProvider
│   ├── memoryDecoder.ts           # Extensible data decoders (FP32..FP4) & multi-arch SRD
│   ├── rocgdbClient.ts            # cppdbg/rocgdb MI command builder & parser
│   └── memoryInspectorView.ts     # Webview View & DebugAdapterTracker
├── syntaxes/
│   └── gcn-asm.tmLanguage.json    # Generated TextMate grammar
├── test/                          # Automated unit tests (node:test)
├── language-configuration.json
├── package.json
└── tsconfig.json
```
