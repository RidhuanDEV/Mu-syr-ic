import { useLayoutEffect, useRef, useState, type CSSProperties } from "react";

const SPEED_PX_PER_S = 36;
const GAP_PX = 48;

type MarqueeProps = {
  text: string;
  className?: string;
  /** Scroll only while this is true (e.g. while the song plays); otherwise the text ends with "…". */
  active?: boolean;
};

// Scrolls text that does not fit, like a car stereo; short text stays still.
// The second copy only makes the loop seamless, so screen readers skip it.
// With "reduce motion" the CSS turns the animation off and falls back to an ellipsis.
export function Marquee({ text, className = "", active = true }: MarqueeProps) {
  const boxRef = useRef<HTMLSpanElement>(null);
  const textRef = useRef<HTMLSpanElement>(null);
  const [overflow, setOverflow] = useState(0);

  useLayoutEffect(() => {
    const box = boxRef.current;
    const inner = textRef.current;
    if (!box || !inner) return;
    const measure = () => {
      const width = inner.getBoundingClientRect().width;
      setOverflow(width > box.clientWidth + 1 ? width : 0);
    };
    measure();
    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(measure);
      observer.observe(box);
      return () => observer.disconnect();
    }
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [text]);

  const moving = active && overflow > 0;
  const style: CSSProperties & Record<"--marquee-distance" | "--marquee-duration", string> = {
    "--marquee-distance": `${overflow + GAP_PX}px`,
    "--marquee-duration": `${((overflow + GAP_PX) / SPEED_PX_PER_S).toFixed(1)}s`,
  };

  return (
    <span ref={boxRef} className={`ui-marquee ${className}`} data-moving={moving || undefined} title={text} style={style}>
      <span className="ui-marquee__track">
        <span ref={textRef} className="ui-marquee__text">{text}</span>
        {moving && <span className="ui-marquee__text" aria-hidden="true">{text}</span>}
      </span>
    </span>
  );
}
