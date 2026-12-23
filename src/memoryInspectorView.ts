import * as crypto from 'node:crypto';
import * as vscode from 'vscode';
import {
  DATA_FORMATS,
  DataFormatId,
  DecodedElement,
  SrdArch,
  SrdArchSetting,
  SrdDecoded,
  decodeMemory,
  decodeSrd,
  detectSrdArchFromTarget,
  diffDecodedElements,
  getDataFormat,
} from './memoryDecoder';
import { RocgdbClient, hasVectorRegister, expandRegisterExpression } from './rocgdbClient';
import { parseDocument } from './symbolParser';

export const MEMORY_INSPECTOR_VIEW_ID = 'amdgpuMemoryInspector';

type InspectorTab = 'lds' | 'vector' | 'srd';
type VectorMode = 'uniform' | 'lane';

interface WebviewState {
  tab: InspectorTab;
  autoRefresh: boolean;
  ldsOffset: string;
  ldsSize: number;
  ldsFormat: DataFormatId;
  ldsStride: number;
  ldsDiff: boolean;
  vecMode: VectorMode;
  vecAddr: string;
  vecSize: number;
  vecFormat: DataFormatId;
  vecStride: number;
  vecDiff: boolean;
  srdReg: string;
  srdArch: SrdArchSetting;
}

interface IncomingMessage {
  type: 'ready' | 'refresh' | 'updateState' | 'clearDiff' | 'inspectSrd';
  state?: Partial<WebviewState>;
  address?: string;
}

const DEFAULT_STATE: WebviewState = {
  tab: 'lds',
  autoRefresh: true,
  ldsOffset: '0x0',
  ldsSize: 128,
  ldsFormat: 'hex32',
  ldsStride: 8,
  ldsDiff: true,
  vecMode: 'uniform',
  vecAddr: 's[0:1]',
  vecSize: 128,
  vecFormat: 'hex32',
  vecStride: 8,
  vecDiff: true,
  srdReg: 's0',
  srdArch: 'auto',
};

function parseOffset(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed) {
    return 0;
  }
  const val = trimmed.startsWith('0x') || trimmed.startsWith('0X')
    ? Number.parseInt(trimmed, 16)
    : Number.parseInt(trimmed, 10);
  return Number.isFinite(val) && val >= 0 ? val : 0;
}

function parseStartSgpr(raw: string): number {
  const trimmed = raw.trim();
  const rangeMatch = trimmed.match(/^\$?s\[(\d+)\s*:\s*\d+\]$/i);
  if (rangeMatch) {
    return Number.parseInt(rangeMatch[1], 10);
  }
  const singleMatch = trimmed.match(/^\$?s(\d+)$/i);
  if (singleMatch) {
    return Number.parseInt(singleMatch[1], 10);
  }
  const num = Number.parseInt(trimmed, 10);
  return Number.isFinite(num) && num >= 0 ? num : 0;
}

function collectActiveEditorAliases(): Map<string, string> {
  const map = new Map<string, string>();
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.document.languageId !== 'gcn-asm') {
    return map;
  }
  const parsed = parseDocument(editor.document.getText());
  for (const sym of parsed.symbols) {
    if (sym.kind === 'alias' && sym.expression) {
      map.set(sym.name, sym.expression.trim());
    }
  }
  return map;
}

export class AmdgpuMemoryInspectorViewProvider
  implements vscode.WebviewViewProvider, vscode.DebugAdapterTrackerFactory
{
  private view?: vscode.WebviewView;
  private state: WebviewState = { ...DEFAULT_STATE };
  private readonly client = new RocgdbClient();
  private isRefreshing = false;
  private lastStoppedThreadId?: number;
  private lastSessionId?: string;
  private refreshTimer?: ReturnType<typeof setTimeout>;

  // Snapshots for Step Diff highlighting
  private prevLdsElements?: DecodedElement[];
  private prevVecUniformElements?: DecodedElement[];
  private prevVecLaneElements?: Map<number, DecodedElement[]>;

  constructor() {
    vscode.debug.onDidStartDebugSession((session) => {
      if (session.id !== this.lastSessionId) {
        this.lastSessionId = session.id;
        this.clearDiffSnapshots();
      }
      this.postStatus(session);
    });

    vscode.debug.onDidChangeActiveDebugSession((session) => {
      this.postStatus(session);
      if (!session) {
        this.cancelScheduledRefresh();
        this.lastStoppedThreadId = undefined;
        this.lastSessionId = undefined;
        this.clearDiffSnapshots();
      } else {
        if (session.id !== this.lastSessionId) {
          this.lastSessionId = session.id;
          this.clearDiffSnapshots();
        }
        if (this.view?.visible && this.state.autoRefresh) {
          this.scheduleRefresh(80, session);
        }
      }
    });

    vscode.debug.onDidChangeActiveStackItem((item) => {
      if (
        item &&
        'frameId' in item &&
        this.view?.visible &&
        this.state.autoRefresh
      ) {
        this.lastStoppedThreadId = item.threadId;
        this.scheduleRefresh(80, item.session, item.frameId, item.threadId);
      }
    });
  }

  private clearDiffSnapshots(): void {
    this.prevLdsElements = undefined;
    this.prevVecUniformElements = undefined;
    this.prevVecLaneElements = undefined;
  }

  private cancelScheduledRefresh(): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = undefined;
    }
  }

  private scheduleRefresh(
    delayMs: number,
    session?: vscode.DebugSession,
    frameId?: number,
    threadId?: number
  ): void {
    this.cancelScheduledRefresh();
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      void this.refresh(session, frameId, threadId);
    }, delayMs);
  }

  public createDebugAdapterTracker(
    session: vscode.DebugSession
  ): vscode.DebugAdapterTracker {
    return {
      onDidSendMessage: (message: {
        type?: string;
        event?: string;
        body?: { threadId?: number };
      }) => {
        if (message.type === 'event' && message.event === 'stopped') {
          if (typeof message.body?.threadId === 'number') {
            this.lastStoppedThreadId = message.body.threadId;
          }
          this.postStatus(session);
          if (this.view?.visible && this.state.autoRefresh) {
            // Delay slightly so cppdbg can finish settling its active stack frame
            this.scheduleRefresh(200, session, undefined, this.lastStoppedThreadId);
          }
        } else if (message.type === 'event' && message.event === 'terminated') {
          this.cancelScheduledRefresh();
          this.lastStoppedThreadId = undefined;
          this.lastSessionId = undefined;
          this.clearDiffSnapshots();
          this.postStatus(undefined);
        }
      },
    };
  }

  public resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
    };
    webviewView.webview.html = this.getHtml(webviewView.webview);

    webviewView.webview.onDidReceiveMessage((msg: IncomingMessage) => {
      switch (msg.type) {
        case 'ready':
          this.postInit();
          this.postStatus(vscode.debug.activeDebugSession);
          break;
        case 'updateState':
          if (msg.state) {
            const prevLdsFmt = this.state.ldsFormat;
            const prevVecFmt = this.state.vecFormat;
            const prevVecMode = this.state.vecMode;
            this.state = { ...this.state, ...msg.state };
            if (this.state.ldsFormat !== prevLdsFmt) {
              this.prevLdsElements = undefined;
            }
            if (
              this.state.vecFormat !== prevVecFmt ||
              this.state.vecMode !== prevVecMode
            ) {
              this.prevVecUniformElements = undefined;
              this.prevVecLaneElements = undefined;
            }
          }
          break;
        case 'clearDiff':
          this.clearDiffSnapshots();
          void this.refresh();
          break;
        case 'inspectSrd':
          if (msg.address) {
            this.state.tab = 'vector';
            this.state.vecMode = 'uniform';
            this.state.vecAddr = msg.address;
            this.prevVecUniformElements = undefined;
            void this.view?.webview.postMessage({
              type: 'stateSync',
              state: this.state,
            });
            void this.refresh();
          }
          break;
        case 'refresh':
          this.cancelScheduledRefresh();
          void this.refresh();
          break;
      }
    });

    webviewView.onDidChangeVisibility(() => {
      if (webviewView.visible && this.state.autoRefresh) {
        this.postStatus(vscode.debug.activeDebugSession);
        if (vscode.debug.activeDebugSession) {
          void this.refresh();
        }
      }
    });
  }

  private postInit(): void {
    void this.view?.webview.postMessage({
      type: 'init',
      state: this.state,
      formats: DATA_FORMATS.map((f) => ({
        id: f.id,
        label: f.label,
        group: f.group,
        bitWidth: f.bitWidth,
      })),
    });
  }

  private postStatus(session: vscode.DebugSession | undefined): void {
    void this.view?.webview.postMessage({
      type: 'status',
      active: Boolean(session),
      sessionName: session?.name ?? '',
      sessionType: session?.type ?? '',
    });
  }

  private postError(tab: InspectorTab, message: string): void {
    void this.view?.webview.postMessage({
      type: 'error',
      tab,
      message,
    });
  }

  public async refresh(
    sessionArg?: vscode.DebugSession,
    frameIdArg?: number,
    threadIdArg?: number
  ): Promise<void> {
    if (!this.view || this.isRefreshing) {
      return;
    }
    const session = sessionArg ?? vscode.debug.activeDebugSession;
    if (!session) {
      this.postError(
        this.state.tab,
        'No active debug session. Start debugging with cppdbg + rocgdb first.'
      );
      return;
    }

    this.isRefreshing = true;
    void this.view.webview.postMessage({ type: 'loading', loading: true });

    try {
      const threadId = threadIdArg ?? this.lastStoppedThreadId;
      const frameId =
        frameIdArg ??
        (await this.client.resolveFrameId(
          session,
          threadId,
          vscode.debug.activeStackItem
        ));
      const aliasMap = collectActiveEditorAliases();
      if (this.state.tab === 'lds') {
        await this.refreshLds(session, frameId, threadId);
      } else if (this.state.tab === 'vector') {
        await this.refreshVector(session, aliasMap, frameId, threadId);
      } else {
        await this.refreshSrd(session, frameId, threadId);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.postError(this.state.tab, message);
    } finally {
      this.isRefreshing = false;
      void this.view?.webview.postMessage({ type: 'loading', loading: false });
    }
  }

  private async refreshLds(
    session: vscode.DebugSession,
    frameId?: number,
    threadId?: number
  ): Promise<void> {
    const offset = parseOffset(this.state.ldsOffset);
    const size = Math.max(1, Math.min(16384, Number(this.state.ldsSize) || 128));
    const bytes = await this.client.readLds(session, offset, size, frameId, threadId);
    const elements = decodeMemory(bytes, this.state.ldsFormat);
    const changed = this.state.ldsDiff
      ? diffDecodedElements(this.prevLdsElements, elements)
      : elements.map(() => false);
    this.prevLdsElements = elements;

    const fmt = getDataFormat(this.state.ldsFormat);
    void this.view?.webview.postMessage({
      type: 'ldsData',
      baseOffset: offset,
      byteCount: bytes.length,
      bitWidth: fmt.bitWidth,
      stride: this.state.ldsStride,
      elements,
      changed,
    });
  }

  private async refreshVector(
    session: vscode.DebugSession,
    aliasMap: ReadonlyMap<string, string>,
    frameId?: number,
    threadId?: number
  ): Promise<void> {
    const addrExpr = this.state.vecAddr.trim();
    if (!addrExpr) {
      this.postError('vector', 'Enter an address or register expression (e.g. s[0:1] or s[0:1] + v2).');
      return;
    }
    const expanded = expandRegisterExpression(addrExpr, aliasMap);
    const effectiveMode: VectorMode =
      this.state.vecMode === 'lane' || hasVectorRegister(expanded)
        ? 'lane'
        : 'uniform';

    const fmt = getDataFormat(this.state.vecFormat);

    if (effectiveMode === 'uniform') {
      const size = Math.max(1, Math.min(16384, Number(this.state.vecSize) || 128));
      const bytes = await this.client.readGlobal(session, addrExpr, size, aliasMap, frameId, threadId);
      const elements = decodeMemory(bytes, this.state.vecFormat);
      const changed = this.state.vecDiff
        ? diffDecodedElements(this.prevVecUniformElements, elements)
        : elements.map(() => false);
      this.prevVecUniformElements = elements;

      void this.view?.webview.postMessage({
        type: 'vecUniformData',
        addressExpr: addrExpr,
        byteCount: bytes.length,
        bitWidth: fmt.bitWidth,
        stride: this.state.vecStride,
        elements,
        changed,
      });
      return;
    }

    const bytesPerLane = Math.max(
      1,
      Math.min(64, Number(this.state.vecSize) || 16)
    );
    const result = await this.client.readPerLane(
      session,
      addrExpr,
      bytesPerLane,
      aliasMap,
      frameId,
      threadId
    );

    const nextMap = new Map<number, DecodedElement[]>();
    const laneRows = result.lanes.map((lane) => {
      const elements = decodeMemory(lane.bytes, this.state.vecFormat);
      const prev = this.prevVecLaneElements?.get(lane.lane);
      const changed = this.state.vecDiff
        ? diffDecodedElements(prev, elements)
        : elements.map(() => false);
      nextMap.set(lane.lane, elements);
      return {
        lane: lane.lane,
        active: lane.active,
        address: lane.address,
        error: lane.error,
        elements,
        changed,
      };
    });
    this.prevVecLaneElements = nextMap;

    void this.view?.webview.postMessage({
      type: 'vecLaneData',
      addressExpr: addrExpr,
      execMask: result.execMask,
      waveSize: result.waveSize,
      bitWidth: fmt.bitWidth,
      lanes: laneRows,
    });
  }

  private async refreshSrd(
    session: vscode.DebugSession,
    frameId?: number,
    threadId?: number
  ): Promise<void> {
    const startSgpr = parseStartSgpr(this.state.srdReg);
    const dwords = await this.client.readSrd(session, startSgpr, frameId, threadId);
    let arch: SrdArch = 'gfx9';
    let archNote = '';
    if (this.state.srdArch === 'auto') {
      try {
        const target = await this.client.readArchitecture(session, frameId, threadId);
        const detected = target ? detectSrdArchFromTarget(target) : undefined;
        if (detected) {
          arch = detected;
          archNote = `auto: ${target}`;
        } else {
          archNote = 'auto fallback: gfx9';
        }
      } catch {
        archNote = 'auto fallback: gfx9';
      }
    } else {
      arch = this.state.srdArch;
      archNote = `manual: ${arch}`;
    }
    const decoded: SrdDecoded = decodeSrd(dwords, arch);
    void this.view?.webview.postMessage({
      type: 'srdData',
      startSgpr,
      archNote,
      srd: decoded,
    });
  }

  private getHtml(webview: vscode.Webview): string {
    const nonce = crypto.randomBytes(16).toString('base64');
    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta
    http-equiv="Content-Security-Policy"
    content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';"
  />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>AMDGPU Memory Inspector</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: var(--vscode-sideBar-background);
      --fg: var(--vscode-foreground);
      --muted: var(--vscode-descriptionForeground);
      --border: var(--vscode-panel-border, rgba(128,128,128,0.28));
      --input-bg: var(--vscode-input-background);
      --input-fg: var(--vscode-input-foreground);
      --input-border: var(--vscode-input-border, rgba(128,128,128,0.35));
      --btn-bg: var(--vscode-button-background);
      --btn-fg: var(--vscode-button-foreground);
      --btn-hover: var(--vscode-button-hoverBackground);
      --btn2-bg: var(--vscode-button-secondaryBackground);
      --btn2-fg: var(--vscode-button-secondaryForeground);
      --accent: var(--vscode-textLink-foreground);
      --diff-bg: rgba(255, 196, 0, 0.24);
      --diff-border: rgba(255, 180, 0, 0.65);
      --err-fg: var(--vscode-errorForeground);
      --mono: var(--vscode-editor-font-family, Consolas, monospace);
    }

    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 8px;
      font-family: var(--vscode-font-family, system-ui, sans-serif);
      font-size: 12px;
      color: var(--fg);
      background: var(--bg);
    }

    .status-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      margin-bottom: 8px;
      font-size: 11px;
      color: var(--muted);
    }
    .status-dot {
      display: inline-block;
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--muted);
      margin-right: 4px;
    }
    .status-dot.active { background: #3fb950; }

    .tabs {
      display: flex;
      gap: 4px;
      border-bottom: 1px solid var(--border);
      margin-bottom: 8px;
    }
    .tab-btn {
      background: transparent;
      border: none;
      border-bottom: 2px solid transparent;
      color: var(--muted);
      padding: 4px 8px;
      cursor: pointer;
      font-size: 11px;
      font-weight: 600;
    }
    .tab-btn.active {
      color: var(--fg);
      border-bottom-color: var(--accent);
    }

    .controls {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 6px;
      margin-bottom: 8px;
    }
    .controls .full { grid-column: 1 / -1; }
    label {
      display: flex;
      flex-direction: column;
      gap: 2px;
      font-size: 10px;
      color: var(--muted);
    }
    input[type="text"], input[type="number"], select {
      width: 100%;
      padding: 3px 5px;
      font-size: 11px;
      font-family: var(--mono);
      background: var(--input-bg);
      color: var(--input-fg);
      border: 1px solid var(--input-border);
      border-radius: 2px;
    }

    .toolbar {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      margin-bottom: 8px;
    }
    button.primary, button.secondary {
      border: none;
      border-radius: 2px;
      padding: 3px 8px;
      font-size: 11px;
      cursor: pointer;
    }
    button.primary { background: var(--btn-bg); color: var(--btn-fg); }
    button.primary:hover { background: var(--btn-hover); }
    button.secondary { background: var(--btn2-bg); color: var(--btn2-fg); }
    .chk {
      display: inline-flex;
      flex-direction: row;
      align-items: center;
      gap: 4px;
      font-size: 11px;
      color: var(--fg);
      cursor: pointer;
    }

    .meta {
      font-size: 10px;
      color: var(--muted);
      font-family: var(--mono);
      margin-bottom: 6px;
    }
    .error {
      color: var(--err-fg);
      font-size: 11px;
      padding: 6px;
      border: 1px solid var(--err-fg);
      border-radius: 2px;
      margin-bottom: 6px;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .table-wrap {
      overflow-x: auto;
      border: 1px solid var(--border);
      border-radius: 2px;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      font-family: var(--mono);
      font-size: 11px;
    }
    th, td {
      padding: 2px 5px;
      border-bottom: 1px solid var(--border);
      border-right: 1px solid var(--border);
      text-align: right;
      white-space: nowrap;
    }
    th {
      background: rgba(128,128,128,0.12);
      color: var(--muted);
      font-weight: 600;
      position: sticky;
      top: 0;
    }
    td.addr, th.addr {
      text-align: left;
      color: var(--muted);
      background: rgba(128,128,128,0.06);
    }
    td.changed {
      background: var(--diff-bg);
      box-shadow: inset 0 0 0 1px var(--diff-border);
    }
    tr.inactive td {
      opacity: 0.42;
    }
    .srd-grid {
      display: grid;
      grid-template-columns: auto 1fr;
      gap: 4px 10px;
      font-family: var(--mono);
      font-size: 11px;
      padding: 8px;
      border: 1px solid var(--border);
      border-radius: 2px;
      margin-bottom: 8px;
    }
    .srd-grid .k { color: var(--muted); }
    .hidden { display: none !important; }
  </style>
</head>
<body>
  <div class="status-bar">
    <div><span id="statusDot" class="status-dot"></span><span id="statusText">No debug session</span></div>
    <label class="chk"><input id="autoRefresh" type="checkbox" checked />Auto</label>
  </div>

  <div class="tabs">
    <button class="tab-btn active" data-tab="lds">LDS</button>
    <button class="tab-btn" data-tab="vector">Vector Mem</button>
    <button class="tab-btn" data-tab="srd">SRD</button>
  </div>

  <!-- LDS Panel -->
  <section id="panel-lds">
    <div class="controls">
      <label>Offset <input id="ldsOffset" type="text" value="0x0" placeholder="0x0" /></label>
      <label>Size (bytes) <input id="ldsSize" type="number" min="1" max="16384" value="128" /></label>
      <label>Format <select id="ldsFormat"></select></label>
      <label>Cols / Stride
        <select id="ldsStride">
          <option value="1">1</option>
          <option value="4">4</option>
          <option value="8" selected>8</option>
          <option value="16">16</option>
          <option value="32">32</option>
        </select>
      </label>
    </div>
    <div class="toolbar">
      <button id="ldsRefreshBtn" class="primary">Refresh</button>
      <button id="ldsClearDiffBtn" class="secondary">Clear Diff</button>
      <label class="chk"><input id="ldsDiff" type="checkbox" checked />Diff</label>
    </div>
  </section>

  <!-- Vector Memory Panel -->
  <section id="panel-vector" class="hidden">
    <div class="controls">
      <label class="full">Address / Expr (supports s[0:1], v2, aliases)
        <input id="vecAddr" type="text" value="s[0:1]" placeholder="s[0:1] + v2 * 4" />
      </label>
      <label>Mode
        <select id="vecMode">
          <option value="uniform">Uniform</option>
          <option value="lane">Per-Lane</option>
        </select>
      </label>
      <label id="vecSizeLabel">Size (bytes) <input id="vecSize" type="number" min="1" max="16384" value="128" /></label>
      <label>Format <select id="vecFormat"></select></label>
      <label id="vecStrideLabel">Cols / Stride
        <select id="vecStride">
          <option value="1">1</option>
          <option value="4">4</option>
          <option value="8" selected>8</option>
          <option value="16">16</option>
          <option value="32">32</option>
        </select>
      </label>
    </div>
    <div class="toolbar">
      <button id="vecRefreshBtn" class="primary">Refresh</button>
      <button id="vecClearDiffBtn" class="secondary">Clear Diff</button>
      <label class="chk"><input id="vecDiff" type="checkbox" checked />Diff</label>
    </div>
  </section>

  <!-- SRD Panel -->
  <section id="panel-srd" class="hidden">
    <div class="controls">
      <label>Start SGPR
        <input id="srdReg" type="text" value="s0" placeholder="s0 or s[4:7]" />
      </label>
      <label>Arch Layout
        <select id="srdArch">
          <option value="auto" selected>Auto (rocgdb)</option>
          <option value="gfx9">GFX9 / CDNA</option>
          <option value="gfx10">GFX10 / RDNA1-2</option>
          <option value="gfx11">GFX11 / RDNA3</option>
          <option value="gfx12">GFX12 / RDNA4</option>
        </select>
      </label>
    </div>
    <div class="toolbar">
      <button id="srdRefreshBtn" class="primary">Decode SRD</button>
    </div>
  </section>

  <div id="errorBox" class="error hidden"></div>
  <div id="metaBox" class="meta"></div>
  <div id="output"></div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    let state = { tab: 'lds' };

    const $ = (id) => document.getElementById(id);

    function populateFormatSelect(selectEl, formats, selectedId) {
      selectEl.innerHTML = '';
      const groups = new Map();
      for (const fmt of formats) {
        if (!groups.has(fmt.group)) groups.set(fmt.group, []);
        groups.get(fmt.group).push(fmt);
      }
      for (const [groupName, items] of groups) {
        const og = document.createElement('optgroup');
        og.label = groupName;
        for (const f of items) {
          const opt = document.createElement('option');
          opt.value = f.id;
          opt.textContent = f.label;
          if (f.id === selectedId) opt.selected = true;
          og.appendChild(opt);
        }
        selectEl.appendChild(og);
      }
    }

    function applyStateToUi(s) {
      state = { ...s };
      document.querySelectorAll('.tab-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.tab === state.tab);
      });
      $('panel-lds').classList.toggle('hidden', state.tab !== 'lds');
      $('panel-vector').classList.toggle('hidden', state.tab !== 'vector');
      $('panel-srd').classList.toggle('hidden', state.tab !== 'srd');
      $('autoRefresh').checked = Boolean(state.autoRefresh);
      $('ldsOffset').value = state.ldsOffset;
      $('ldsSize').value = state.ldsSize;
      $('ldsFormat').value = state.ldsFormat;
      $('ldsStride').value = String(state.ldsStride);
      $('ldsDiff').checked = Boolean(state.ldsDiff);
      $('vecMode').value = state.vecMode;
      $('vecAddr').value = state.vecAddr;
      $('vecSize').value = state.vecSize;
      $('vecFormat').value = state.vecFormat;
      $('vecStride').value = String(state.vecStride);
      $('vecDiff').checked = Boolean(state.vecDiff);
      $('vecSizeLabel').childNodes[0].textContent = state.vecMode === 'lane' ? 'Bytes / Lane ' : 'Size (bytes) ';
      $('vecStrideLabel').classList.toggle('hidden', state.vecMode === 'lane');
      $('srdReg').value = state.srdReg;
      $('srdArch').value = state.srdArch || 'auto';
    }

    function pushState(partial) {
      state = { ...state, ...partial };
      vscode.postMessage({ type: 'updateState', state: partial });
    }

    function setError(msg) {
      const box = $('errorBox');
      if (!msg) {
        box.textContent = '';
        box.classList.add('hidden');
      } else {
        box.textContent = msg;
        box.classList.remove('hidden');
      }
    }

    function renderGrid(baseOffset, bitWidth, stride, elements, changed, prefix) {
      const cols = Math.max(1, Number(stride) || 8);
      const wrap = document.createElement('div');
      wrap.className = 'table-wrap';
      const table = document.createElement('table');

      const thead = document.createElement('thead');
      const hr = document.createElement('tr');
      const corner = document.createElement('th');
      corner.className = 'addr';
      corner.textContent = 'Offset';
      hr.appendChild(corner);
      for (let c = 0; c < cols; c++) {
        const th = document.createElement('th');
        th.textContent = '+' + c;
        hr.appendChild(th);
      }
      thead.appendChild(hr);
      table.appendChild(thead);

      const tbody = document.createElement('tbody');
      for (let i = 0; i < elements.length; i += cols) {
        const tr = document.createElement('tr');
        const first = elements[i];
        const addrTd = document.createElement('td');
        addrTd.className = 'addr';
        const byteOff = baseOffset + first.byteOffset;
        addrTd.textContent = prefix + '0x' + byteOff.toString(16);
        tr.appendChild(addrTd);

        for (let c = 0; c < cols; c++) {
          const td = document.createElement('td');
          const idx = i + c;
          if (idx < elements.length) {
            const el = elements[idx];
            td.textContent = el.formatted;
            td.title = 'elem[' + el.index + '] bit=' + el.bitOffset + ' raw=' + el.rawHex + ' (' + bitWidth + 'b)';
            if (changed[idx]) td.classList.add('changed');
          }
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
      }

      table.appendChild(tbody);
      wrap.appendChild(table);
      $('output').innerHTML = '';
      $('output').appendChild(wrap);
    }

    function renderLaneTable(lanes, bitWidth) {
      const wrap = document.createElement('div');
      wrap.className = 'table-wrap';
      const table = document.createElement('table');

      const maxCols = Math.max(0, ...lanes.map((l) => l.elements.length));
      const thead = document.createElement('thead');
      const hr = document.createElement('tr');
      ['Lane', 'Address'].forEach((h) => {
        const th = document.createElement('th');
        th.className = 'addr';
        th.textContent = h;
        hr.appendChild(th);
      });
      for (let c = 0; c < maxCols; c++) {
        const th = document.createElement('th');
        th.textContent = '[' + c + ']';
        hr.appendChild(th);
      }
      thead.appendChild(hr);
      table.appendChild(thead);

      const tbody = document.createElement('tbody');
      for (const lane of lanes) {
        const tr = document.createElement('tr');
        if (!lane.active) tr.classList.add('inactive');

        const lTd = document.createElement('td');
        lTd.className = 'addr';
        lTd.textContent = String(lane.lane);
        tr.appendChild(lTd);

        const aTd = document.createElement('td');
        aTd.className = 'addr';
        aTd.textContent = lane.active ? (lane.address || (lane.error ? 'ERR' : '')) : 'inactive';
        if (lane.error) aTd.title = lane.error;
        tr.appendChild(aTd);

        for (let c = 0; c < maxCols; c++) {
          const td = document.createElement('td');
          if (c < lane.elements.length) {
            const el = lane.elements[c];
            td.textContent = el.formatted;
            td.title = 'lane ' + lane.lane + ' [' + el.index + '] raw=' + el.rawHex + ' (' + bitWidth + 'b)';
            if (lane.changed[c]) td.classList.add('changed');
          }
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
      }

      table.appendChild(tbody);
      wrap.appendChild(table);
      $('output').innerHTML = '';
      $('output').appendChild(wrap);
    }

    function renderSrd(startSgpr, srd) {
      const container = document.createElement('div');
      const grid = document.createElement('div');
      grid.className = 'srd-grid';

      const rows = [
        ['Registers', 's[' + startSgpr + ':' + (startSgpr + 3) + ']'],
        ['Layout Arch', srd.arch.toUpperCase()],
        ['Base Address', srd.baseAddress],
        ['Stride', srd.stride + ' bytes'],
        ['Num Records', String(srd.numRecords) + ' (0x' + srd.numRecords.toString(16) + ')'],
        ['Word 3', srd.word3Hex],
        ...srd.fields.map((f) => [f.label, f.value]),
        ['Raw DWORDs', srd.rawDwords.join(' ')],
      ];
      for (const [k, v] of rows) {
        const kEl = document.createElement('div');
        kEl.className = 'k';
        kEl.textContent = k;
        const vEl = document.createElement('div');
        vEl.textContent = v;
        grid.appendChild(kEl);
        grid.appendChild(vEl);
      }
      container.appendChild(grid);

      const btn = document.createElement('button');
      btn.className = 'primary';
      btn.textContent = 'Inspect Base in Vector Memory';
      btn.addEventListener('click', () => {
        vscode.postMessage({ type: 'inspectSrd', address: srd.baseAddress });
      });
      container.appendChild(btn);

      $('output').innerHTML = '';
      $('output').appendChild(container);
    }

    // Event bindings
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tab = btn.dataset.tab;
        pushState({ tab });
        applyStateToUi(state);
        setError('');
        $('metaBox').textContent = '';
        $('output').innerHTML = '';
      });
    });

    $('autoRefresh').addEventListener('change', (e) => pushState({ autoRefresh: e.target.checked }));
    $('ldsOffset').addEventListener('change', (e) => pushState({ ldsOffset: e.target.value }));
    $('ldsSize').addEventListener('change', (e) => pushState({ ldsSize: Number(e.target.value) || 128 }));
    $('ldsFormat').addEventListener('change', (e) => { pushState({ ldsFormat: e.target.value }); vscode.postMessage({ type: 'refresh' }); });
    $('ldsStride').addEventListener('change', (e) => { pushState({ ldsStride: Number(e.target.value) || 8 }); vscode.postMessage({ type: 'refresh' }); });
    $('ldsDiff').addEventListener('change', (e) => pushState({ ldsDiff: e.target.checked }));
    $('ldsRefreshBtn').addEventListener('click', () => { pushState({ ldsOffset: $('ldsOffset').value, ldsSize: Number($('ldsSize').value) || 128 }); vscode.postMessage({ type: 'refresh' }); });
    $('ldsClearDiffBtn').addEventListener('click', () => vscode.postMessage({ type: 'clearDiff' }));

    $('vecAddr').addEventListener('change', (e) => pushState({ vecAddr: e.target.value }));
    $('vecMode').addEventListener('change', (e) => {
      pushState({ vecMode: e.target.value });
      applyStateToUi(state);
    });
    $('vecSize').addEventListener('change', (e) => pushState({ vecSize: Number(e.target.value) || 128 }));
    $('vecFormat').addEventListener('change', (e) => { pushState({ vecFormat: e.target.value }); vscode.postMessage({ type: 'refresh' }); });
    $('vecStride').addEventListener('change', (e) => { pushState({ vecStride: Number(e.target.value) || 8 }); vscode.postMessage({ type: 'refresh' }); });
    $('vecDiff').addEventListener('change', (e) => pushState({ vecDiff: e.target.checked }));
    $('vecRefreshBtn').addEventListener('click', () => { pushState({ vecAddr: $('vecAddr').value, vecSize: Number($('vecSize').value) || 128 }); vscode.postMessage({ type: 'refresh' }); });
    $('vecClearDiffBtn').addEventListener('click', () => vscode.postMessage({ type: 'clearDiff' }));

    $('srdReg').addEventListener('change', (e) => pushState({ srdReg: e.target.value }));
    $('srdArch').addEventListener('change', (e) => { pushState({ srdArch: e.target.value }); vscode.postMessage({ type: 'refresh' }); });
    $('srdRefreshBtn').addEventListener('click', () => { pushState({ srdReg: $('srdReg').value, srdArch: $('srdArch').value }); vscode.postMessage({ type: 'refresh' }); });

    window.addEventListener('message', (event) => {
      const msg = event.data;
      switch (msg.type) {
        case 'init':
          populateFormatSelect($('ldsFormat'), msg.formats, msg.state.ldsFormat);
          populateFormatSelect($('vecFormat'), msg.formats, msg.state.vecFormat);
          applyStateToUi(msg.state);
          break;
        case 'stateSync':
          applyStateToUi(msg.state);
          break;
        case 'status':
          $('statusDot').classList.toggle('active', Boolean(msg.active));
          $('statusText').textContent = msg.active
            ? (msg.sessionName + ' (' + msg.sessionType + ')')
            : 'No debug session';
          break;
        case 'loading':
          if (msg.loading) {
            $('metaBox').textContent = 'Reading from rocgdb...';
          }
          break;
        case 'error':
          setError(msg.message);
          $('metaBox').textContent = '';
          break;
        case 'ldsData':
          setError('');
          $('metaBox').textContent = 'LDS: ' + msg.byteCount + ' bytes, ' + msg.elements.length + ' elements (' + msg.bitWidth + '-bit)';
          renderGrid(msg.baseOffset, msg.bitWidth, msg.stride, msg.elements, msg.changed, 'local#');
          break;
        case 'vecUniformData':
          setError('');
          $('metaBox').textContent = 'Global (' + msg.addressExpr + '): ' + msg.byteCount + ' bytes, ' + msg.elements.length + ' elements (' + msg.bitWidth + '-bit)';
          renderGrid(0, msg.bitWidth, msg.stride, msg.elements, msg.changed, '+');
          break;
        case 'vecLaneData':
          setError('');
          $('metaBox').textContent = 'Per-Lane (' + msg.addressExpr + ') | wave' + msg.waveSize + ' | $exec=' + msg.execMask;
          renderLaneTable(msg.lanes, msg.bitWidth);
          break;
        case 'srdData':
          setError('');
          $('metaBox').textContent = 'Decoded SRD from s[' + msg.startSgpr + ':' + (msg.startSgpr + 3) + '] (' + (msg.archNote || msg.srd.arch) + ')';
          renderSrd(msg.startSgpr, msg.srd);
          break;
      }
    });

    vscode.postMessage({ type: 'ready' });
  </script>
</body>
</html>`;
  }
}
