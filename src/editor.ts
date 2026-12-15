import * as path from 'node:path';
import * as vscode from 'vscode';
import { parseEvents } from './parser';

const legend = new vscode.SemanticTokensLegend(['eventDate', 'eventTag']);

const SNIPPETS = [
  ['event', '- ${1:${CURRENT_YEAR}-${CURRENT_MONTH}-${CURRENT_DATE}}: $0', 'events.md: event'],
  [
    'eventrange',
    '- ${1:${CURRENT_YEAR}-${CURRENT_MONTH}-${CURRENT_DATE}}/${2:1w}: $0',
    'events.md: event with end date (2026-12-31, 12-31, 31) or duration (2d, 3w, 1M, 1y)',
  ],
];

function dateRange(document: vscode.TextDocument, line: number) {
  const { text } = document.lineAt(line);
  return new vscode.Range(line, text.search(/\d/), line, text.slice(0, text.indexOf(':')).trimEnd().length);
}

function describeDates(start: string, end?: string) {
  const ja = vscode.env.language.startsWith('ja');
  const withWeekday = (date: string) =>
    `${date} (${new Date(date).toLocaleDateString(ja ? 'ja' : 'en', { weekday: 'short', timeZone: 'UTC' })})`;
  if (!end) return withWeekday(start);
  const days = (Date.parse(end) - Date.parse(start)) / 86_400_000 + 1;
  const length = ja ? `${days}日間` : `${days} ${days === 1 ? 'day' : 'days'}`;
  return `${withWeekday(start)} - ${withWeekday(end)} · ${length}`;
}

// contributes の文法とスニペットはファイルを絞れないので、プロバイダーで登録する。
// 専用の言語にしないのは、Markdown のプレビューやアウトラインを残すため
export function registerEditorFeatures(file: vscode.Uri): vscode.Disposable {
  const selector: vscode.DocumentFilter = {
    pattern: new vscode.RelativePattern(vscode.Uri.joinPath(file, '..'), path.basename(file.fsPath)),
  };
  return vscode.Disposable.from(
    vscode.languages.registerDocumentSemanticTokensProvider(
      selector,
      {
        provideDocumentSemanticTokens(document) {
          const builder = new vscode.SemanticTokensBuilder(legend);
          for (const { line, tags } of parseEvents(document.getText()).events) {
            const { text } = document.lineAt(line);
            const { start, end } = dateRange(document, line);
            builder.push(line, start.character, end.character - start.character, 0);
            // 本文にも同じ文字列がありうるので、行末から順に探す
            let at = text.length;
            for (const tag of [...tags].reverse()) {
              at = text.lastIndexOf(`#${tag}`, at - 1);
              builder.push(line, at, tag.length + 1, 1);
            }
          }
          return builder.build();
        },
      },
      legend,
    ),
    // 省略形や期間で書いた終了日を、その場で確認できるようにする
    vscode.languages.registerHoverProvider(selector, {
      provideHover(document, position) {
        const event = parseEvents(document.getText()).events.find(({ line }) => line === position.line);
        if (!event) return;
        const range = dateRange(document, position.line);
        if (!range.contains(position)) return;
        return new vscode.Hover(describeDates(event.start, event.end), range);
      },
    }),
    vscode.languages.registerCompletionItemProvider(selector, {
      provideCompletionItems: () =>
        SNIPPETS.map(([prefix, body, detail]) => {
          const item = new vscode.CompletionItem(prefix, vscode.CompletionItemKind.Snippet);
          item.insertText = new vscode.SnippetString(body);
          item.detail = detail;
          return item;
        }),
    }),
  );
}
