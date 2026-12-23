import { useRef, useState, type DragEvent } from "react";
import { useStore } from "../store";

/** Drag payload type: a project id. Custom, so text drops from elsewhere are ignored. */
export const PROJECT_MIME = "application/x-groundcontrol-project";

/**
 * Where the last press started. dragstart fires on the draggable row, not the element that
 * was pressed, so this is how a drag that begins on a button inside the row is told apart.
 */
let pressed: Element | null = null;
if (typeof document !== "undefined") {
  document.addEventListener("pointerdown", (e) => (pressed = e.target instanceof Element ? e.target : null), true);
}

/** Props that make a top-level project row draggable onto folders. */
export function projectDragProps(id: string) {
  return {
    draggable: true,
    onDragStart: (e: DragEvent<HTMLElement>) => {
      // Buttons and fields inside the row keep their own behaviour (links are draggable={false}).
      if (pressed?.closest("button, input, select, textarea, [role=menu], [role=menuitem]")) {
        e.preventDefault();
        return;
      }
      e.dataTransfer.setData(PROJECT_MIME, id);
      e.dataTransfer.setData("text/plain", id);
      e.dataTransfer.effectAllowed = "move";
      // Let the browser take its drag image before the drop zone shifts the layout.
      requestAnimationFrame(() => useStore.setState({ dragging: id }));
    },
    onDragEnd: () => useStore.setState({ dragging: null }),
  };
}

/** Whether a drag carries a project (types are readable during dragover; data isn't). */
export function carriesProject(e: DragEvent): boolean {
  return Array.from(e.dataTransfer.types).includes(PROJECT_MIME);
}

/** The dragged project's id, on drop. */
export function droppedProject(e: DragEvent): string | null {
  return e.dataTransfer.getData(PROJECT_MIME) || null;
}

/**
 * A drop target for dragged projects. `accepts` says whether dropping the dragged project
 * here would change anything (it reads the id from the store, since dragover can't see the
 * payload). Enter/leave are counted so moving over child elements doesn't flicker.
 */
export function useProjectDrop(onDrop: (id: string) => void, accepts: (id: string) => boolean = () => true) {
  const [over, setOver] = useState(false);
  const depth = useRef(0);
  const ok = (e: DragEvent) => {
    if (!carriesProject(e)) return false;
    const id = useStore.getState().dragging;
    return id ? accepts(id) : true;
  };
  return {
    over,
    props: {
      onDragEnter: (e: DragEvent<HTMLElement>) => {
        if (!ok(e)) return;
        e.preventDefault();
        depth.current++;
        setOver(true);
      },
      onDragOver: (e: DragEvent<HTMLElement>) => {
        if (!ok(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
      },
      onDragLeave: () => {
        depth.current = Math.max(0, depth.current - 1);
        if (depth.current === 0) setOver(false);
      },
      onDrop: (e: DragEvent<HTMLElement>) => {
        depth.current = 0;
        setOver(false);
        const id = droppedProject(e);
        useStore.setState({ dragging: null });
        if (!id || !accepts(id)) return;
        e.preventDefault();
        onDrop(id);
      },
    },
  };
}
