function finite(value, fallback = 0) {
    return Number.isFinite(value) ? value : fallback;
}
export function visibleRange({ total, scrollTop, viewportHeight, rowHeight, overscan }) {
    const count = Math.max(0, Math.floor(finite(total)));
    const height = Math.max(1, finite(rowHeight, 1));
    const viewport = Math.max(0, finite(viewportHeight));
    const extra = Math.max(0, Math.floor(finite(overscan)));
    const firstVisible = Math.min(count, Math.max(0, Math.floor(Math.max(0, finite(scrollTop)) / height)));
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
export function centeredScrollTop({ index, total, viewportHeight, rowHeight }) {
    const count = Math.max(0, Math.floor(finite(total)));
    if (count === 0)
        return 0;
    const height = Math.max(1, finite(rowHeight, 1));
    const viewport = Math.max(0, finite(viewportHeight));
    const target = Math.min(count - 1, Math.max(0, Math.floor(finite(index))));
    const centered = target * height - (viewport - height) / 2;
    return Math.max(0, Math.min(centered, count * height - viewport));
}
export function createVirtualList({ viewport, layer, spacer, rowHeight = 24, overscan = 12, createRow, updateRow }) {
    let items = [];
    let frame = 0;
    let pendingScrollIndex = null;
    const active = new Map();
    const pool = [];
    const release = (index) => {
        const row = active.get(index);
        if (!row)
            return;
        active.delete(index);
        row.remove();
        pool.push(row);
    };
    const render = () => {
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
            if (index < range.start || index >= range.end)
                release(index);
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
            updateRow(row, items[index], index);
        }
        layer.append(fragment);
    };
    const schedule = () => {
        if (frame)
            return;
        frame = requestAnimationFrame(render);
    };
    viewport.addEventListener("scroll", schedule, { passive: true });
    const resizeObserver = typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(schedule);
    resizeObserver?.observe(viewport);
    return {
        setItems(nextItems, { preserveScroll = false } = {}) {
            if (frame)
                cancelAnimationFrame(frame);
            frame = 0;
            pendingScrollIndex = null;
            items = nextItems;
            for (const index of [...active.keys()])
                release(index);
            if (!preserveScroll)
                viewport.scrollTop = 0;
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
            if (frame)
                cancelAnimationFrame(frame);
            for (const index of [...active.keys()])
                release(index);
        }
    };
}
