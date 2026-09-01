function numberVariable(workspace, name, fallback) {
    const parsed = Number.parseFloat(getComputedStyle(workspace).getPropertyValue(name));
    return Number.isFinite(parsed) ? parsed : fallback;
}
export function setupSplitters(workspace) {
    try {
        const saved = JSON.parse(localStorage.getItem("req-trace-pane-widths") ?? "null");
        if (typeof saved?.navigation === "number") {
            workspace.style.setProperty("--nav-width", `${saved.navigation}px`);
        }
        if (typeof saved?.dump === "number") {
            workspace.style.setProperty("--dump-width", `${saved.dump}px`);
        }
    }
    catch {
        // Storage is optional; default CSS widths remain usable.
    }
    const save = () => {
        try {
            localStorage.setItem("req-trace-pane-widths", JSON.stringify({
                navigation: numberVariable(workspace, "--nav-width", 292),
                dump: numberVariable(workspace, "--dump-width", 600)
            }));
        }
        catch {
            // Private browsing can reject writes without affecting resizing.
        }
    };
    const resize = (kind, clientX) => {
        const rect = workspace.getBoundingClientRect();
        if (kind === "navigation") {
            const max = Math.max(220, Math.min(430, rect.width - 760));
            const value = Math.round(Math.max(220, Math.min(max, clientX - rect.left)));
            workspace.style.setProperty("--nav-width", `${value}px`);
            return value;
        }
        const navigation = numberVariable(workspace, "--nav-width", 292);
        const max = Math.max(340, rect.width - navigation - 380);
        const value = Math.round(Math.max(340, Math.min(max, clientX - rect.left - navigation - 12)));
        workspace.style.setProperty("--dump-width", `${value}px`);
        return value;
    };
    document.querySelectorAll(".pane-splitter").forEach((splitter) => {
        const kind = splitter.dataset.splitter;
        if (kind !== "navigation" && kind !== "dump")
            return;
        splitter.addEventListener("pointerdown", (event) => {
            splitter.setPointerCapture(event.pointerId);
            splitter.classList.add("dragging");
        });
        splitter.addEventListener("pointermove", (event) => {
            if (!splitter.hasPointerCapture(event.pointerId))
                return;
            splitter.setAttribute("aria-valuenow", String(resize(kind, event.clientX)));
        });
        splitter.addEventListener("pointerup", (event) => {
            if (splitter.hasPointerCapture(event.pointerId))
                splitter.releasePointerCapture(event.pointerId);
            splitter.classList.remove("dragging");
            save();
        });
        splitter.addEventListener("keydown", (event) => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight")
                return;
            event.preventDefault();
            const current = kind === "navigation"
                ? numberVariable(workspace, "--nav-width", 292)
                : numberVariable(workspace, "--dump-width", 600);
            const direction = event.key === "ArrowLeft" ? -16 : 16;
            const rect = workspace.getBoundingClientRect();
            const clientX = kind === "navigation"
                ? rect.left + current + direction
                : rect.left + numberVariable(workspace, "--nav-width", 292) + 12 + current + direction;
            splitter.setAttribute("aria-valuenow", String(resize(kind, clientX)));
            save();
        });
    });
}
