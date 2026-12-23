import type * as vscode from 'vscode';

export interface PerLaneEntry {
  lane: number;
  active: boolean;
  address: string;
  bytes: Uint8Array;
  error?: string;
}

export interface PerLaneResult {
  execMask: string;
  waveSize: number;
  lanes: PerLaneEntry[];
}

const AMDGPU_JSON_MARKER = 'AMDGPU_MEM_JSON:';

/**
 * Expands assembly register aliases and AMDGPU register pair/range syntax into
 * GDB register expressions.
 *
 * Examples:
 * - `s[0:1]` -> `(((unsigned long long)(unsigned int)$s0) | (((unsigned long long)(unsigned int)$s1) << 32))`
 * - `v[2:3]` -> `(((unsigned long long)(unsigned int)$v2) | (((unsigned long long)(unsigned int)$v3) << 32))`
 * - `s4 + 0x10` -> `$s4 + 0x10`
 * - `base_ptr + v_off` (with alias map) -> expanded using the map first
 */
export function expandRegisterExpression(
  expr: string,
  aliasMap?: ReadonlyMap<string, string>
): string {
  let result = expr.trim();
  if (!result) {
    return result;
  }

  // First substitute user-defined .s aliases (longest names first to avoid prefix clobbering)
  if (aliasMap && aliasMap.size > 0) {
    const entries = Array.from(aliasMap.entries()).sort(
      (a, b) => b[0].length - a[0].length
    );
    for (const [name, replacement] of entries) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`(?<![\\w.$])${escaped}(?![\\w$])`, 'g');
      result = result.replace(re, replacement);
    }
  }

  // Expand 64-bit register pairs like s[0:1], v[2:3], a[0:1]
  result = result.replace(
    /(?<![\w.$])([sva])\[(\d+)\s*:\s*(\d+)\]/gi,
    (_match, bankRaw: string, loStr: string, hiStr: string) => {
      const bank = bankRaw.toLowerCase();
      const lo = Number.parseInt(loStr, 10);
      const hi = Number.parseInt(hiStr, 10);
      if (hi === lo + 1) {
        return `(((unsigned long long)(unsigned int)$${bank}${lo}) | (((unsigned long long)(unsigned int)$${bank}${hi}) << 32))`;
      }
      // Fallback for single-element or non-pair ranges: reference lower register
      return `$${bank}${lo}`;
    }
  );

  // Expand standalone register tokens (s0, v12, a4, exec, vcc, scc, m0) when not already prefixed with '$'
  // Avoid matching hex literals like 0x1a2 or identifiers containing digits.
  result = result.replace(
    /(?<![\w.$])(s\d+|v\d+|a\d+|exec|vcc|scc|m0)(?![\w$])/gi,
    (match) => `$${match.toLowerCase()}`
  );

  return result;
}

/**
 * Returns true if the expanded expression references any vector register ($vN or $aN).
 */
export function hasVectorRegister(expandedExpr: string): boolean {
  return /\$[va]\d+\b/i.test(expandedExpr);
}

/**
 * Prefixes a GDB CLI command with `-exec ` for cppdbg MI sessions.
 */
export function buildExecCommand(sessionType: string, gdbCommand: string): string {
  const trimmed = gdbCommand.trim();
  if (sessionType === 'cppdbg') {
    return trimmed.startsWith('-exec ') ? trimmed : `-exec ${trimmed}`;
  }
  return trimmed;
}

/**
 * Builds the `rocgdb` command to examine LDS (local memory) bytes.
 * Verified on rocgdb 16.3 (MI210 / gfx90a): `x/<N>xb local#<offset>`.
 */
export function buildLdsReadCommand(offset: number, sizeBytes: number): string {
  const safeOffset = Math.max(0, Math.floor(offset));
  const safeSize = Math.max(1, Math.min(65536, Math.floor(sizeBytes)));
  return `x/${safeSize}xb local#0x${safeOffset.toString(16)}`;
}

/**
 * Builds the `rocgdb` command to examine global/flat memory bytes.
 */
export function buildGlobalReadCommand(
  addrExpr: string,
  sizeBytes: number,
  aliasMap?: ReadonlyMap<string, string>
): string {
  const expanded = expandRegisterExpression(addrExpr, aliasMap);
  const safeSize = Math.max(1, Math.min(65536, Math.floor(sizeBytes)));
  return `x/${safeSize}xb ${expanded}`;
}

/**
 * Builds the `rocgdb` command to read 4 consecutive SGPRs forming an SRD (V#).
 */
export function buildSrdReadCommand(startSgpr: number): string {
  const s = Math.max(0, Math.floor(startSgpr));
  return `printf "AMDGPU_SRD:%08x,%08x,%08x,%08x\\n", (unsigned int)$s${s}, (unsigned int)$s${s + 1}, (unsigned int)$s${s + 2}, (unsigned int)$s${s + 3}`;
}

/**
 * Parses `printf "AMDGPU_SRD:..."` output into 4 uint32 dwords.
 */
export function parseSrdOutput(output: string): [number, number, number, number] {
  const match = output.match(
    /AMDGPU_SRD:([0-9a-fA-F]{1,8}),([0-9a-fA-F]{1,8}),([0-9a-fA-F]{1,8}),([0-9a-fA-F]{1,8})/
  );
  if (!match) {
    throw new Error(`Failed to parse SRD output: ${output.trim()}`);
  }
  return [
    Number.parseInt(match[1], 16) >>> 0,
    Number.parseInt(match[2], 16) >>> 0,
    Number.parseInt(match[3], 16) >>> 0,
    Number.parseInt(match[4], 16) >>> 0,
  ];
}

/**
 * Parses standard GDB `x/<N>xb` examine output into a raw byte array.
 * Handles lines such as:
 *   `local#0x0:\t0x00\t0x00\t0x00\t0x11`
 *   `0x7ffbe5800000:\t0x00\t0x01\t0x02\t0x03`
 */
export function parseGdbExamineBytes(output: string): Uint8Array {
  const bytes: number[] = [];
  const lines = output.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) {
      continue;
    }
    const rest = line.slice(colonIdx + 1);
    const matches = rest.match(/0x[0-9a-fA-F]{1,2}\b/g);
    if (!matches) {
      continue;
    }
    for (const tok of matches) {
      bytes.push(Number.parseInt(tok, 16) & 0xff);
    }
  }

  return new Uint8Array(bytes);
}

/**
 * Builds a single-line `rocgdb` Python command that reads per-lane addresses and
 * memory bytes across all lanes in the current wavefront without switching lanes.
 *
 * Verified on rocgdb 16.3 (MI210 / gfx90a):
 *   `$vN` has type `int32_t __attribute__((vector_size(64)))` and supports `$vN[lane]`.
 */
export function buildPerLanePythonCommand(
  addrExpr: string,
  bytesPerLane: number,
  aliasMap?: ReadonlyMap<string, string>
): string {
  const expanded = expandRegisterExpression(addrExpr, aliasMap);
  const safeSize = Math.max(1, Math.min(256, Math.floor(bytesPerLane)));
  // Escape single quotes and backslashes for safe embedding inside Python double-quoted string
  const escapedExpr = expanded.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

  const pyLines = [
    'import gdb, json, re',
    'em = int(gdb.parse_and_eval("$exec")) & 0xffffffffffffffff',
    'v0r = gdb.parse_and_eval("$v0").type.range()',
    'n = int(v0r[1]) - int(v0r[0]) + 1',
    'inf = gdb.selected_inferior()',
    `expr = "${escapedExpr}"`,
    'vregs = sorted(set(re.findall(r"\\$[va]\\d+\\b", expr)))',
    'vc = {r: [int(gdb.parse_and_eval(r)[i]) & 0xffffffff for i in range(n)] for r in vregs}',
    'lanes = []',
    'for i in range(n):',
    '    act = bool((em >> i) & 1)',
    '    if not act:',
    '        lanes.append({"l": i, "a": False, "addr": "", "hex": ""})',
    '        continue',
    '    e_i = expr',
    '    for r in vregs:',
    '        e_i = re.sub(re.escape(r) + r"\\b", str(vc[r][i]), e_i)',
    '    try:',
    '        addr = int(gdb.parse_and_eval(e_i)) & 0xffffffffffffffff',
    `        mem = bytes(inf.read_memory(addr, ${safeSize})).hex()`,
    '        lanes.append({"l": i, "a": True, "addr": hex(addr), "hex": mem})',
    '    except Exception as ex:',
    '        lanes.append({"l": i, "a": True, "addr": "", "hex": "", "err": str(ex)})',
    `print("${AMDGPU_JSON_MARKER}" + json.dumps({"exec": hex(em), "wave": n, "lanes": lanes}, separators=(",", ":")))`,
  ];

  // Encode as base64-free single-line exec so GDB/MI never hits multiline escaping bugs
  const joined = pyLines.join('\n');
  const b64 = Buffer.from(joined, 'utf8').toString('base64');
  return `python import base64; exec(base64.b64decode("${b64}").decode())`;
}

/**
 * Parses the `AMDGPU_MEM_JSON:<json>` payload printed by `buildPerLanePythonCommand`.
 */
export function parsePerLaneJsonOutput(output: string): PerLaneResult {
  const idx = output.indexOf(AMDGPU_JSON_MARKER);
  if (idx === -1) {
    throw new Error(`Missing ${AMDGPU_JSON_MARKER} in rocgdb output`);
  }
  const rest = output.slice(idx + AMDGPU_JSON_MARKER.length);
  const line = rest.split(/\r?\n/)[0].trim();
  const parsed = JSON.parse(line) as {
    exec: string;
    wave: number;
    lanes: Array<{ l: number; a: boolean; addr: string; hex: string; err?: string }>;
  };

  return {
    execMask: parsed.exec,
    waveSize: parsed.wave,
    lanes: parsed.lanes.map((entry) => ({
      lane: entry.l,
      active: entry.a,
      address: entry.addr,
      bytes: entry.hex ? hexToBytes(entry.hex) : new Uint8Array(0),
      error: entry.err,
    })),
  };
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim();
  const len = Math.floor(clean.length / 2);
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16) & 0xff;
  }
  return out;
}

/**
 * Parses `show architecture` output from `rocgdb` (e.g.
 * `The target architecture is set to "amdgcn:gfx90a".`).
 */
export function parseArchitectureOutput(output: string): string | undefined {
  const quoted = output.match(/["']([^"']*gfx\d+[^"']*)["']/i);
  if (quoted) {
    return quoted[1];
  }
  const bare = output.match(/\b(amdgcn:gfx\d+|gfx\d+)\b/i);
  return bare ? bare[1] : undefined;
}

const TRANSIENT_FRAME_ERROR_RE = /specified stack frame|not stopped|frame/i;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Thin wrapper around VS Code DebugSession.customRequest('evaluate', ...) for rocgdb.
 */
export class RocgdbClient {
  async resolveFrameId(
    session: vscode.DebugSession,
    threadId?: number,
    activeStackItem?: vscode.DebugThread | vscode.DebugStackFrame
  ): Promise<number | undefined> {
    if (
      activeStackItem &&
      activeStackItem.session.id === session.id &&
      'frameId' in activeStackItem
    ) {
      return activeStackItem.frameId;
    }
    const effectiveThreadId =
      threadId ??
      (activeStackItem && activeStackItem.session.id === session.id
        ? activeStackItem.threadId
        : undefined);
    if (effectiveThreadId === undefined) {
      return undefined;
    }
    try {
      const trace = (await session.customRequest('stackTrace', {
        threadId: effectiveThreadId,
        startFrame: 0,
        levels: 1,
      })) as { stackFrames?: Array<{ id?: number }> };
      return trace?.stackFrames?.[0]?.id;
    } catch {
      return undefined;
    }
  }

  async execute(
    session: vscode.DebugSession,
    gdbCommand: string,
    frameId?: number,
    threadId?: number
  ): Promise<string> {
    const expression = buildExecCommand(session.type, gdbCommand);
    const runEvaluate = async (targetFrameId?: number): Promise<string> => {
      const args: Record<string, unknown> = {
        expression,
        context: 'repl',
      };
      if (targetFrameId !== undefined) {
        args.frameId = targetFrameId;
      }
      const response = (await session.customRequest('evaluate', args)) as {
        result?: string;
      };
      return response?.result ?? '';
    };

    try {
      return await runEvaluate(frameId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!TRANSIENT_FRAME_ERROR_RE.test(msg)) {
        throw err;
      }
      // Wait briefly for cppdbg/rocgdb to finish updating its active frame after Step Over
      await delay(180);
      const refreshedFrameId =
        threadId !== undefined
          ? await this.resolveFrameId(session, threadId)
          : undefined;
      if (refreshedFrameId !== undefined && refreshedFrameId !== frameId) {
        return await runEvaluate(refreshedFrameId);
      }
      return await runEvaluate(undefined);
    }
  }

  async readLds(
    session: vscode.DebugSession,
    offset: number,
    sizeBytes: number,
    frameId?: number,
    threadId?: number
  ): Promise<Uint8Array> {
    const cmd = buildLdsReadCommand(offset, sizeBytes);
    const out = await this.execute(session, cmd, frameId, threadId);
    return parseGdbExamineBytes(out);
  }

  async readGlobal(
    session: vscode.DebugSession,
    addrExpr: string,
    sizeBytes: number,
    aliasMap?: ReadonlyMap<string, string>,
    frameId?: number,
    threadId?: number
  ): Promise<Uint8Array> {
    const cmd = buildGlobalReadCommand(addrExpr, sizeBytes, aliasMap);
    const out = await this.execute(session, cmd, frameId, threadId);
    return parseGdbExamineBytes(out);
  }

  async readPerLane(
    session: vscode.DebugSession,
    addrExpr: string,
    bytesPerLane: number,
    aliasMap?: ReadonlyMap<string, string>,
    frameId?: number,
    threadId?: number
  ): Promise<PerLaneResult> {
    const cmd = buildPerLanePythonCommand(addrExpr, bytesPerLane, aliasMap);
    const out = await this.execute(session, cmd, frameId, threadId);
    return parsePerLaneJsonOutput(out);
  }

  async readSrd(
    session: vscode.DebugSession,
    startSgpr: number,
    frameId?: number,
    threadId?: number
  ): Promise<[number, number, number, number]> {
    const cmd = buildSrdReadCommand(startSgpr);
    const out = await this.execute(session, cmd, frameId, threadId);
    return parseSrdOutput(out);
  }

  async readArchitecture(
    session: vscode.DebugSession,
    frameId?: number,
    threadId?: number
  ): Promise<string | undefined> {
    const out = await this.execute(session, 'show architecture', frameId, threadId);
    return parseArchitectureOutput(out);
  }
}
