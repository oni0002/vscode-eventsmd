import type { ParseResult } from './parser';

/** タイムラインを閉じても残す表示状態 */
export interface ViewState {
  query: string;
  tags: string[];
  collapsed: string[];
  window?: { start: number; end: number };
  hidePast?: boolean;
}

export type HostMessage =
  /** reveal はエディタから指定されたイベントの行 */
  | ({ type: 'data'; reveal?: number } & Pick<ParseResult, 'sections' | 'events'>)
  | { type: 'error'; message: string };

export type WebviewMessage =
  | { type: 'ready' }
  | { type: 'open'; line: number }
  | { type: 'link'; href: string }
  | { type: 'state'; state: ViewState };
