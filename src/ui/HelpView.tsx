// "How to use Ora": a plain-language guide inside the app, for people who have never seen it.
// Buttons jump to the screen being described, so the guide doubles as a map of the app.

import type { ReactNode } from "react";
import type { View } from "./MainApp";
import { PixelIcon } from "./PixelIcon";

const SECTIONS: [string, string][] = [
  ["what", "What Ora is"],
  ["start", "Start in 3 steps"],
  ["add", "Adding promises"],
  ["found", "Promises found for you"],
  ["remind", "Reminders"],
  ["find", "Finding things"],
  ["devices", "Your other computers"],
  ["privacy", "Privacy"],
  ["keys", "Shortcuts"],
  ["faq", "Questions"],
];

export default function HelpView({ go }: { go: (v: View) => void }) {
  const jump = (id: string) => document.getElementById(`guide-${id}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
  const To = ({ v, children }: { v: View; children: ReactNode }) => (
    <button className="ghost sm" onClick={() => go(v)}>
      {children} <PixelIcon name="arrow" scale={1} />
    </button>
  );

  return (
    <section className="guide">
      <h1>How to use Ora</h1>
      <p className="lead">
        Ora remembers the promises you make and the ones people make to you, in chats, emails and meetings, and reminds
        you before they slip.
      </p>

      <div className="guide-toc">
        {SECTIONS.map(([id, label]) => (
          <button key={id} className="chip btn" onClick={() => jump(id)}>
            {label}
          </button>
        ))}
      </div>

      <Part id="what" title="What Ora is">
        <p>
          You tell Priya “I'll send the deck on Friday”, Yash tells you “I'll share feedback by Monday”, and both are
          forgotten by Wednesday. Ora keeps a list of these <b>commitments</b>:
        </p>
        <ul>
          <li>
            <b>You owe</b>: things you said you would do.
          </li>
          <li>
            <b>Owed to you</b> (waiting on others): things other people said they would do for you.
          </li>
        </ul>
        <p>
          Each one has who it is for, when it is due and a reminder. Ora lives in the system tray (the small icons next to
          the clock), starts with Windows and works without the internet. Your list is encrypted and stays on your
          computer.
        </p>
      </Part>

      <Part id="start" title="Start in 3 steps">
        <ol>
          <li>
            <b>Add one promise.</b> On <b>Today</b>, type something like “Send Yash the deck by Friday 6pm” and press
            Enter. <To v="today">Today</To>
          </li>
          <li>
            <b>Connect where your promises happen</b> (optional): Gmail and Telegram. Ora then spots promises in new
            messages for you. <To v="connections">Connections</To>
          </li>
          <li>
            <b>Leave Ora running.</b> Close this window whenever you like: Ora keeps running in the tray and reminds you.
            Turn on <b>Open at login</b> so reminders work after a restart. <To v="settings">Settings</To>
          </li>
        </ol>
        <p className="muted">Just looking around? Settings &gt; Sample data fills Ora with example promises you can delete later.</p>
      </Part>

      <Part id="add" title="Adding promises">
        <p>Write the way you talk. Ora works out the person, the date and who owes whom while you type, and shows it below the box before you save:</p>
        <div className="guide-examples">
          <code>Send Yash the deck by Friday 6pm</code>
          <span>you owe Yash, due Friday 6:00 PM</span>
          <code>Priya will share the invoice tomorrow</code>
          <span>Priya owes you, due tomorrow</span>
          <code>Call the bank on 12 Dec</code>
          <span>you owe, due 12 December</span>
        </div>
        <h4>Five ways in</h4>
        <ul>
          <li>
            <b>Quick capture from any app:</b> press <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Space</kbd>, type, press
            Enter. Click the calendar icon in that box to pick a date or a range instead of typing it.
          </li>
          <li>
            <b>The box on Today</b> in this window (<kbd>Ctrl</kbd>+<kbd>N</kbd>).
          </li>
          <li>
            <b>Paste a chat or email</b> (button at the top): paste a conversation, Ora lists the promises in it, and you
            tick the ones to keep.
          </li>
          <li>
            <b>Import</b> a WhatsApp chat export (.txt), a folder of emails (.eml) or a Telegram export. Same idea, for a
            whole conversation. <To v="import">Import</To>
          </li>
          <li>
            <b>Automatically</b> from Gmail and Telegram once connected. See the next section.
          </li>
        </ul>
        <p>
          To change one, double-click it or use <kbd>⋯</kbd> &gt; Edit. Tick the circle when it is done.
        </p>
      </Part>

      <Part id="found" title="Promises found for you">
        <p>
          With <b>Gmail</b> or <b>Telegram</b> connected, Ora reads new messages on this computer and looks for promises.
          It never adds anything by itself: what it finds appears on Today under <b>Found in your messages</b>, with the
          message it came from. Click <b>Add</b> to keep one, or <b>Not a promise</b> / <b>Skip</b> to drop it.
        </p>
        <ul>
          <li>
            <b>Gmail:</b> click Connect and sign in with Google. New mail is checked every 30 seconds. With a due date, a
            promise can also go to your Google Calendar (<kbd>⋯</kbd> &gt; Add to Google Calendar).
          </li>
          <li>
            <b>Telegram:</b> sign in with your phone number (pick your country, type the number, enter the code
            Telegram sends you). Ora reads your one-to-one chats, not groups or channels.
          </li>
          <li>
            <b>WhatsApp</b> doesn't let apps read personal chats. In WhatsApp, open the chat &gt; ⋮ &gt; More &gt; Export
            chat (without media), then use Import.
          </li>
        </ul>
        <To v="connections">Open Connections</To>
      </Part>

      <Part id="remind" title="Reminders">
        <p>
          A promise with a date reminds you when it is due, with a Windows notification and a pop-up in Ora. From the
          reminder you can mark it <b>Done</b> or push it back an hour. On any promise, <kbd>⋯</kbd> &gt; “Remind me in 1
          hour” or “Remind me tomorrow 9 AM” moves the reminder.
        </p>
        <p>
          <b>Click the tray icon</b> at any time for a small list of what's overdue, due today and coming up, without
          opening this window. Right-click it for the menu.
        </p>
      </Part>

      <Part id="find" title="Finding things">
        <ul>
          <li>
            <b>Search</b> (<kbd>Ctrl</kbd>+<kbd>K</kbd>) looks through titles, notes and people.
          </li>
          <li>
            <b>Ask Ora</b> answers simple questions such as “What do I owe Priya?” or “Who am I waiting on?”.{" "}
            <To v="ask">Ask Ora</To>
          </li>
          <li>
            <b>People</b> shows everyone you have promises with, and what each side owes. <To v="people">People</To>
          </li>
          <li>
            <b>Commitments</b> is the full list, open or done, filtered by who owes whom. <To v="all">Commitments</To>
          </li>
        </ul>
      </Part>

      <Part id="devices" title="Using Ora on your other computers">
        <p>
          Ora has no account and no Ora server. Two computers stay in step through a <b>relay folder</b> that both can
          see. Ora puts only locked (encrypted) files there, so whoever stores the folder can't read them. Pick one
          option:
        </p>
        <ul>
          <li>
            <b>You have space in OneDrive</b> (or Google Drive, Dropbox): Settings &gt; Your devices &gt; Relay folder &gt;{" "}
            <b>Use my OneDrive</b>. Do the same on the other computer.
          </li>
          <li>
            <b>Your cloud storage is full:</b> click <b>Install and set up Syncthing</b>. Syncthing is a free app that
            copies the folder straight between your computers. On the other computer, do the same and paste this
            computer's ID into <b>Connect</b>; then click <b>Accept</b> here.
          </li>
        </ul>
        <p>
          Then <b>pair</b>: on one computer click <b>Show a code</b>, on the other click <b>Enter a code</b> and type it.
          Check that both screens show the same six words and accept. From then on they sync every 30 seconds while Ora
          runs, on any network.
        </p>
        <To v="settings">Open Settings</To>
      </Part>

      <Part id="privacy" title="Privacy">
        <ul>
          <li>Your promises are stored encrypted on this computer. The key is kept in Windows' own password store.</li>
          <li>Gmail and Telegram messages are read on this computer. Only the promises you add are kept.</li>
          <li>
            Nothing is sent to an AI service unless you turn on the optional <b>AI extractor</b> in Settings and add a key.
          </li>
          <li>
            People &gt; <b>Delete everything about</b> a person, or Settings &gt; <b>Delete everything</b>, removes data
            here and on your paired computers.
          </li>
        </ul>
      </Part>

      <Part id="keys" title="Shortcuts">
        <table className="guide-keys">
          <tbody>
            <tr>
              <td><kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Space</kbd></td>
              <td>Quick capture, from any app</td>
            </tr>
            <tr>
              <td><kbd>Ctrl</kbd>+<kbd>N</kbd></td>
              <td>New promise (in this window)</td>
            </tr>
            <tr>
              <td><kbd>Ctrl</kbd>+<kbd>K</kbd></td>
              <td>Search</td>
            </tr>
            <tr>
              <td><kbd>Enter</kbd> / <kbd>Esc</kbd></td>
              <td>Save / close the capture box and dialogs</td>
            </tr>
            <tr>
              <td>Double-click</td>
              <td>Edit a promise</td>
            </tr>
          </tbody>
        </table>
      </Part>

      <Part id="faq" title="Questions">
        <dl>
          <dt>I closed the window. Is Ora still running?</dt>
          <dd>Yes, in the tray. Quit it from the tray menu (right-click the icon &gt; Quit Ora).</dd>
          <dt>I can't see the tray icon.</dt>
          <dd>Click the ^ arrow next to the clock. You can drag Ora's icon out onto the taskbar to keep it visible.</dd>
          <dt>A message I sent didn't show up in Found in your messages.</dt>
          <dd>
            Ora only suggests sentences that read like a promise with an action (“I'll send…”, “Can you share… by
            Friday?”). Small talk is skipped. Make sure the account shows as connected in Connections; you can always
            add the promise yourself.
          </dd>
          <dt>Google says the app isn't verified.</dt>
          <dd>Ora is a new app still going through Google's review. Click Advanced &gt; Go to Ora to continue.</dd>
          <dt>Wrong Google account?</dt>
          <dd>
            On Google's page pick <b>Use another account</b>, or use <b>Copy sign-in link</b> in Connections and open it
            in the browser where you are signed in with the right account.
          </dd>
          <dt>Does Ora need the internet?</dt>
          <dd>No. Only Gmail, Telegram and syncing with your other computers do.</dd>
        </dl>
      </Part>
    </section>
  );
}

function Part({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <div className="guide-part" id={`guide-${id}`}>
      <h2>{title}</h2>
      {children}
    </div>
  );
}
