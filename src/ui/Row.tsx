import { useState } from "react";
import { api } from "../api";
import { reminderFor } from "../parse";
import type { Commitment, CommitmentInput } from "../types";
import { toLocalInput, when } from "./format";
import { PixelIcon } from "./PixelIcon";

const SOURCE_MARK: Record<string, string> = { manual: "", whatsapp: "WhatsApp", email: "Email" };

export interface RowActions {
  toggle: (c: Commitment) => void;
  snooze: (c: Commitment) => void;
  edit?: (c: Commitment) => void;
  remove?: (c: Commitment) => void;
}

/** One promise. `compact` is the tray panel version (no notes, fewer buttons). */
export function Row({ c, now, actions, compact = false }: { c: Commitment; now: number; actions: RowActions; compact?: boolean }) {
  const due = when(c.dueAt, now);
  return (
    <li className={`row ${c.status}`}>
      <button className="check" title={c.status === "done" ? "Mark open" : "Done"} aria-label="Done" onClick={() => actions.toggle(c)}>
        {c.status === "done" ? <PixelIcon name="check" scale={1.5} /> : null}
      </button>
      <div className="body" onDoubleClick={() => actions.edit?.(c)}>
        <div className="title">{c.title}</div>
        <div className="meta">
          {c.person && <span className={`who ${c.direction}`}>{c.direction === "i_owe" ? `for ${c.person}` : `${c.person} owes you`}</span>}
          {due.text && <span className={`due ${due.tone}`}>{due.text}</span>}
          {!compact && SOURCE_MARK[c.source] && <span className="src">{SOURCE_MARK[c.source]}</span>}
          {!compact && c.notes && <span className="notes">{c.notes}</span>}
        </div>
      </div>
      <div className="acts">
        {c.status === "open" && (
          <button className="ghost sm" title="Remind me in 1 hour" onClick={() => actions.snooze(c)}>
            <PixelIcon name="clock" scale={1.5} /> 1h
          </button>
        )}
        {!compact && actions.edit && (
          <button className="ghost sm" title="Edit" onClick={() => actions.edit!(c)}>
            Edit
          </button>
        )}
        {!compact && actions.remove && (
          <button className="ghost sm danger" title="Delete (also on paired devices)" onClick={() => actions.remove!(c)}>
            <PixelIcon name="close" scale={1.5} title="Delete" />
          </button>
        )}
      </div>
    </li>
  );
}

export function Editor({ item, onClose, notify }: { item: Commitment; onClose: () => void; notify: (t: string) => void }) {
  const [f, setF] = useState<CommitmentInput>({ ...item });
  // Moving the due date moves the reminder with it, unless the user set the reminder by hand.
  const [remindTouched, setRemindTouched] = useState(false);
  const save = async () => {
    try {
      await api.save({ ...f, id: item.id });
      onClose();
    } catch (e) {
      notify(String(e));
    }
  };
  const dt = (v: string) => (v ? new Date(v).getTime() : null);
  return (
    <div className="scrim" onClick={onClose}>
      <div className="dialog" onClick={(e) => e.stopPropagation()}>
        <h2>Edit promise</h2>
        <label>
          What
          <input value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} autoFocus />
        </label>
        <div className="grid2">
          <label>
            Person
            <input value={f.person} onChange={(e) => setF({ ...f, person: e.target.value })} />
          </label>
          <label>
            Direction
            <select value={f.direction} onChange={(e) => setF({ ...f, direction: e.target.value as CommitmentInput["direction"] })}>
              <option value="i_owe">I promised it</option>
              <option value="owed_to_me">They owe it to me</option>
            </select>
          </label>
          <label>
            Due
            <input type="datetime-local" value={toLocalInput(f.dueAt)} onChange={(e) => {
                const dueAt = dt(e.target.value);
                setF({ ...f, dueAt, remindAt: remindTouched ? f.remindAt : dueAt === null ? null : reminderFor(dueAt) });
              }}
            />
          </label>
          <label>
            Remind me
            <input type="datetime-local" value={toLocalInput(f.remindAt)} onChange={(e) => {
                setRemindTouched(true);
                setF({ ...f, remindAt: dt(e.target.value) });
              }}
            />
          </label>
        </div>
        <label>
          Notes
          <textarea rows={3} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} />
        </label>
        <div className="dialog-acts">
          <button className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button onClick={save}>Save</button>
        </div>
      </div>
    </div>
  );
}
