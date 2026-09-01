interface VirtualGeometry {
  readonly total: number;
  readonly viewportHeight: number;
  readonly rowHeight: number;
}

interface VisibleRangeOptions extends VirtualGeometry {
  readonly scrollTop: number;
  readonly overscan: number;
}

interface ScrollTargetOptions extends VirtualGeometry {
  readonly index: number;
}

export interface VirtualList<T> {
  readonly setItems: (
    nextItems: readonly T[],
    options?: { readonly preserveScroll?: boolean }
  ) => void;
  readonly scrollToIndex: (index: number) => void;
  readonly refresh: () => void;
  readonly renderedCount: () => number;
  readonly destroy: () => void;
}

interface VirtualListOptions<T> {
  readonly viewport: HTMLElement;
  readonly layer: HTMLElement;
  readonly spacer: HTMLElement;
  readonly rowHeight?: number;
  readonly overscan?: number;
  readonly createRow: () => HTMLElement;
  readonly updateRow: (row: HTMLElement, item: T, index: number) => void;
}

function finite(value: number, fallback = 0): number {
  return Number.isFinite(value) ? value : fallback;
}

export function visibleRange({
  total,
  scrollTop,
  viewportHeight,
  rowHeight,
  overscan
}: VisibleRangeOptions): {
  readonly start: number;
  readonly end: number;
  readonly offsetTop: number;
  readonly totalHeight: number;
} {
  const count = Math.max(0, Math.floor(finite(total)));
  const height = Math.max(1, finite(rowHeight, 1));
  const viewport = Math.max(0, finite(viewportHeight));
  const extra = Math.max(0, Math.floor(finite(overscan)));
  const firstVisible = Math.min(
    count,
    Math.max(0, Math.floor(Math.max(0, finite(scrollTop)) / height))
  );
  const visibleCount = Math.ceil(viewport / height);
  const start = Math.max(0, firstVisible - extra);
  const end = Math.min(count, firstVisible + visibleCount + extra);
  return {
    start,
    end,
    offsetTop: start * height,
    totalHeight: count * height
  };
}

export function centeredScrollTop({
  index,
  total,
  viewportHeight,
  rowHeight
}: ScrollTargetOptions): number {
  const count = Math.max(0, Math.floor(finite(total)));
  if (count === 0) return 0;
  const height = Math.max(1, finite(rowHeight, 1));
  const viewport = Math.max(0, finite(viewportHeight));
  const target = Math.min(count - 1, Math.max(0, Math.floor(finite(index))));
  const centered = target * height - (viewport - height) / 2;
  return Math.max(0, Math.min(centered, count * height - viewport));
}

export function createVirtualList<T>({
  viewport,
  layer,
  spacer,
  rowHeight = 24,
  overscan = 12,
  createRow,
  updateRow
}: VirtualListOptions<T>): VirtualList<T> {
  let items: readonly T[] = [];
  let frame = 0;
  let pendingScrollIndex: number | null = null;
  const active = new Map<number, HTMLElement>();
  const pool: HTMLElement[] = [];

  const release = (index: number): void => {
    const row = active.get(index);
    if (!row) return;
    active.delete(index);
    row.remove();
    pool.push(row);
  };

  const render = (): void => {
    frame = 0;
    if (pendingScrollIndex !== null) {
      viewport.scrollTop = centeredScrollTop({
        index: pendingScrollIndex,
        total: items.length,
        viewportHeight: viewport.clientHeight,
        rowHeight
      });
      pendingScrollIndex = null;
    }
    const range = visibleRange({
      total: items.length,
      scrollTop: viewport.scrollTop,
      viewportHeight: viewport.clientHeight,
      rowHeight,
      overscan
    });
    spacer.style.height = `${range.totalHeight}px`;
    for (const index of active.keys()) {
      if (index < range.start || index >= range.end) release(index);
    }
    const fragment = document.createDocumentFragment();
    for (let index = range.start; index < range.end; index += 1) {
      let row = active.get(index);
      if (!row) {
        row = pool.pop() ?? createRow();
        active.set(index, row);
        fragment.append(row);
      }
      row.style.transform = `translateY(${index * rowHeight}px)`;
      updateRow(row, items[index]!, index);
    }
    layer.append(fragment);
  };

  const schedule = (): void => {
    if (frame) return;
    frame = requestAnimationFrame(render);
  };
  viewport.addEventListener("scroll", schedule, { passive: true });
  const resizeObserver = typeof ResizeObserver === "undefined"
    ? null
    : new ResizeObserver(schedule);
  resizeObserver?.observe(viewport);

  return {
    setItems(nextItems, { preserveScroll = false } = {}) {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      pendingScrollIndex = null;
      items = nextItems;
      for (const index of [...active.keys()]) release(index);
      if (!preserveScroll) viewport.scrollTop = 0;
      render();
    },
    scrollToIndex(index) {
      pendingScrollIndex = index;
      schedule();
    },
    refresh: schedule,
    renderedCount: () => active.size,
    destroy() {
      viewport.removeEventListener("scroll", schedule);
      resizeObserver?.disconnect();
      if (frame) cancelAnimationFrame(frame);
      for (const index of [...active.keys()]) release(index);
    }
  };
}
