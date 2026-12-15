export interface Note {
  text: string;
  children: Note[];
}

export interface TimelineEvent {
  /** 0 始まり */
  line: number;
  section: string;
  start: string;
  /** この日を含む */
  end?: string;
  title: string;
  tags: string[];
  notes: Note[];
}

export interface ParseError {
  line: number;
  message: string;
}

export interface ParseResult {
  sections: string[];
  events: TimelineEvent[];
  errors: ParseError[];
}

const EVENT = /^(\d{4}-\d{2}-\d{2})(?:\/(\d{4}-\d{2}-\d{2}|\d+[dwMy]|(?:\d{1,2}-)?\d{1,2}))?\s*:\s*(.*)$/;
// 本文中の「#12」などをタグにしないよう、行末に並ぶものだけを対象にする
const TRAILING_TAGS = /(?:(?:^|\s+)#[^\s#]+)+$/;

function toDate(text: string): Date | undefined {
  const date = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(text) ? date : undefined;
}

/** 開始日を 1 日目と数えるので、加算後に 1 日戻す */
function addDuration(start: Date, duration: string): Date {
  const n = Number(duration.slice(0, -1));
  const unit = duration.slice(-1);
  const end = new Date(start);
  if (unit === 'd') end.setUTCDate(end.getUTCDate() + n);
  else if (unit === 'w') end.setUTCDate(end.getUTCDate() + n * 7);
  else {
    const day = end.getUTCDate();
    end.setUTCMonth(end.getUTCMonth() + (unit === 'M' ? n : n * 12));
    // 移動先の月に同じ日がないと翌月へあふれるので、移動先の月の末日で止める
    if (end.getUTCDate() !== day) end.setUTCDate(0);
  }
  end.setUTCDate(end.getUTCDate() - 1);
  return end;
}

/** 省略した終了日 (MM-DD か DD) は、開始日以降で最初に来るその日付にする。ない日付は飛ばす */
function nextDate(start: Date, text: string): Date | undefined {
  const [day, month] = text.split('-').map(Number).reverse();
  // 02-29 は 2096 年から 2104 年のように 8 年空くことがある
  for (let i = 0; i <= 8 * 12; i++) {
    const date = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + i, day));
    if (date >= start && date.getUTCDate() === day && (!month || date.getUTCMonth() === month - 1)) return date;
  }
}

function toEnd(start: Date, text: string): Date | undefined {
  const end = /[dwMy]$/.test(text) ? addDuration(start, text) : text.length === 10 ? toDate(text) : nextDate(start, text);
  // 巨大な期間は Date の範囲を超え、toISOString が例外になる
  return end && end.getUTCFullYear() <= 9999 ? end : undefined;
}

export function parseEvents(source: string): ParseResult {
  const sections: string[] = [];
  const events: TimelineEvent[] = [];
  const errors: ParseError[] = [];
  let section = '';
  let current: TimelineEvent | undefined;
  let stack: { indent: number; note: Note }[] = [];
  let fence: string | undefined;

  source.split(/\r?\n/).forEach((text, line) => {
    const nested = current && /^(\s+)(?:[-*+]\s+)?(\S.*?)\s*$/.exec(text);
    if (nested) {
      const indent = nested[1].length;
      const note: Note = { text: nested[2], children: [] };
      while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
      (stack.at(-1)?.note.children ?? current!.notes).push(note);
      stack.push({ indent, note });
      return;
    }
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(text)?.[1];
    if (fence) {
      if (marker?.startsWith(fence)) fence = undefined;
      return;
    }
    if (marker) {
      fence = marker;
      current = undefined;
      return;
    }
    if (!text.trim()) return;
    current = undefined;
    stack = [];

    const heading = /^##\s+(.*?)\s*$/.exec(text);
    if (heading) {
      section = heading[1];
      if (!sections.includes(section)) sections.push(section);
      return;
    }
    const item = /^[-*+]\s+(.*?)\s*$/.exec(text);
    if (!item) return;

    const match = EVENT.exec(item[1]);
    if (!match) {
      // メモの箇条書きは黙って無視し、年で始まるものだけを打ち間違いとみなす
      if (/^\d{4}[-/.]/.test(item[1])) errors.push({ line, message: 'Expected "- YYYY-MM-DD[/END]: title #tag"' });
      return;
    }
    const [, startText, endText, rest] = match;
    const start = toDate(startText);
    const end = start && endText ? toEnd(start, endText) : undefined;
    if (!start || (endText && !end)) {
      errors.push({ line, message: 'Invalid date' });
      return;
    }
    if (end && end < start) {
      errors.push({ line, message: 'End date is before start date' });
      return;
    }
    const tags = TRAILING_TAGS.exec(rest);
    const title = tags ? rest.slice(0, tags.index) : rest;
    if (!title) {
      errors.push({ line, message: 'Event title is required' });
      return;
    }
    // 最初の ## より前のイベントも失わないようにする
    if (!sections.includes(section)) sections.push(section);
    current = {
      line,
      section,
      start: startText,
      end: end?.toISOString().slice(0, 10),
      title,
      tags: tags ? tags[0].trim().split(/\s+/).map((tag) => tag.slice(1)) : [],
      notes: [],
    };
    events.push(current);
  });

  return { sections, events, errors };
}
