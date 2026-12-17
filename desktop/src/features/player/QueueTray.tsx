import { useId } from "react";
import { Button } from "../../components/ui/Button";
import { IconButton } from "../../components/ui/IconButton";
import { useI18n } from "../../lib/i18n";
import { upcoming } from "./queue";
import { usePlayer } from "./PlayerProvider";
import { useQueueActions } from "./useQueueActions";

type Props = { expanded: boolean; onExpandedChange: (expanded: boolean) => void };

/**
 * "Up next", docked above the player bar. Minimized it shows only the next song (first in, first out);
 * expanded it lists every waiting song, numbered, in a list that scrolls after 5-10 rows (by window height).
 * Hidden while nothing is waiting, unless the user opened it with the queue button.
 */
export function QueueTray({ expanded, onExpandedChange }: Props) {
  const { t } = useI18n();
  const p = usePlayer();
  const { removeUpcoming, clearUpcoming } = useQueueActions();
  const listId = useId();
  const waiting = upcoming(p.state);

  if (waiting.length === 0 && !expanded) return null;
  const shown = expanded ? waiting : waiting.slice(0, 1);

  return (
    <section className="tray" data-expanded={expanded || undefined} aria-label={t("queue.aria")} data-tour="queue">
      {expanded && <span className="tray__handle" aria-hidden="true" />}
      <div className="tray__head">
        <IconButton icon={expanded ? "chevronDown" : "chevronUp"} label={t(expanded ? "queue.collapse" : "queue.expand")}
          aria-expanded={expanded} aria-controls={listId} onClick={() => onExpandedChange(!expanded)} />
        <p className="tray__title">
          <span className="eyebrow">{t("queue.title")}</span>
          {waiting.length > 0 && (
            <span className="muted num">{t(p.state.shuffle ? "queue.shuffled" : "queue.count", { n: waiting.length })}</span>
          )}
        </p>
      </div>

      {waiting.length === 0 ? (
        <p className="muted tray__empty" id={listId}>{t("queue.empty")}</p>
      ) : (
        <ol className="tray__list" id={listId}>
          {shown.map((qi, i) => {
            const item = p.state.queue[qi];
            if (!item) return null;
            return (
              <li key={item.uid} className="tray__item" title={t("queue.number", { n: i + 1 })}>
                <span className="tray__no num" aria-hidden="true">{i + 1}</span>
                <Button variant="row" onClick={() => p.playAt(qi)} aria-label={t("queue.playNow", { title: item.title })}>
                  <span className="queue__text">
                    <span className="queue__title">{item.title}</span>
                    <span className="muted">{item.artist} · {item.album}</span>
                  </span>
                </Button>
                <span className="tray__actions">
                  {expanded && (
                    <>
                      <IconButton icon="chevronUp" label={t("queue.moveUp", { title: item.title })} disabled={i === 0}
                        onClick={() => p.moveUpcoming(i, i - 1)} />
                      <IconButton icon="chevronDown" label={t("queue.moveDown", { title: item.title })} disabled={i === waiting.length - 1}
                        onClick={() => p.moveUpcoming(i, i + 1)} />
                    </>
                  )}
                  <IconButton icon="close" label={t("queue.remove", { title: item.title })} onClick={() => removeUpcoming(qi, i)} />
                </span>
              </li>
            );
          })}
        </ol>
      )}

      <div className="tray__tail">
        {!expanded && waiting.length > 1 && (
          <Button variant="ghost" onClick={() => onExpandedChange(true)}>{t("queue.more", { n: waiting.length - 1 })}</Button>
        )}
        {expanded && waiting.length > 0 && <Button variant="ghost" onClick={clearUpcoming}>{t("queue.clearUpcoming")}</Button>}
      </div>
    </section>
  );
}
