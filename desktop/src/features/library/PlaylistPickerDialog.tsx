import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Button } from "../../components/ui/Button";
import { Checkbox } from "../../components/ui/Checkbox";
import { TextField } from "../../components/ui/TextField";
import { useI18n } from "../../lib/i18n";
import { usePlaylists } from "../../lib/playlists";

type Props = {
  track: { path: string; title: string } | null;
  onClose: () => void;
};

/** Native <dialog> modal to add/remove a track across local offline playlists or create a new one. */
export function PlaylistPickerDialog({ track, onClose }: Props) {
  const { t } = useI18n();
  const { playlists, createPlaylist, toggleTrackInPlaylist } = usePlaylists();
  const [newName, setNewName] = useState("");
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const titleId = useId();

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (track) {
      if (!el.open) {
        try {
          el.showModal();
        } catch {
          // ignore
        }
      }
    } else if (el.open) {
      el.close();
    }
  }, [track]);

  if (!track) return null;

  const normTarget = track.path.replace(/\\/g, "/");

  function handleCreate(e: FormEvent) {
    e.preventDefault();
    if (!track) return;
    const created = createPlaylist(newName, track.path);
    if (created) setNewName("");
  }

  return (
    <dialog
      ref={dialogRef}
      className="ui-dialog"
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
    >
      <div className="ui-dialog__panel">
        <h3 id={titleId} className="ui-dialog__title">{t("pl.pickTitle")}</h3>
        <p className="ui-dialog__detail muted">{track.title}</p>

        {playlists.length > 0 ? (
          <ul className="pl-picker__list">
            {playlists.map((pl) => {
              const checked = pl.paths.includes(normTarget);
              return (
                <li key={pl.id} className="pl-picker__item">
                  <Checkbox checked={checked} onChange={() => toggleTrackInPlaylist(pl.id, track.path)}>
                    <span>{pl.name}</span>
                    <span className="muted num">({pl.paths.length})</span>
                  </Checkbox>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="muted">{t("pl.emptyPicker")}</p>
        )}

        <form className="pl-picker__create" onSubmit={handleCreate}>
          <TextField
            label={t("pl.newNameLabel")}
            hideLabel
            placeholder={t("pl.newPlaceholder")}
            value={newName}
            onChange={(e) => setNewName(e.currentTarget.value)}
            maxLength={80}
          />
          <Button type="submit" variant="primary" disabled={!newName.trim()}>{t("pl.create")}</Button>
        </form>

        <div className="ui-dialog__actions">
          <Button variant="ghost" onClick={onClose}>{t("pl.done")}</Button>
        </div>
      </div>
    </dialog>
  );
}
