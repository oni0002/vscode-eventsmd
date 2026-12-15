import * as vis from 'vis-timeline/standalone';
import type { DataSet as VisDataSet } from 'vis-data';
import type { DataGroup, DataItem, TimelineOptions } from 'vis-timeline/standalone';
import '@vscode/codicons/dist/codicon.css';
import './style.css';
import type { HostMessage, ViewState, WebviewMessage } from '../messages';
import type { Note, TimelineEvent } from '../parser';

// standalone の型定義は DataSet を export していない。vis-data から実体を取ると二重に読み込まれる
const { DataSet, Timeline } = vis as typeof vis & { DataSet: typeof VisDataSet };

declare function acquireVsCodeApi(): {
  postMessage(message: WebviewMessage): void;
  getState(): ViewState | undefined;
  setState(state: ViewState): void;
};

const vscode = acquireVsCodeApi();
// getState は非表示からの復帰用で、閉じて開き直したときは拡張側に保存した分を使う
const state: ViewState = vscode.getState() ??
  JSON.parse(document.body.dataset.state ?? 'null') ?? { query: '', tags: [], collapsed: [] };
const save = () => {
  vscode.setState(state);
  vscode.postMessage({ type: 'state', state });
};

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const search = $<HTMLInputElement>('search');
const tagMenu = $('tags');
const filterButton = $<HTMLButtonElement>('filter');
const popupBox = $('popup');
const hint = $('hint');
const foldButton = $('fold');
const scroller = $('scroll');
const errorText = $('error');

let sections: string[] = [];
let events: TimelineEvent[] = [];
/** 出しているポップアップ。pinned はクリックで固定した状態 */
let popup: { key: string; line: number; pinned: boolean } | undefined;
let popupTimer: ReturnType<typeof setTimeout> | undefined;
/** ポップアップの位置決めに使う、項目ごとの描画要素 */
const contents = new Map<number, HTMLElement>();
/** 絞り込み中だけの折りたたみ。普段の状態を使うと一致したイベントが隠れる */
let searchCollapsed: string[] = [];
let matched: TimelineEvent[] = [];
/** まとめバーを作ったときの 1px あたりの時間 */
let summaryScale = 0;

const items = new DataSet<DataItem>();
const groups = new DataSet<DataGroup>();

const options: TimelineOptions = {
  orientation: 'top',
  zoomKey: 'ctrlKey',
  margin: { axis: 6, item: { horizontal: 6, vertical: 5 } },
  horizontalScroll: true,
  horizontalScrollKey: 'shiftKey',
  zoomMin: 7 * 86_400_000,
  zoomMax: 200 * 365 * 86_400_000,
  groupOrder: 'order',
  format: {
    minorLabels: { day: 'D', week: 'D', month: 'MM', year: 'YYYY' },
    majorLabels: { day: 'YYYY-MM', week: 'YYYY-MM', month: 'YYYY', year: '' },
  },
};
const timeline = new Timeline($('timeline'), items, groups, options);

/** 選択状態はファイル編集で行番号がずれても保てるようにする */
const keyOf = (event: TimelineEvent) => JSON.stringify([event.section, event.start, event.title]);

const LINK = /\[([^\]]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>()、。]+)/g;
const plain = (text: string) => text.replace(/\[([^\]]+)\]\([^)\s]+\)/g, '$1');

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', ...children: (Node | string)[]) {
  const node = document.createElement(tag);
  node.className = className;
  node.append(...children);
  return node;
}

function linkify(text: string): (Node | string)[] {
  const parts: (Node | string)[] = [];
  let last = 0;
  for (const match of text.matchAll(LINK)) {
    const href = match[2] ?? match[3];
    const anchor = el('a', '', match[1] ?? href);
    anchor.href = href;
    anchor.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      vscode.postMessage({ type: 'link', href });
    });
    parts.push(text.slice(last, match.index), anchor);
    last = match.index + match[0].length;
  }
  parts.push(text.slice(last));
  return parts;
}

const noteList = (notes: Note[]): HTMLUListElement =>
  el('ul', '', ...notes.map((note) => el('li', '', ...linkify(note.text), ...(note.children.length ? [noteList(note.children)] : []))));

function localDate(text: string, offset = 0) {
  const [year, month, day] = text.split('-').map(Number);
  return new Date(year, month - 1, day + offset);
}

/** 終了日の翌日 0 時までを期間とする */
const spanOf = (event: TimelineEvent) =>
  [localDate(event.start).getTime(), localDate(event.end ?? event.start, 1).getTime()] as const;

// vis は ID をオブジェクトのキーにするので、constructor などのセクション名をそのまま渡すと壊れる
const groupId = (section: string) => `section:${section}`;

function toItem(event: TimelineEvent): DataItem {
  const label = plain(event.title);
  // vis-timeline は同じ見た目の要素を差し替えないので、作り直すと画面につながらない要素が残る
  let content = contents.get(event.line);
  if (content?.textContent !== label) contents.set(event.line, (content = el('span', '', label)));
  return {
    id: event.line,
    group: groupId(event.section),
    content: content as unknown as string,
    start: localDate(event.start),
    // update は項目を上書き合成するので、点に変わったときも end を消す
    type: event.end ? 'range' : 'point',
    end: event.end ? localDate(event.end, 1) : undefined,
  };
}

const isFiltering = () => state.query !== '' || state.tags.length > 0;
const collapsedSections = () => (isFiltering() ? searchCollapsed : state.collapsed);
function setCollapsed(next: string[]) {
  if (isFiltering()) searchCollapsed = next;
  else state.collapsed = next;
}

function scale() {
  const { start, end } = timeline.getWindow();
  const width = $('timeline').querySelector('.vis-panel.vis-center')?.clientWidth;
  return width ? (end.getTime() - start.getTime()) / width : 0;
}

/** 折りたたんだセクションは、重なる期間や近いイベントをまとめて 1 行に件数を出す */
function summaryItems(): DataItem[] {
  summaryScale = scale();
  return collapsedSections().flatMap((section) => {
    const spans = matched
      .filter((event) => event.section === section)
      .map(spanOf)
      .sort(([a], [b]) => a - b);
    const merged: { start: number; end: number; count: number }[] = [];
    for (const [start, end] of spans) {
      const last = merged.at(-1);
      // 件数が入る幅を確保し、そこに掛かるものはまとめて必ず 1 行にする。8 は vis-timeline が項目間に取る 6px より広くする
      if (last && start < Math.max(last.end, last.start + 40 * summaryScale) + 8 * summaryScale) {
        last.end = Math.max(last.end, end);
        last.count++;
      } else merged.push({ start, end, count: 1 });
    }
    return merged.map(({ start, end, count }, index) => ({
      id: `${section}#${index}`,
      group: groupId(section),
      className: 'summary',
      type: 'range',
      content: document.documentElement.lang.startsWith('ja') ? `${count}件` : String(count),
      start: new Date(start),
      end: new Date(Math.max(end, start + 36 * summaryScale)),
    }));
  });
}

function updateSummaries() {
  const next = summaryItems();
  const ids = new Set(next.map((item) => item.id));
  items.remove(items.getIds().filter((id) => typeof id === 'string' && !ids.has(id)));
  items.update(next);
}

/** 開いているセクションがあれば全部畳み、すべて畳まれていれば全部開く */
function updateFoldButton(visible: string[]) {
  const all = visible.length > 0 && visible.every((section) => collapsedSections().includes(section));
  const label = all ? 'Expand all' : 'Collapse all';
  foldButton.className = `icon codicon codicon-${all ? 'expand-all' : 'collapse-all'}`;
  foldButton.dataset.hint = label;
  foldButton.ariaLabel = label;
  foldButton.hidden = !visible.length;
  foldButton.onclick = () => {
    setCollapsed(all ? [] : visible);
    save();
    render();
  };
}

function toggleSection(section: string) {
  const list = collapsedSections();
  setCollapsed(list.includes(section) ? list.filter((s) => s !== section) : [...list, section]);
  save();
  render();
}

function render() {
  const query = state.query.toLowerCase();
  // 終了日が今日より前のものを過去とする。sv は YYYY-MM-DD で書き出す
  const today = new Date().toLocaleDateString('sv');
  const collapsed = collapsedSections();
  matched = events.filter(
    (event) =>
      plain(event.title).toLowerCase().includes(query) &&
      (!state.hidePast || (event.end ?? event.start) >= today) &&
      (!state.tags.length || event.tags.some((tag) => state.tags.includes(tag))),
  );
  const visible = new Set(matched.map((event) => event.section));

  // 全消しすると高さが一度 0 になり、縦スクロールが先頭に戻るので差分で更新する
  const groupIds = sections.map(groupId);
  groups.remove(groups.getIds().filter((id) => !groupIds.includes(String(id))));
  groups.update(
    sections.map((section, order) => ({
      id: groupId(section),
      order,
      content: el('span', '', section || '—') as unknown as string,
      // 空文字に戻す更新は vis-timeline 内部で例外になる
      className: collapsed.includes(section) ? 'collapsed' : 'expanded',
      visible: visible.has(section),
    })),
  );
  const shown = matched.filter((event) => !collapsed.includes(event.section));
  const next = [...shown.map(toItem), ...summaryItems()];
  updateFoldButton([...visible]);
  const ids = new Set(next.map((item) => item.id));
  items.remove(items.getIds().filter((id) => !ids.has(id)));
  items.update(next);

  if (popup) {
    const current = shown.find((event) => keyOf(event) === popup!.key);
    if (current) {
      popup.line = current.line;
      if (popup.pinned) timeline.setSelection(current.line);
      fillPopup(current);
    } else closePopup();
  }
}

/** 拡大率はなるべく保ち、収まらない期間のときだけ広げる */
function bringIntoView(start: number, end: number, options?: { animation: boolean }) {
  const view = timeline.getWindow();
  if (end - start < (view.end.getTime() - view.start.getTime()) * 0.8) timeline.moveTo((start + end) / 2, options);
  else timeline.setWindow(start - (end - start) * 0.1, end + (end - start) * 0.1, options);
}

function applyFilter() {
  save();
  searchCollapsed = [];
  render();
  if (!isFiltering() || !matched.length) return;

  const spans = matched.map(spanOf);
  const view = timeline.getWindow();
  const [from, to] = [view.start.getTime(), view.end.getTime()];
  if (spans.some(([start, end]) => end > from && start < to)) return;

  bringIntoView(Math.min(...spans.map(([start]) => start)), Math.max(...spans.map(([, end]) => end)));
}

function showEvent(line: number) {
  const event = eventAt(line);
  if (!event) return;
  // 絞り込みで隠れているときは、解除しないと見せられない
  if (!matched.includes(event)) {
    state.query = search.value = '';
    state.tags = [];
    state.hidePast = false;
    renderTagMenu();
  }
  setCollapsed(collapsedSections().filter((section) => section !== event.section));
  save();
  render();

  bringIntoView(...spanOf(event), { animation: false });
  openPopup(event, true);
  timeline.setSelection(line);

  // 行の高さと項目の段は、描画のあとで決まる
  setTimeout(() => {
    const rect = contents.get(line)?.closest('.vis-item')?.getBoundingClientRect();
    if (!rect) return;
    const area = scroller.getBoundingClientRect();
    scroller.scrollTop += rect.top - area.top - (area.height + axisHeight() - rect.height) / 2;
    placePopup();
  }, 100);
}

function fillPopup(event: TimelineEvent) {
  const open = el('button', 'icon codicon codicon-go-to-file');
  open.dataset.hint = open.ariaLabel = 'Open in editor';
  open.addEventListener('click', () => vscode.postMessage({ type: 'open', line: event.line }));
  popupBox.replaceChildren(
    el('div', 'head', el('h2', '', ...linkify(event.title)), open),
    el('div', 'date', event.end ? `${event.start} - ${event.end}` : event.start),
    el('div', 'tags', ...event.tags.map((tag) => el('span', 'tag', tag))),
    ...(event.notes.length ? [noteList(event.notes)] : []),
  );
}

const axisHeight = () => $('timeline').querySelector<HTMLElement>('.vis-panel.vis-top')?.offsetHeight ?? 0;

/** 項目の上下のうち広い側に出し、高さもそこに収めて項目を隠さない */
function placePopup() {
  if (!popup) return;
  const item = contents.get(popup.line)?.closest('.vis-item');
  const area = scroller.getBoundingClientRect();
  const rect = item?.getBoundingClientRect();
  // スクロールで画面外に出た間は隠し、戻ったらまた出す
  popupBox.hidden = !rect || rect.bottom < area.top + axisHeight() || rect.top > area.bottom || rect.right < area.left || rect.left > area.right;
  if (popupBox.hidden) return;

  const below = area.bottom - rect!.bottom - 8;
  const above = rect!.top - area.top - 8;
  popupBox.style.maxHeight = '';
  const downward = popupBox.offsetHeight <= below || below >= above;
  popupBox.style.maxHeight = `min(320px, ${downward ? below : above}px)`;
  popupBox.style.left = `${Math.max(4, Math.min(area.width - popupBox.offsetWidth - 4, rect!.left - area.left))}px`;
  popupBox.style.top = `${downward ? rect!.bottom - area.top + 4 : rect!.top - area.top - popupBox.offsetHeight - 4}px`;
}

function openPopup(event: TimelineEvent, pinned: boolean) {
  clearTimeout(popupTimer);
  popup = { key: keyOf(event), line: event.line, pinned };
  fillPopup(event);
  placePopup();
  popupBox.scrollTop = 0;
}

function closePopup() {
  clearTimeout(popupTimer);
  if (popup?.pinned) timeline.setSelection([]);
  popup = undefined;
  popupBox.hidden = true;
}

/** ホバーで出したものは、マウスが少し外れただけでは消さない */
function closeHoverPopupLater() {
  clearTimeout(popupTimer);
  if (popup && !popup.pinned) popupTimer = setTimeout(closePopup, 250);
}

function renderTagMenu() {
  const all = [...new Set(events.flatMap((event) => event.tags))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  // ファイルから消えたタグが選択に残ると、解除する手段がなくなる
  state.tags = state.tags.filter((tag) => all.includes(tag));

  const active = state.tags.length > 0 || Boolean(state.hidePast);
  filterButton.className = `icon codicon codicon-${active ? 'filter-filled' : 'filter'}`;
  filterButton.dataset.hint = [
    'Filter',
    ...(state.tags.length ? [`tags: ${state.tags.join(', ')}`] : []),
    ...(state.hidePast ? ['past events hidden'] : []),
  ].join(', ');
  filterButton.dataset.count = state.tags.length ? String(state.tags.length) : '';

  const row = (label: string, checked: boolean, apply: () => void) => {
    const button = el('button', 'row', el('span', 'codicon codicon-check'), label);
    button.setAttribute('role', 'menuitemcheckbox');
    button.setAttribute('aria-checked', String(checked));
    button.dataset.row = label;
    button.addEventListener('click', () => {
      apply();
      renderTagMenu();
      applyFilter();
      // 作り直すとフォーカスが外れ、キーボードで続けて選べなくなる
      [...tagMenu.querySelectorAll('button')].find((b) => b.dataset.row === label)?.focus();
    });
    return button;
  };
  tagMenu.replaceChildren(
    row('Hide past events', Boolean(state.hidePast), () => (state.hidePast = !state.hidePast)),
    ...(all.length ? [el('hr')] : []),
    ...all.map((tag) => {
      const checked = state.tags.includes(tag);
      return row(tag, checked, () => (state.tags = checked ? state.tags.filter((t) => t !== tag) : [...state.tags, tag]));
    }),
    ...(active
      ? [
          el('hr'),
          row('Clear filter', false, () => {
            state.tags = [];
            state.hidePast = false;
          }),
        ]
      : []),
  );
}

function toggleTagMenu(open: boolean) {
  tagMenu.hidden = !open;
  filterButton.setAttribute('aria-expanded', String(open));
}
filterButton.addEventListener('click', () => toggleTagMenu(Boolean(tagMenu.hidden)));
// vis-timeline がイベントを止めることがあるので、capture で先に受け取る
document.addEventListener(
  'pointerdown',
  ({ target }) => {
    if (!tagMenu.contains(target as Node) && target !== filterButton) toggleTagMenu(false);
    // 拡大縮小してもポップアップは残す
    if (![popupBox, scroller, $('zoom')].some((area) => area.contains(target as Node))) closePopup();
  },
  true,
);
document.addEventListener('keydown', ({ key }) => {
  if (key !== 'Escape') return;
  if (!tagMenu.hidden) {
    toggleTagMenu(false);
    filterButton.focus();
  } else closePopup();
});
// エディタ側をクリックしたときは pointerdown が届かない
window.addEventListener('blur', () => {
  toggleTagMenu(false);
  closePopup();
});

search.value = state.query;
search.addEventListener('input', () => {
  state.query = search.value;
  applyFilter();
});
$('fit').addEventListener('click', () => timeline.fit());
$('today').addEventListener('click', () => timeline.moveTo(Date.now()));
// zoomIn と zoomOut は同じ値で打ち消し合う
$('zoom-in').addEventListener('click', () => timeline.zoomIn(0.5));
$('zoom-out').addEventListener('click', () => timeline.zoomOut(0.5));

const eventAt = (id: unknown) => events.find((event) => event.line === id);

let pressed = { x: 0, y: 0, top: 0 };
$('timeline').addEventListener(
  'pointerdown',
  ({ pageX, pageY }) => {
    pressed = { x: pageX, y: pageY, top: scroller.scrollTop };
    // vis-timeline が既定の動作を止めるため、自分で取らないと Esc が届かず、エディタを押しても閉じられない
    window.focus();
  },
  true,
);

// vis-timeline のドラッグは横移動だけなので、縦は自分で動かす
$('timeline').addEventListener(
  'pointermove',
  ({ buttons, pageY }) => {
    if (buttons & 1) scroller.scrollTop = pressed.top + pressed.y - pageY;
  },
  true,
);
// 縦のホイールは vis-timeline に渡すと横移動になる
$('timeline').addEventListener(
  'wheel',
  (event) => {
    if (!event.ctrlKey && !event.shiftKey && Math.abs(event.deltaY) >= Math.abs(event.deltaX)) event.stopPropagation();
  },
  true,
);

timeline.on('click', (props) => {
  // 移動のドラッグを離したときにも click が来る
  if (Math.hypot(props.pageX - pressed.x, props.pageY - pressed.y) > 4) return;
  const event = props.what === 'item' ? eventAt(props.item) : undefined;
  if (event) return openPopup(event, true);
  // まとめバーを押したときも展開する
  if (props.what !== 'group-label' && props.what !== 'item') return closePopup();
  // 固定した見出しから折りたたむと畳んだ行が画面の上に残るので、先にセクションの先頭へ戻す
  const row = (props.event.target as Element).closest('.vis-label');
  const above = row ? row.getBoundingClientRect().top - scroller.getBoundingClientRect().top - axisHeight() : 0;
  if (above < 0) scroller.scrollTop += above;
  toggleSection(String(props.group).slice(groupId('').length));
});
timeline.on('doubleClick', (props) => {
  if (props.what === 'item' && typeof props.item === 'number') vscode.postMessage({ type: 'open', line: props.item });
});
timeline.on('itemover', (props) => {
  if (popup?.pinned) return;
  clearTimeout(popupTimer);
  const event = eventAt(props.item);
  if (event && keyOf(event) !== popup?.key) popupTimer = setTimeout(() => openPopup(event, false), 300);
});
timeline.on('itemout', closeHoverPopupLater);
popupBox.addEventListener('mouseenter', () => clearTimeout(popupTimer));
popupBox.addEventListener('mouseleave', closeHoverPopupLater);
scroller.addEventListener('scroll', placePopup);
// 件数が少なくても、目盛り線とドラッグできる範囲を下まで広げる
new ResizeObserver(() => timeline.setOptions({ minHeight: scroller.clientHeight })).observe(scroller);

timeline.on('changed', () => {
  // 固定した見出しを日付の軸の下に置く
  $('timeline').style.setProperty('--axis', `${axisHeight()}px`);
  $('timeline').style.setProperty('--side', `${$('timeline').querySelector<HTMLElement>('.vis-panel.vis-left')!.offsetWidth}px`);
  placePopup();
  // 拡大率や表示幅が変わると、まとめ方が変わる
  if (scale() !== summaryScale) updateSummaries();
});

// title 属性は見た目を変えられないので、ヒントは自前で出す
let hintTimer: ReturnType<typeof setTimeout> | undefined;
function hideHint() {
  clearTimeout(hintTimer);
  hint.hidden = true;
}

function hintTarget(target: Element) {
  const button = target.closest<HTMLElement>('[data-hint]');
  if (button) return { anchor: button, text: button.dataset.hint! };
  // 見出しは省略されているときだけ全文を出す
  const label = target.closest('.vis-labelset .vis-label');
  const inner = label?.querySelector<HTMLElement>('.vis-inner');
  if (label && inner && inner.scrollWidth > inner.clientWidth) return { anchor: inner, text: inner.textContent! };
}

document.addEventListener('mouseover', ({ target }) => {
  hideHint();
  const found = hintTarget(target as Element);
  if (!found) return;
  hintTimer = setTimeout(() => {
    hint.textContent = found.text;
    hint.hidden = false;
    const rect = found.anchor.getBoundingClientRect();
    const below = rect.bottom + 4;
    hint.style.top = `${below + hint.offsetHeight < window.innerHeight ? below : rect.top - hint.offsetHeight - 4}px`;
    hint.style.left = `${Math.max(4, Math.min(window.innerWidth - hint.offsetWidth - 4, rect.left))}px`;
  }, 500);
});
document.documentElement.addEventListener('mouseleave', hideHint);
for (const type of ['pointerdown', 'wheel', 'keydown']) document.addEventListener(type, hideHint, true);
timeline.on('rangechanged', (props) => {
  state.window = { start: props.start.getTime(), end: props.end.getTime() };
  save();
});

// 開始と終了を options で渡すと、同じ範囲の再設定では rangechanged が起きず、vis-timeline が非表示のまま残る
const savedWindow = state.window;
let placed = false;

window.addEventListener('message', ({ data }: MessageEvent<HostMessage>) => {
  errorText.hidden = data.type !== 'error';
  if (data.type === 'error') {
    errorText.textContent = data.message;
    sections = [];
    events = [];
    render();
    return;
  }
  ({ sections, events } = data);
  renderTagMenu();
  render();
  if (!placed && events.length) {
    placed = true;
    if (savedWindow) timeline.setWindow(savedWindow.start, savedWindow.end, { animation: false });
    else timeline.fit({ animation: false });
  }
  if (data.reveal !== undefined) showEvent(data.reveal);
});

vscode.postMessage({ type: 'ready' });
