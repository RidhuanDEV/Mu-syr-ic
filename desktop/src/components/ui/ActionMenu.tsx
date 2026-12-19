import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Icon, type IconName } from "./Icon";

export type ActionMenuItem = {
  id: string;
  label: string;
  icon?: IconName;
  tone?: "default" | "danger";
  disabled?: boolean;
  title?: string;
  separatorBefore?: boolean;
  onSelect: () => void;
};

export type ActionMenuAnchor =
  | { kind: "point"; x: number; y: number }
  | { kind: "element"; rect: DOMRect; el: HTMLElement | null };

type Props = {
  open: boolean;
  anchor: ActionMenuAnchor | null;
  ariaLabel: string;
  items: ActionMenuItem[];
  onClose: () => void;
};

const VIEWPORT_MARGIN = 8;
const ANCHOR_GAP = 4;

export function ActionMenu({ open, anchor, ariaLabel, items, onClose }: Props) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useState<{ left: number; top: number; ready: boolean }>({
    left: 0,
    top: 0,
    ready: false,
  });

  useLayoutEffect(() => {
    if (!open || !anchor || !menuRef.current) {
      setCoords((prev) => (prev.ready ? { ...prev, ready: false } : prev));
      return;
    }
    const menuRect = menuRef.current.getBoundingClientRect();
    const vw = document.documentElement.clientWidth || window.innerWidth;
    const vh = document.documentElement.clientHeight || window.innerHeight;
    const w = menuRect.width;
    const h = menuRect.height;

    let left: number;
    let top: number;

    if (anchor.kind === "point") {
      left = anchor.x + w > vw - VIEWPORT_MARGIN ? anchor.x - w : anchor.x;
      top = anchor.y + h > vh - VIEWPORT_MARGIN ? anchor.y - h : anchor.y;
    } else {
      left = anchor.rect.right - w;
      if (left < VIEWPORT_MARGIN) left = anchor.rect.left;
      top = anchor.rect.bottom + ANCHOR_GAP;
      if (top + h > vh - VIEWPORT_MARGIN) {
        const above = anchor.rect.top - h - ANCHOR_GAP;
        if (above >= VIEWPORT_MARGIN || anchor.rect.top > vh - anchor.rect.bottom) {
          top = above;
        }
      }
    }

    const maxLeft = Math.max(VIEWPORT_MARGIN, vw - w - VIEWPORT_MARGIN);
    const maxTop = Math.max(VIEWPORT_MARGIN, vh - h - VIEWPORT_MARGIN);
    left = Math.min(Math.max(left, VIEWPORT_MARGIN), maxLeft);
    top = Math.min(Math.max(top, VIEWPORT_MARGIN), maxTop);

    setCoords({ left, top, ready: true });
  }, [open, anchor, items]);

  useEffect(() => {
    if (!open || !anchor) return;
    if (anchor.kind === "element") {
      const first = menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)');
      (first ?? menuRef.current)?.focus({ preventScroll: true });
    } else {
      menuRef.current?.focus({ preventScroll: true });
    }
  }, [open, anchor]);

  useEffect(() => {
    if (!open || !anchor) return;

    const onPointerDown = (e: PointerEvent) => {
      const target = e.target;
      if (!(target instanceof Node)) {
        onClose();
        return;
      }
      if (menuRef.current?.contains(target)) return;
      if (anchor.kind === "element" && anchor.el?.contains(target)) return;
      onClose();
    };

    const onScroll = (e: Event) => {
      const target = e.target;
      if (target instanceof Node && menuRef.current?.contains(target)) return;
      onClose();
    };

    const onWinChange = () => onClose();

    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onWinChange);
    window.addEventListener("blur", onWinChange);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onWinChange);
      window.removeEventListener("blur", onWinChange);
    };
  }, [open, anchor, onClose]);

  if (!open || !anchor || items.length === 0) return null;

  const restoreFocusAndClose = () => {
    onClose();
    if (anchor.kind === "element" && anchor.el?.isConnected) {
      window.requestAnimationFrame(() => anchor.el?.focus({ preventScroll: true }));
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const enabled = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [],
    );
    const activeIndex = enabled.findIndex((btn) => btn === document.activeElement);

    switch (e.key) {
      case "Escape":
        e.preventDefault();
        e.stopPropagation();
        restoreFocusAndClose();
        break;
      case "Tab":
        onClose();
        break;
      case "ArrowDown":
        e.preventDefault();
        if (enabled.length > 0) {
          const next = activeIndex === -1 ? 0 : (activeIndex + 1) % enabled.length;
          enabled[next]?.focus({ preventScroll: true });
        }
        break;
      case "ArrowUp":
        e.preventDefault();
        if (enabled.length > 0) {
          const prev = activeIndex <= 0 ? enabled.length - 1 : activeIndex - 1;
          enabled[prev]?.focus({ preventScroll: true });
        }
        break;
      case "Home":
        e.preventDefault();
        enabled[0]?.focus({ preventScroll: true });
        break;
      case "End":
        e.preventDefault();
        enabled[enabled.length - 1]?.focus({ preventScroll: true });
        break;
      case " ":
      case "Enter": {
        const focused = document.activeElement;
        if (focused instanceof HTMLButtonElement && focused.getAttribute("role") === "menuitem" && !focused.disabled) {
          e.preventDefault();
          focused.click();
        }
        break;
      }
    }
  };

  return createPortal(
    <div
      ref={menuRef}
      className="action-menu"
      role="menu"
      aria-label={ariaLabel}
      tabIndex={-1}
      style={{
        left: `${coords.left}px`,
        top: `${coords.top}px`,
        visibility: coords.ready ? "visible" : "hidden",
      }}
      onKeyDown={handleKeyDown}
      onContextMenu={(e) => e.preventDefault()}
    >
      {items.map((item) => (
        <div key={item.id} role="none">
          {item.separatorBefore && <div className="action-menu__sep" role="separator" />}
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            className={`action-menu__item${item.tone === "danger" ? " action-menu__item--danger" : ""}`}
            disabled={item.disabled}
            title={item.title}
            onClick={() => {
              if (item.disabled) return;
              onClose();
              item.onSelect();
            }}
          >
            {item.icon && <Icon name={item.icon} size={18} />}
            <span className="action-menu__label">{item.label}</span>
          </button>
        </div>
      ))}
    </div>,
    document.body,
  );
}
