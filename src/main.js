import { window, lsp, commands, workspace } from '@mscode/api';
import { RUST_WORKER_CODE } from './workerEntry.js';

const RUST_LANGS = ['rust'];

export function buildServerConfig() {
  return {
    packages: ['rust', 'rust-analyzer'],
    prootPackages: ['rust', 'rust-analyzer'],
    checkCmd: 'command -v rust-analyzer >/dev/null 2>&1',
    serverCmd: 'rust-analyzer',
    workerCode: RUST_WORKER_CODE,
    serverModeSetting: 'rust.server.mode',
    defaultMode: 'terminal',
    resolveOptions: (settings) => {
      const s = settings || {};
      const typeHints = s['rust-analyzer.inlayHints.typeHints.enable'] !== false;
      const paramHints = s['rust-analyzer.inlayHints.parameterHints.enable'] !== false;
      const checkEnabled = s['rust-analyzer.check.enable'] !== false;
      return {
        hover: s['lsp.rust.enabled'] !== false,
        completion: s['lsp.rust.enabled'] !== false,
        linting: checkEnabled,
        inlayHints: typeHints || paramHints,
        semanticTokens: true,
        references: true,
        documentHighlight: true,
        documentSymbol: true,
        codeActions: true,
        foldingRange: true,
        tabSize: s['rust-analyzer.rustfmt.tabSize'] ?? 4,
        initializationOptions: {
          checkOnSave: checkEnabled,
          inlayHints: {
            typeHints: { enable: typeHints },
            parameterHints: { enable: paramHints },
          },
        },
      };
    },
  };
}

function formatRustText(source, tabSize = 4) {
  const unit = ' '.repeat(Math.max(2, tabSize));
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  let indent = 0;
  const out = [];
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      if (out.length && out[out.length - 1] !== '') out.push('');
      continue;
    }
    if (/^[}\])]/.test(trimmed)) indent = Math.max(0, indent - 1);
    out.push(unit.repeat(indent) + trimmed);
    const stripped = trimmed.replace(/\/\/.*$/, '').replace(/"([^"\\]|\\.)*"/g, '');
    const opens = (stripped.match(/[{\[(]/g) || []).length;
    const closes = (stripped.match(/[}\])]/g) || []).length;
    if (opens > closes && !/^[}\])]/.test(trimmed)) indent += opens - closes;
    else if (opens > closes && /^[}\])]/.test(trimmed)) indent += opens - closes + 1;
    else if (closes > opens && !/^[}\])]/.test(trimmed)) indent = Math.max(0, indent - (closes - opens));
  }
  return out.join('\n').trimEnd() + '\n';
}

export function activate(context) {
  const reg = lsp.registerServer(RUST_LANGS, buildServerConfig());
  if (reg && typeof reg.dispose === 'function') {
    context.subscriptions.push(reg);
  } else {
    context.subscriptions.push({
      dispose: () => lsp.unregisterServer(RUST_LANGS),
    });
  }

  const getStatusCfg = () => {
    const cfg = workspace.getConfiguration?.('rust');
    return {
      enabled: cfg?.get?.('statusBar.enabled', true) !== false,
      mode: cfg?.get?.('server.mode', 'web-worker') || 'web-worker',
    };
  };

  let lastState = { languageId: 'rust', state: 'ready', detail: '' };
  const initialCfg = getStatusCfg();

  const statusBar = window.statusBar?.registerItem?.({
    id: 'rust-lsp-status',
    alignment: 'right',
    priority: 87,
    icon: 'code',
    label: '{Rust}',
    when: "activeTabType == 'code' && editorLangId == 'rust'",
    hidden: !initialCfg.enabled,
    tooltip: 'Rust Language Server (Click for controls)',
    command: 'rust.lspActions',
  });
  if (statusBar) context.subscriptions.push(statusBar);

  const renderStatus = (detail) => {
    if (!statusBar?.update) return;
    const cfg = getStatusCfg();
    if (!cfg.enabled) {
      statusBar.update({ hidden: true });
      return;
    }
    const state = detail?.state || 'ready';
    if (state === 'starting') {
      statusBar.update({
        hidden: false,
        label: '{Rust} Starting…',
        icon: 'sync',
        spin: true,
        color: undefined,
        tooltip: 'Starting Rust Language Server…',
      });
    } else if (state === 'stopped') {
      statusBar.update({
        hidden: false,
        label: '{Rust} Off',
        icon: 'debug-stop',
        spin: false,
        color: undefined,
        tooltip: 'Rust Language Server Stopped (Click for options)',
      });
    } else if (state === 'error') {
      statusBar.update({
        hidden: false,
        label: '{Rust} Error',
        icon: 'error',
        spin: false,
        color: 'var(--ms-error, #f14c4c)',
        tooltip: detail?.detail || 'Rust Language Server Error',
      });
    } else {
      statusBar.update({
        hidden: false,
        label: '{Rust}',
        icon: 'code',
        spin: false,
        color: undefined,
        tooltip: detail?.detail || `Rust Language Server Ready (${cfg.mode})`,
      });
    }
  };

  const onLspStatus = (ev) => {
    const detail = ev?.detail;
    if (!detail || detail.languageId !== 'rust') return;
    lastState = detail;
    renderStatus(detail);
  };

  if (typeof globalThis.window !== 'undefined' && typeof globalThis.window.addEventListener === 'function') {
    globalThis.window.addEventListener('ms-lsp-status-changed', onLspStatus);
    context.subscriptions.push({
      dispose: () => globalThis.window.removeEventListener('ms-lsp-status-changed', onLspStatus),
    });
  }

  const cfgSub = workspace.onDidChangeConfiguration?.(() => renderStatus(lastState));
  if (cfgSub && typeof cfgSub.dispose === 'function') context.subscriptions.push(cfgSub);

  const startCmd = commands.registerCommand('rust.startServer', async () => {
    renderStatus({ languageId: 'rust', state: 'starting' });
    const r = lsp.registerServer(RUST_LANGS, buildServerConfig());
    if (r && typeof r.dispose === 'function') context.subscriptions.push(r);
    try {
      await lsp.startServer?.('rust');
    } catch (_) {}
    try {
      globalThis.window?.dispatchEvent?.(new CustomEvent('ms-lsp-start', { detail: { langs: RUST_LANGS } }));
    } catch (_) {}
    window.showInformationMessage('Rust language server starting…');
  });

  const stopCmd = commands.registerCommand('rust.stopServer', () => {
    try {
      lsp.stopServer?.('rust');
      globalThis.window?.dispatchEvent?.(new CustomEvent('ms-lsp-stop', { detail: { langs: RUST_LANGS } }));
    } catch (_) {}
    renderStatus({ languageId: 'rust', state: 'stopped' });
    window.showInformationMessage('Rust language server stopped.');
  });

  const restartCmd = commands.registerCommand('rust.restartServer', () => {
    renderStatus({ languageId: 'rust', state: 'starting' });
    try {
      lsp.stopServer?.('rust');
      lsp.unregisterServer?.(RUST_LANGS);
    } catch (_) {}
    const r = lsp.registerServer(RUST_LANGS, buildServerConfig());
    if (r && typeof r.dispose === 'function') context.subscriptions.push(r);
    try {
      globalThis.window?.dispatchEvent?.(new CustomEvent('ms-lsp-restart', { detail: { langs: RUST_LANGS } }));
    } catch (_) {}
    window.showInformationMessage('Rust language server restarting…');
  });

  const modeCmd = commands.registerCommand('rust.selectServerMode', () => {
    const cfg = workspace.getConfiguration?.('rust');
    const cur = cfg?.get?.('server.mode', 'web-worker') || 'web-worker';
    const next = cur === 'terminal' ? 'web-worker' : 'terminal';
    cfg?.update?.('server.mode', next);
    try {
      globalThis.window?.dispatchEvent?.(
        new CustomEvent('ms-lsp-restart', { detail: { langs: RUST_LANGS, mode: next } }),
      );
    } catch (_) {}
    window.showInformationMessage(
      next === 'terminal'
        ? 'Rust LSP switched to Terminal mode (rust-analyzer).'
        : 'Rust LSP switched to Built-in Web Worker mode.',
    );
  });

  const formatCmd = commands.registerCommand('rust.formatDocument', () => {
    const editor = window.activeTextEditor;
    if (!editor?.document) return window.showErrorMessage('No active Rust file.');
    const cfg = workspace.getConfiguration?.('rust-analyzer');
    const tabSize = cfg?.get?.('rustfmt.tabSize', 4) || 4;
    const text = editor.document.getText();
    const lines = text.split('\n');
    const formatted = formatRustText(text, tabSize);
    editor.edit((eb) => {
      eb.replace(1, 1, lines.length, lines[lines.length - 1].length + 1, formatted);
    });
    window.showInformationMessage('Rust document formatted.');
  });

  const runCargoCommand = (subcmd) => {
    const editor = window.activeTextEditor;
    if (!editor?.document) return window.showErrorMessage('No active Rust file.');
    const rawUri = decodeURIComponent(editor.document.uri.replace('file://', ''));
    const parts = rawUri.split('/');
    parts.pop();
    const dir = parts.join('/') || '.';
    let terminal = window.terminals?.find((t) => t.name === 'Cargo');
    if (!terminal) terminal = window.createTerminal({ name: 'Cargo' });
    terminal.show();
    terminal.sendText(`clear && cd "${dir}" && cargo ${subcmd}`);
  };

  const cargoCheckCmd = commands.registerCommand('rust.cargoCheck', () => runCargoCommand('check'));
  const cargoRunCmd = commands.registerCommand('rust.cargoRun', () => runCargoCommand('run'));

  const lspActionsCmd = commands.registerCommand('rust.lspActions', async () => {
    const mode = getStatusCfg().mode;
    const picked = await window.showQuickPick?.(
      [
        { id: 'restart', label: 'Restart Rust Server', leftIcon: 'refresh', description: `Current mode: ${mode}` },
        { id: 'start', label: 'Start Rust Server', leftIcon: 'play', description: 'Start or resume Rust LSP' },
        { id: 'stop', label: 'Stop Rust Server', leftIcon: 'debug-stop', description: 'Stop active Rust LSP' },
        {
          id: 'mode',
          label: 'Switch Server Mode',
          leftIcon: 'arrow-swap',
          description: mode === 'terminal' ? 'Switch to Web Worker' : 'Switch to Terminal (rust-analyzer)',
        },
        { id: 'format', label: 'Format Document', leftIcon: 'symbol-keyword', description: 'Format active Rust file' },
        { id: 'check', label: 'Cargo Check', leftIcon: 'check', description: 'Run cargo check in terminal' },
        { id: 'run', label: 'Cargo Run', leftIcon: 'debug-start', description: 'Run cargo run in terminal' },
      ],
      { placeHolder: 'Rust Language Server' },
    );
    if (!picked) return;
    const cmdMap = {
      restart: 'rust.restartServer',
      start: 'rust.startServer',
      stop: 'rust.stopServer',
      mode: 'rust.selectServerMode',
      format: 'rust.formatDocument',
      check: 'rust.cargoCheck',
      run: 'rust.cargoRun',
    };
    const id = cmdMap[picked.id];
    if (id) void commands.executeCommand(id);
  });

  context.subscriptions.push(
    startCmd,
    stopCmd,
    restartCmd,
    modeCmd,
    formatCmd,
    cargoCheckCmd,
    cargoRunCmd,
    lspActionsCmd,
  );
}

export function deactivate() {
  try { lsp.unregisterServer(RUST_LANGS); } catch (_) {}
}
