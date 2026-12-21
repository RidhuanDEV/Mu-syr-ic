import { useEffect, useId, useState, type FormEvent } from "react";
import { Button } from "../../components/ui/Button";
import { Checkbox } from "../../components/ui/Checkbox";
import { Dialog } from "../../components/ui/Dialog";
import { TextField } from "../../components/ui/TextField";
import { useToast } from "../../components/ui/Toast";
import { useI18n } from "../../lib/i18n";
import { usePlaylists } from "../../lib/playlists";

type Props = {
  track: { path: string; title: string } | null;
  onClose: () => void;
};

/** Modal dialog to add/remove a track across local offline playlists or create a new one. */
export function PlaylistPickerDialog({ track, onClose }: Props) {
  const { t } = useI18n();
  const notify = useToast();
  const { playlists, hasPlaylistName, createPlaylist, toggleTrackInPlaylist } = usePlaylists();
  const [newName, setNewName] = useState("");
  const [nameError, setNameError] = useState<string | null>(null);
  const titleId = useId();
  const errorId = useId();

  useEffect(() => {
    if (!track) {
      setNewName("");
      setNameError(null);
    }
  }, [track]);

  const normTarget = track ? track.path.replace(/\\/g, "/") : "";

  function handleCreate(e: FormEvent) {
    e.preventDefault();
    if (!track) return;
    const trimmed = newName.trim();
    if (!trimmed) return;
    if (hasPlaylistName(trimmed)) {
      setNameError(t("pl.duplicateName", { name: trimmed }));
      return;
    }
    const created = createPlaylist(trimmed, track.path);
    if (created) {
      setNewName("");
      setNameError(null);
      notify({ message: t("pl.created", { name: created.name }), tone: "success", key: "playlist" });
    }
  }

  return (
    <Dialog open={track !== null} labelledBy={titleId} onClose={onClose}>
      {track && (
        <>
          <h3 id={titleId} className="ui-dialog__title">{t("pl.pickTitle")}</h3>
          <p className="ui-dialog__detail muted">{track.title}</p>

          {playlists.length > 0 ? (
            <ul className="pl-picker__list">
              {playlists.map((pl) => {
                const checked = pl.paths.includes(normTarget);
                return (
                  <li key={pl.id} className="pl-picker__item">
                    <Checkbox
                      checked={checked}
                      onChange={() => {
                        const added = toggleTrackInPlaylist(pl.id, track.path);
                        notify({
                          message: t(added ? "pl.addedTo" : "pl.removedFrom", { name: pl.name }),
                          tone: "info",
                          key: "playlist-toggle",
                        });
                      }}
                    >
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
              onChange={(e) => {
                setNewName(e.currentTarget.value);
                if (nameError) setNameError(null);
              }}
              aria-invalid={nameError ? true : undefined}
              aria-describedby={nameError ? errorId : undefined}
              maxLength={80}
            />
            <Button type="submit" variant="primary" disabled={!newName.trim()}>{t("pl.create")}</Button>
          </form>
          {nameError && <p id={errorId} className="error pl-picker__error" role="alert">{nameError}</p>}

          <div className="ui-dialog__actions">
            <Button variant="ghost" onClick={onClose}>{t("pl.done")}</Button>
          </div>
        </>
      )}
    </Dialog>
  );
}
