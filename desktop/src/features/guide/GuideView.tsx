import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "../../components/ui/Button";
import { useI18n } from "../../lib/i18n";
import { GUIDE, type Block } from "./content";

const TOKEN = /(\*\*[^*]+\*\*|`[^`]+`|\[\[[^\]]+\]\])/g;

/** Renders the guide's tiny inline markup as React elements (no HTML injection). */
function Rich({ text }: { text: string }) {
  const parts: ReactNode[] = text.split(TOKEN).map((part, i) => {
    if (part.startsWith("**") && part.endsWith("**")) return <strong key={i}>{part.slice(2, -2)}</strong>;
    if (part.startsWith("`") && part.endsWith("`")) return <code key={i}>{part.slice(1, -1)}</code>;
    if (part.startsWith("[[") && part.endsWith("]]")) return <kbd key={i}>{part.slice(2, -2)}</kbd>;
    return <Fragment key={i}>{part}</Fragment>;
  });
  return <>{parts}</>;
}

function GuideBlock({ block }: { block: Block }) {
  switch (block.kind) {
    case "p":
      return <p className={block.muted ? "muted" : undefined}><Rich text={block.text} /></p>;
    case "ol":
      return <ol>{block.items.map((item, i) => <li key={i}><Rich text={item} /></li>)}</ol>;
    case "ul":
      return <ul>{block.items.map((item, i) => <li key={i}><Rich text={item} /></li>)}</ul>;
    case "dl":
      return (
        <dl className="guide__dl">
          {block.items.map(([term, description], i) => (
            <Fragment key={i}>
              <dt><Rich text={term} /></dt>
              <dd><Rich text={description} /></dd>
            </Fragment>
          ))}
        </dl>
      );
  }
}

export function GuideView({ onReplayTour, offline = false }: { onReplayTour: () => void; offline?: boolean }) {
  const { t, lang } = useI18n();
  const sections = GUIDE[lang];
  const mainRef = useRef<HTMLElement>(null);
  const tocRef = useRef<HTMLOListElement>(null);
  const [activeId, setActiveId] = useState(sections[0]?.id);

  // Highlights the section being read in the contents list: the last heading that has reached the top
  // of the page, or the final section once the page is scrolled to the end.
  useEffect(() => {
    const root = mainRef.current;
    if (!root) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      const top = root.getBoundingClientRect().top;
      let current = sections[0]?.id;
      if (root.scrollTop > 0 && root.scrollTop + root.clientHeight >= root.scrollHeight - 4) {
        current = sections[sections.length - 1]?.id;
      } else {
        for (const s of sections) {
          const el = document.getElementById(`guide-${s.id}`);
          if (el && el.getBoundingClientRect().top - top <= 120) current = s.id;
        }
      }
      setActiveId(current);
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    root.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      root.removeEventListener("scroll", onScroll);
      cancelAnimationFrame(frame);
    };
  }, [sections]);

  useEffect(() => {
    const list = tocRef.current;
    if (!list || list.scrollWidth <= list.clientWidth) return;
    const activeLink = list.querySelector<HTMLElement>('a[aria-current="location"]');
    activeLink?.scrollIntoView({ block: "nearest", inline: "center", behavior: "smooth" });
  }, [activeId]);

  return (
    <main ref={mainRef} className="library page-full guide">
      <nav className="guide__toc" aria-label={t("guide.toc")}>
        <p className="eyebrow">{t("guide.title")}</p>
        <ol ref={tocRef}>{sections.map((s) => <li key={s.id}>
          <a href={`#guide-${s.id}`} aria-current={activeId === s.id ? "location" : undefined}
            onClick={() => setActiveId(s.id)}>{s.title}</a>
        </li>)}</ol>
        {!offline && (
          <div className="guide__replay-desktop">
            <Button onClick={onReplayTour}>{t("set.replay")}</Button>
          </div>
        )}
      </nav>
      <div className="guide__body">
        <div className="guide__intro">
          <h2>{t("guide.title")}</h2>
          <p className="muted">{t("guide.intro")}</p>
          {!offline && (
            <div className="guide__replay-mobile">
              <Button onClick={onReplayTour}>{t("set.replay")}</Button>
            </div>
          )}
        </div>
        {sections.map((s) => (
          <section key={s.id} id={`guide-${s.id}`} aria-labelledby={`g-${s.id}`}>
            <h3 id={`g-${s.id}`}>{s.title}</h3>
            {s.blocks.map((b, i) => <GuideBlock key={i} block={b} />)}
          </section>
        ))}
      </div>
    </main>
  );
}
