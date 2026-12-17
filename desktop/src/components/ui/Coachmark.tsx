import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Button } from "./Button";

type Rect = { top: number; left: number; width: number; height: number };

type CoachmarkProps = {
  /** CSS selector of the element to highlight. When it is not on screen, the card is centered. */
  target: string;
  title: string;
  children: ReactNode;
  step: number;
  total: number;
  onBack?: () => void;
  onNext: () => void;
  onSkip: () => void;
  /** Visible text, already translated: "Step 2 of 4", "Skip tour", "Back", "Next", "Finish". */
  labels: { step: string; skip: string; back: string; next: string; finish: string };
};

const GAP = 14;
const CARD_WIDTH = 340;
const PAD = 6;

function measure(selector: string): Rect | null {
  const el = document.querySelector(selector);
  if (!el) return null;
  const r = el.getBoundingClientRect();
  if (r.width === 0 && r.height === 0) return null;
  return { top: r.top - PAD, left: r.left - PAD, width: r.width + PAD * 2, height: r.height + PAD * 2 };
}

// Modal walkthrough step: a scrim with a cut-out around the real control, and a card beside it.
// Focus moves into the card and stays there; Esc skips the tour.
export function Coachmark({ target, title, children, step, total, onBack, onNext, onSkip, labels }: CoachmarkProps) {
  const titleId = useId();
  const bodyId = useId();
  const cardRef = useRef<HTMLDivElement>(null);
  const [rect, setRect] = useState<Rect | null>(null);
  const [cardHeight, setCardHeight] = useState(180);

  const update = useCallback(() => {
    setRect(measure(target));
    if (cardRef.current) setCardHeight(cardRef.current.offsetHeight);
  }, [target]);

  useLayoutEffect(() => {
    document.querySelector(target)?.scrollIntoView({ block: "nearest" });
    update();
  }, [target, update]);

  useEffect(() => {
    // The target can appear late (albums load) or move (window resize, panel reflow).
    window.addEventListener("resize", update);
    const timer = window.setInterval(update, 400);
    return () => {
      window.removeEventListener("resize", update);
      window.clearInterval(timer);
    };
  }, [update]);

  useEffect(() => {
    cardRef.current?.focus();
  }, [step]);

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === "Escape") {
      e.preventDefault();
      onSkip();
      return;
    }
    if (e.key !== "Tab" || !cardRef.current) return;
    const focusable = [...cardRef.current.querySelectorAll<HTMLElement>("button:not(:disabled)")];
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (!first || !last) return;
    if (e.shiftKey && (document.activeElement === first || document.activeElement === cardRef.current)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }

  const vw = window.visualViewport?.width ?? window.innerWidth;
  const vh = window.visualViewport?.height ?? window.innerHeight;
  const edge = vw <= 720 ? 12 : 16;
  const topEdge = vw <= 720 ? 48 : 16;
  const bottomEdge = vw <= 720 ? 24 : 16;
  const width = Math.min(CARD_WIDTH, vw - edge * 2);
  let top = Math.max(topEdge, (vh - cardHeight) / 2);
  let left = (vw - width) / 2;
  if (rect) {
    const below = rect.top + rect.height + GAP;
    const above = rect.top - GAP - cardHeight;
    if (below + cardHeight <= vh - bottomEdge) top = below;
    else if (above >= topEdge) top = above;
    else top = Math.min(Math.max(rect.top, topEdge), Math.max(topEdge, vh - cardHeight - bottomEdge));
    left = Math.min(Math.max(rect.left, edge), vw - width - edge);
    if (top !== below && top !== above && vw > 720) {
      // Neither above nor below fits: sit beside the target on wider screens.
      left = rect.left + rect.width + GAP + width <= vw - edge ? rect.left + rect.width + GAP : Math.max(edge, rect.left - GAP - width);
    }
  }

  return (
    <div className="ui-coach" role="presentation">
      {rect ? (
        <div className="ui-coach__spot" style={{ top: rect.top, left: rect.left, width: rect.width, height: rect.height }} />
      ) : (
        <div className="ui-coach__scrim" />
      )}
      <div ref={cardRef} className="ui-coach__card" role="dialog" aria-modal="true" aria-labelledby={titleId}
        aria-describedby={bodyId} tabIndex={-1} onKeyDown={onKeyDown} style={{ top, left, width }}>
        <p className="eyebrow">{labels.step}</p>
        <h2 id={titleId} className="ui-coach__title">{title}</h2>
        <div id={bodyId} className="ui-coach__body">{children}</div>
        <div className="ui-coach__dots" aria-hidden="true">
          {Array.from({ length: total }, (_, i) => <span key={i} data-on={i + 1 === step || undefined} />)}
        </div>
        <div className="ui-coach__actions">
          <Button variant="ghost" onClick={onSkip}>{labels.skip}</Button>
          <span className="ui-coach__spacer" />
          {onBack && <Button onClick={onBack}>{labels.back}</Button>}
          <Button variant="primary" onClick={onNext}>{step === total ? labels.finish : labels.next}</Button>
        </div>
      </div>
    </div>
  );
}
