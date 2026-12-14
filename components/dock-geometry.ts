export const dockLabels = {
  sprints: 'Sprints',
  artifacts: 'Artifacts',
  teams: 'Teams',
  ideas: 'Ideas',
  pa: 'PA system',
  notifications: 'Notifications',
  operations: 'Operations',
} as const;

export type DockId = keyof typeof dockLabels;
export type DockArrangement = 'stack' | 'columns';
export type DockSide = 'left' | 'right' | 'top' | 'bottom';
export type DockRect = { x: number; y: number; width: number; height: number };
type ByPanel<T> = Partial<Record<DockId, T>>;

export const dockSides: DockSide[] = ['left', 'right', 'top', 'bottom'];
export const dockIds = Object.keys(dockLabels) as DockId[];
export const dockPositionLabels: Record<DockSide, string> = {
  left: 'Left of chat', right: 'Right of chat', top: 'Above chat', bottom: 'Below chat',
};

const GAP = 8;
const CHAT_WIDTH = 320;
const CHAT_HEIGHT = 236;
const PANEL_WIDTH = 280;
const COLUMN_WIDTH = 260;
const PANEL_HEIGHT = 144;

export type DockPreferences = {
  sides: ByPanel<DockSide>;
  arrangements: Partial<Record<DockSide, DockArrangement>>;
  order: DockId[];
  sizes: Partial<Record<DockSide, number>>;
  columnSizes: Partial<Record<'left' | 'right', number>>;
  weights: ByPanel<number>;
};

export function readDockPreferences(channelId?: string): DockPreferences {
  const defaults: DockPreferences = {
    sides: {}, arrangements: {}, order: [], sizes: {}, columnSizes: {}, weights: {},
  };
  try {
    const width = Number(localStorage.getItem(`devflow-dock-width:${channelId ?? 'chat'}`)
      ?? localStorage.getItem(`devflow-artifact-panel-width:${channelId}`));
    if (width >= PANEL_WIDTH && Number.isFinite(width)) defaults.sizes.right = width;
    const saved = JSON.parse(localStorage.getItem(dockStorageKey(channelId)) ?? 'null');
    if (!saved) return defaults;
    for (const id of dockIds) {
      const side = saved.sides?.[id];
      const weight = saved.weights?.[id];
      if (dockSides.includes(side)) defaults.sides[id] = side;
      if (Number.isFinite(weight) && weight > 0) defaults.weights[id] = weight;
    }
    const savedOrder: DockId[] = Array.isArray(saved.order) ? saved.order : [];
    defaults.order = [...new Set(savedOrder)].filter(id => dockIds.includes(id));
    // Version one persisted its default order even without a reorder.
    if (!saved.arrangements && defaults.order.join() === dockIds.join()) defaults.order = [];
    for (const side of dockSides) {
      const arrangement = saved.arrangements?.[side];
      if (arrangement === 'stack' || arrangement === 'columns') defaults.arrangements[side] = arrangement;
      const size = saved.sizes?.[side];
      if (Number.isFinite(size) && size >= 0) defaults.sizes[side] = size;
      if (side === 'left' || side === 'right') {
        const columnSize = saved.columnSizes?.[side];
        if (Number.isFinite(columnSize) && columnSize >= 0) defaults.columnSizes[side] = columnSize;
      }
    }
  } catch { /* The layout remains usable without storage. */ }
  return defaults;
}

export function dockStorageKey(channelId?: string) {
  return `devflow-dock-layout:${channelId ?? 'chat'}`;
}

export type DockTarget = {
  side: DockSide;
  near?: DockId;
  after?: boolean;
  arrangement?: DockArrangement;
};

function panelOrder(preferences: DockPreferences, open: ByPanel<boolean>): DockId[] {
  return [...new Set([...preferences.order, ...Object.keys(open) as DockId[], ...dockIds])];
}

export function dockAt(preferences: DockPreferences, id: DockId, target: DockTarget, open: ByPanel<boolean>): DockPreferences {
  const sides = { ...preferences.sides, [id]: target.side };
  const arrangements = target.arrangement
    ? { ...preferences.arrangements, [target.side]: target.arrangement }
    : preferences.arrangements;
  if (!target.near) return { ...preferences, sides, arrangements };
  const order = panelOrder(preferences, open).filter(panel => panel !== id);
  order.splice(order.indexOf(target.near) + (target.after ? 1 : 0), 0, id);
  return { ...preferences, sides, order, arrangements };
}

export type DockDivider = {
  id: string;
  label: string;
  rect: DockRect;
  axis: 'x' | 'y';
  size: number;
  min: number;
  max: number;
  direction: 1 | -1;
  resize: (size: number) => DockPreferences;
};

function fitPair(first: number, second: number, minFirst: number, minSecond: number, room: number) {
  const extraFirst = Math.max(0, first - minFirst);
  const extraSecond = Math.max(0, second - minSecond);
  const extra = extraFirst + extraSecond;
  const share = extra > 0 ? Math.min(1, Math.max(0, room - minFirst - minSecond) / extra) : 0;
  return [minFirst + extraFirst * share, minSecond + extraSecond * share];
}

export function measureDock(width: number, height: number, open: ByPanel<boolean>, preferences: DockPreferences, maximized: DockId | null) {
  const narrow = width < CHAT_WIDTH + 2 * (PANEL_WIDTH + GAP);
  const groups: Record<DockSide, DockId[]> = { left: [], right: [], top: [], bottom: [] };
  const panels: ByPanel<DockRect> = {};
  const sides: ByPanel<DockSide> = {};
  const dividers: DockDivider[] = [];
  const vertical: Record<DockSide, boolean> = { left: true, right: true, top: false, bottom: false };

  for (const id of panelOrder(preferences, open)) {
    if (!open[id]) continue;
    const requested = preferences.sides[id] ?? 'right';
    const side = narrow && (requested === 'left' || requested === 'right') ? 'bottom' : requested;
    sides[id] = side;
    groups[side].push(id);
  }

  if (maximized) {
    const rect = { x: 0, y: 0, width, height };
    panels[maximized] = rect;
    return { narrow, height, chat: rect, panels, sides, vertical, dividers };
  }

  const has = (side: DockSide) => groups[side].length > 0;
  const gap = (side: DockSide) => has(side) ? GAP : 0;
  const minimumHeight = (side: DockSide) => {
    const count = groups[side].length;
    return count ? (vertical[side] ? count * PANEL_HEIGHT + (count - 1) * GAP : PANEL_HEIGHT) : 0;
  };

  vertical.top = vertical.bottom = narrow;
  const sideMinimum = (side: 'left' | 'right') => vertical[side]
    ? (has(side) ? PANEL_WIDTH : 0)
    : groups[side].length * COLUMN_WIDTH + (groups[side].length - 1) * GAP;
  if (!narrow) {
    // Honor an explicit column layout before any automatic layout on the opposite side.
    const preferred = preferences.arrangements.left === 'columns' ? ['left', 'right'] as const : ['right', 'left'] as const;
    for (const side of preferred) {
      if (groups[side].length < 2 || preferences.arrangements[side] === 'stack') continue;
      vertical[side] = false;
      if (sideMinimum('left') + sideMinimum('right') + CHAT_WIDTH + gap('left') + gap('right') > width) vertical[side] = true;
    }
  }
  const columnCount = (side: 'left' | 'right') => has(side) ? vertical[side] ? 1 : groups[side].length : 0;
  const totalColumns = 1 + columnCount('left') + columnCount('right');
  const requested = (side: DockSide, fallback: number) => has(side) ? preferences.sizes[side] ?? fallback : 0;
  const sideWidth = (side: 'left' | 'right') => vertical[side] ? requested(side, 420)
    : preferences.columnSizes[side] ?? width * columnCount(side) / totalColumns;
  const [left, right] = fitPair(sideWidth('left'), sideWidth('right'),
    sideMinimum('left'), sideMinimum('right'), width - CHAT_WIDTH - gap('left') - gap('right'));
  const middleMinimum = Math.max(CHAT_HEIGHT, minimumHeight('left'), minimumHeight('right'));
  const minTop = minimumHeight('top');
  const minBottom = minimumHeight('bottom');
  const preferredTop = requested('top', Math.max(300, minTop + 96));
  const preferredBottom = requested('bottom', Math.max(300, minBottom + 96));
  const stackedMinimum = (side: DockSide, min: number) => narrow && groups[side].length > 1 ? min + 96 : min;
  const fullHeight = Math.max(height, stackedMinimum('top', minTop) + stackedMinimum('bottom', minBottom)
    + middleMinimum + gap('top') + gap('bottom'));
  const [top, bottom] = fitPair(preferredTop, preferredBottom,
    minTop, minBottom, fullHeight - middleMinimum - gap('top') - gap('bottom'));
  const chat: DockRect = {
    x: (has('left') ? left : 0) + gap('left'),
    y: top + gap('top'),
    width: width - (has('left') ? left : 0) - (has('right') ? right : 0) - gap('left') - gap('right'),
    height: fullHeight - top - bottom - gap('top') - gap('bottom'),
  };
  const railRects: Record<DockSide, DockRect> = {
    left: { x: 0, y: chat.y, width: left, height: chat.height },
    right: { x: width - right, y: chat.y, width: right, height: chat.height },
    top: { x: 0, y: 0, width, height: top },
    bottom: { x: 0, y: fullHeight - bottom, width, height: bottom },
  };

  for (const side of dockSides) {
    const ids = groups[side];
    if (!ids.length) continue;
    const rail = railRects[side];
    const sideRail = side === 'left' || side === 'right';
    const beforeChat = side === 'left' || side === 'top';
    const axis = sideRail ? 'x' : 'y';
    const size = sideRail ? rail.width : rail.height;
    const min = sideRail ? sideMinimum(side) : minimumHeight(side);
    const rest = sideRail ? chat.width - CHAT_WIDTH : chat.height - middleMinimum;
    const dividerRect = sideRail
      ? { x: beforeChat ? chat.x - GAP : chat.x + chat.width, y: rail.y, width: GAP, height: rail.height }
      : { x: rail.x, y: beforeChat ? chat.y - GAP : chat.y + chat.height, width: rail.width, height: GAP };
    if (rest > 0 || size > min) {
      dividers.push({
        id: side, label: `Resize ${side} dock`, rect: dividerRect, axis, size, min, max: size + rest,
        direction: beforeChat ? 1 : -1,
        resize: next => sideRail && !vertical[side]
          ? { ...preferences, columnSizes: { ...preferences.columnSizes, [side]: next } }
          : { ...preferences, sizes: { ...preferences.sizes, [side]: next } },
      });
    }

    const stack = vertical[side];
    const length = (stack ? rail.height : rail.width) - GAP * (ids.length - 1);
    const minimum = stack ? PANEL_HEIGHT : Math.min(COLUMN_WIDTH, Math.floor(length / ids.length));
    const extra = Math.max(0, length - minimum * ids.length);
    const weight = (id: DockId) => preferences.weights[id] ?? 1;
    const totalWeight = ids.reduce((sum, id) => sum + weight(id), 0);
    const sizes = ids.map(id => minimum + extra * weight(id) / totalWeight);
    let offset = 0;
    for (const [index, id] of ids.entries()) {
      const size = sizes[index];
      panels[id] = stack
        ? { ...rail, y: rail.y + offset, height: size }
        : { ...rail, x: rail.x + offset, width: size };
      offset += size;
      const nextId = ids[index + 1];
      if (nextId && size + sizes[index + 1] > 2 * minimum + 1) {
        const pair = size + sizes[index + 1];
        const pairWeight = weight(id) + weight(nextId);
        dividers.push({
          id: `${side}-${id}-${nextId}`,
          label: `Resize ${dockLabels[id]} and ${dockLabels[nextId]}`,
          rect: stack
            ? { ...rail, y: rail.y + offset, height: GAP }
            : { ...rail, x: rail.x + offset, width: GAP },
          axis: stack ? 'y' : 'x', size, min: minimum, max: pair - minimum, direction: 1,
          resize: next => {
            const share = (next - minimum) / (pair - 2 * minimum);
            return { ...preferences, weights: { ...preferences.weights,
              [id]: pairWeight * Math.max(0.001, share), [nextId]: pairWeight * Math.max(0.001, 1 - share),
            } };
          },
        });
      }
      offset += GAP;
    }
  }

  return { narrow, height: fullHeight, chat, panels, sides, vertical, dividers };
}
