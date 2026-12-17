import { useToast } from "../../components/ui/Toast";
import { useI18n } from "../../lib/i18n";
import { upcoming, type PlayItem } from "./queue";
import { usePlayer } from "./PlayerProvider";

/**
 * Queue changes that the user makes by hand, each confirmed with a toast:
 * what was added and at which number, duplicates skipped, and Undo for removals.
 */
export function useQueueActions() {
  const { t } = useI18n();
  const notify = useToast();
  const p = usePlayer();

  const addToQueue = (items: PlayItem[]) => {
    if (items.length === 0) {
      notify({ message: t("toast.nothingToAdd"), key: "queue-add" });
      return;
    }
    const waiting = upcoming(p.state);
    // A song already waiting in "up next" is not added twice (an accidental double click is the usual cause).
    const seen = new Set(waiting.map((qi) => p.state.queue[qi]?.path));
    const fresh = items.filter((item) => {
      if (seen.has(item.path)) return false;
      seen.add(item.path);
      return true;
    });
    const skipped = items.length - fresh.length;
    if (fresh.length === 0) {
      notify({
        message: items.length === 1 ? t("toast.alreadyQueued", { title: items[0].title }) : t("toast.alreadyQueuedMany", { n: items.length }),
        key: "queue-add",
      });
      return;
    }

    const wasIdle = p.current === null;
    p.enqueue(fresh);
    let message: string;
    if (wasIdle) message = t("toast.startedPlaying", { title: fresh[0].title });
    else if (skipped > 0) message = t("toast.addedSkipped", { n: fresh.length, skipped });
    else if (fresh.length === 1) message = t("toast.addedOne", { title: fresh[0].title, n: waiting.length + 1 });
    else message = t("toast.addedMany", { n: fresh.length, from: waiting.length + 1, to: waiting.length + fresh.length });
    notify({ message, tone: "success", key: "queue-add" });
  };

  const playNext = (items: PlayItem[]) => {
    if (items.length === 0) {
      notify({ message: t("toast.nothingToAdd"), key: "queue-add" });
      return;
    }
    if (p.current === null) {
      p.enqueue(items);
      notify({ message: t("toast.startedPlaying", { title: items[0].title }), tone: "success", key: "queue-add" });
      return;
    }
    const waiting = upcoming(p.state);
    const seen = new Set(waiting.map((qi) => p.state.queue[qi]?.path));
    const fresh = items.filter((item) => {
      if (seen.has(item.path)) return false;
      seen.add(item.path);
      return true;
    });
    if (fresh.length === 0) {
      notify({
        message: items.length === 1 ? t("toast.alreadyQueued", { title: items[0].title }) : t("toast.alreadyQueuedMany", { n: items.length }),
        key: "queue-add",
      });
      return;
    }
    p.insertUpcoming(fresh, 0);
    const message = fresh.length === 1
      ? t("toast.playNextOne", { title: fresh[0].title })
      : t("toast.playNextMany", { n: fresh.length });
    notify({ message, tone: "success", key: "queue-add" });
  };

  /** `offset` is the song's place in "up next" (0 = next), so Undo puts it back where it was. */
  const removeUpcoming = (queueIndex: number, offset: number) => {
    const item = p.state.queue[queueIndex];
    if (!item) return;
    p.remove(queueIndex);
    notify({
      message: t("toast.removed", { title: item.title }),
      key: "queue-remove",
      action: { label: t("toast.undo"), onClick: () => p.insertUpcoming([item], offset) },
    });
  };

  const clearUpcoming = () => {
    const items: PlayItem[] = [];
    for (const qi of upcoming(p.state)) {
      const item = p.state.queue[qi];
      if (item) items.push(item);
    }
    if (items.length === 0) return;
    p.clearUpcoming();
    notify({
      message: t("toast.cleared", { n: items.length }),
      key: "queue-remove",
      action: { label: t("toast.undo"), onClick: () => p.insertUpcoming(items, 0) },
    });
  };

  return { addToQueue, playNext, removeUpcoming, clearUpcoming };
}
