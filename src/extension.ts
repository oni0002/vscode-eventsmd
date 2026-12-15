import * as path from 'node:path';
import * as vscode from 'vscode';
import { registerEditorFeatures } from './editor';
import type { HostMessage, WebviewMessage } from './messages';
import { parseEvents } from './parser';

export function activate(context: vscode.ExtensionContext) {
  const diagnostics = vscode.languages.createDiagnosticCollection('eventsmd');
  let timeline: ReturnType<typeof openPanel> | undefined;
  let editorFeatures: vscode.Disposable | undefined;

  const setupEditor = () => {
    editorFeatures?.dispose();
    const file = eventsUri();
    editorFeatures = file && registerEditorFeatures(file);
    vscode.commands.executeCommand('setContext', 'eventsmd.files', file ? [file.fsPath] : []);
  };
  setupEditor();

  const showTimeline = (line?: number) => {
    if (timeline) {
      timeline.show(line);
      return;
    }
    const file = eventsUri();
    if (!file) {
      vscode.window.showErrorMessage('Open a folder or set an absolute path in eventsmd.filePath.');
      return;
    }
    timeline = openPanel(context, diagnostics, file, line);
    timeline.panel.onDidDispose(() => (timeline = undefined));
  };

  context.subscriptions.push(
    diagnostics,
    { dispose: () => editorFeatures?.dispose() },
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('eventsmd.filePath')) setupEditor();
    }),
    vscode.commands.registerCommand('eventsmd.openTimeline', () => showTimeline()),
    vscode.commands.registerCommand('eventsmd.showInTimeline', () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      const { document, selection } = editor;
      let { line } = selection.active;
      // 付加情報の行からは、親のイベントへ移動する
      while (line > 0 && /^(\s|$)/.test(document.lineAt(line).text)) line--;
      if (
        !document.lineAt(selection.active.line).text.trim() ||
        document.uri.fsPath !== eventsUri()?.fsPath ||
        !parseEvents(document.getText()).events.some((event) => event.line === line)
      ) {
        vscode.window.showInformationMessage('No event on this line.');
        return;
      }
      showTimeline(line);
    }),
  );
}

function eventsUri(): vscode.Uri | undefined {
  const folder = vscode.workspace.workspaceFolders?.[0];
  const configured = vscode.workspace.getConfiguration('eventsmd', folder?.uri).get<string>('filePath', 'events.md');
  if (path.isAbsolute(configured)) return vscode.Uri.file(configured);
  return folder && vscode.Uri.joinPath(folder.uri, configured);
}

function openPanel(
  context: vscode.ExtensionContext,
  diagnostics: vscode.DiagnosticCollection,
  initial: vscode.Uri,
  line?: number,
) {
  const dist = vscode.Uri.joinPath(context.extensionUri, 'dist');
  const panel = vscode.window.createWebviewPanel(
    'eventsmd.timeline',
    'Events Timeline',
    // 行から移動したときは、そのまま編集を続けられるようにする
    { viewColumn: vscode.ViewColumn.Beside, preserveFocus: line !== undefined },
    { enableScripts: true, localResourceRoots: [dist] },
  );
  let pending = line;
  let file = initial;
  let watcher: vscode.Disposable;
  let timer: NodeJS.Timeout | undefined;

  const post = (message: HostMessage) => panel.webview.postMessage(message);

  const refresh = async () => {
    let document: vscode.TextDocument;
    try {
      document = await vscode.workspace.openTextDocument(file);
    } catch {
      diagnostics.clear();
      post({ type: 'error', message: `Cannot open ${file.fsPath}` });
      return;
    }
    const { sections, events, errors } = parseEvents(document.getText());
    diagnostics.clear();
    diagnostics.set(
      file,
      errors.map(
        ({ line, message }) =>
          new vscode.Diagnostic(document.lineAt(line).range, message, vscode.DiagnosticSeverity.Warning),
      ),
    );
    post({ type: 'data', sections, events, reveal: pending });
    pending = undefined;
  };

  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(refresh, 150);
  };

  const watch = () => {
    const fileWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.joinPath(file, '..'), path.basename(file.fsPath)),
    );
    fileWatcher.onDidChange(schedule);
    fileWatcher.onDidCreate(schedule);
    fileWatcher.onDidDelete(schedule);
    return fileWatcher;
  };
  watcher = watch();

  const listeners = [
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (event.document.uri.toString() === file.toString()) schedule();
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      const next = event.affectsConfiguration('eventsmd.filePath') && eventsUri();
      if (!next) return;
      file = next;
      watcher.dispose();
      watcher = watch();
      schedule();
    }),
    panel.webview.onDidReceiveMessage(async (message: WebviewMessage) => {
      if (message.type === 'ready') await refresh();
      else if (message.type === 'state') await context.workspaceState.update('view', message.state);
      else if (message.type === 'open') await reveal(file, message.line);
      else await openLink(file, message.href);
    }),
  ];

  panel.onDidDispose(() => {
    clearTimeout(timer);
    watcher.dispose();
    listeners.forEach((listener) => listener.dispose());
    diagnostics.clear();
  });

  const asset = (name: string) => panel.webview.asWebviewUri(vscode.Uri.joinPath(dist, name));
  const { cspSource } = panel.webview;
  // 画面の初期化に使うので、メッセージではなく HTML に埋めて最初から読めるようにする
  const saved = JSON.stringify(context.workspaceState.get('view') ?? null)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;');
  panel.webview.html = `<!DOCTYPE html>
<html lang="${vscode.env.language}">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src ${cspSource}; img-src data:; font-src ${cspSource};">
  <link rel="stylesheet" href="${asset('webview.css')}">
</head>
<body data-state="${saved}">
  <header>
    <div class="search">
      <input id="search" type="text" placeholder="Search" aria-label="Search">
      <button id="filter" class="icon codicon codicon-filter" data-hint="Filter" aria-label="Filter" aria-expanded="false"></button>
    </div>
    <div id="tags" role="menu" hidden></div>
  </header>
  <main>
    <div id="scroll"><div id="timeline"></div></div>
    <button id="fold"></button>
    <div id="zoom">
      <button id="today" class="icon codicon codicon-calendar" data-hint="Go to today" aria-label="Go to today"></button>
      <button id="zoom-out" class="icon codicon codicon-zoom-out" data-hint="Zoom out" aria-label="Zoom out"></button>
      <button id="zoom-in" class="icon codicon codicon-zoom-in" data-hint="Zoom in" aria-label="Zoom in"></button>
      <button id="fit" class="icon codicon codicon-screen-full" data-hint="Fit all" aria-label="Fit all"></button>
    </div>
    <aside id="popup" hidden></aside>
    <div id="hint" role="tooltip" hidden></div>
  </main>
  <p id="error" hidden></p>
  <script src="${asset('webview.js')}"></script>
</body>
</html>`;

  const show = (next?: number) => {
    pending = next;
    const { visible } = panel;
    panel.reveal(undefined, next !== undefined);
    // 隠れていた webview は作り直されて ready を送ってくるので、そのときに反映される
    if (visible && next !== undefined) refresh();
  };

  return { panel, show };
}

async function reveal(file: vscode.Uri, line: number) {
  const visible = vscode.window.visibleTextEditors.find((editor) => editor.document.uri.toString() === file.toString());
  const position = new vscode.Position(line, 0);
  await vscode.window.showTextDocument(file, {
    viewColumn: visible?.viewColumn ?? vscode.ViewColumn.One,
    selection: new vscode.Range(position, position),
  });
}

// events.md は共有されうるので、command: などのスキームは開かない
async function openLink(file: vscode.Uri, href: string) {
  if (/^(https?|mailto):/i.test(href)) {
    await vscode.env.openExternal(vscode.Uri.parse(href));
  } else if (!/^[a-z][a-z\d+.-]*:/i.test(href)) {
    const target = decodeURIComponent(href.split('#')[0]);
    await vscode.commands.executeCommand('vscode.open', vscode.Uri.joinPath(file, '..', target));
  }
}
