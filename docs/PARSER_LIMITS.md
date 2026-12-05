# What the date and promise parsers get wrong

Ora parses dates and finds promises with hand-written rules (`src/parse.ts`, `src/extract/rules.ts`), with no
date library and no model. That keeps it small, offline and explainable, and it also means it is wrong in
predictable ways. Everything below was checked by running the parser. Reference time: **Thursday 3 Dec 2026, 10:00 IST**.

## How it reads a date

| Words | Becomes |
|---|---|
| `5pm`, `5:30 pm`, `5 p.m.`, `17:00`, `noon` | that time |
| `at 6`, `by 5`, `at 5:30`, `6 baje` | 1 to 7 is read as PM (`at 6` = 18:00), 8 to 12 as AM; `subah`/`shaam` override this. `05:30` with a leading zero stays AM |
| `tonight at 11`, `tonight at 1am`, `raat 1 baje` | 23:00 today / 01:00 tomorrow / 01:00 tomorrow |
| `12 Dec`, `Dec 12th`, `on the 15th` | that date, this year (or next if it has passed); `on the 31st` = the next month that has one; `31 Feb` = no date |
| `today`, `aaj` / `tonight`, `aaj raat` / `EOD` | today 18:00 / today 20:00 / 18:00 on whatever day is mentioned |
| `tomorrow`, `kal` / `day after tomorrow`, `parso` | next day / in two days, 09:00 unless a time or `subah`/`shaam` is given |
| `Friday`, `by Fri`, `Friday tak` | the next Friday; **today** if it is Friday and the time is still ahead |
| `next Friday` | the Friday *after* the coming one (see below) |
| `end of week`, `eow`, `is hafte` / `next week`, `agle hafte` | Friday 17:00 / next Monday 09:00 |
| `in 2 hours`, `in 30 min`, `in 3 days`, `2 ghante mein`, `do din mein` | now + that much (days and weeks by the calendar) |
| `Friday nahi, Monday tak` | the first date is dropped as rejected, so Monday |

For imports, "now" is **the message's own timestamp**, so "kal" in a message from last Tuesday means last Wednesday.

## Known mistakes

| Input | What Ora does | Why / what would fix it |
|---|---|---|
| `Send the deck by next Friday` | **11 Dec**. Many people mean 4 Dec | "next Friday" is ambiguous in English. Ora picks "the one after this week's". A fix would be to ask: show both dates in the capture preview |
| `We will deliver the laptops by next Monday` (sent Wed 2 Dec) | **14 Dec**; the label in the test data says 7 Dec | Same rule. This is the one wrong due date in the test-data evaluation |
| `pick the 2nd option`, `book for the 15th` | no date | A bare "the 15th" needs `on`/`by`/`before`/`till` in front, because "the 2nd option" is more common than a date |
| `15/12`, `2026-12-15` | no date | Numeric dates are not parsed (day-first or month-first is ambiguous) |
| `Finish report by end of month`, `sometime next month`, `in a couple of days` | no date | Not implemented |
| `Call Priya between 4 and 5` | no date | Ranges are not understood |
| `Meet Rohit Monday or Tuesday` | Monday, and the title becomes "Meet Rohit or Tuesday" | Only the first date is taken, and only that one is cut from the title |
| `Review deck before the meeting tomorrow, send notes Friday` | one promise due tomorrow; "send notes Friday" stays in the title | The first date wins. Two actions with two dates in one line are not split |
| `Ping Neha in the evening` | no date | "evening" only sets the hour when there is also a day or a time |
| `Call mom at 8` (at 10:00) | **tomorrow 08:00** | A bare 8 to 12 is read as AM; that has passed, so it moves to tomorrow. The user probably meant 20:00 |
| `divide by 2, then send` | today 14:00 | `by 2` is read as a time. Rare in a promise |
| `Submit by 5pm IST`, `9am EST` | the time in *local* time; "IST"/"EST" stays in the title | Time zones are ignored. Everything is local time |
| `Deck for Yash by Friday` said **on Friday 18:00** | next Friday 09:00 | Correct by the rule ("already past"), but people sometimes mean "tonight" |
| `kal` | always tomorrow | In Hindi *kal* is also **yesterday** ("kal wali file" = yesterday's file). In a promise it is almost always tomorrow, so the rule accepts the error |
| `send the deck to yash by friday 5pm` (lowercase) | date right, **no person** | Names are found by capital letters. Lowercase names are missed |
| `Tell the team about Yash's promotion` | no person | Names are only taken after `to / for / with / from`, after a verb like call/email/ping, or as `@name` |
| `Lunch with Arjun Kumar` | person "Arjun" | Only the first name is kept |
| `Reply to John Doe` / `Email maria.g@x.com the contract` | "John" / no person | Email addresses are not turned into names in quick capture (the .eml importer does this) |
| Daylight saving | calendar-day arithmetic, so DST shifts keep 09:00 at 09:00 | Tested only in IST, which has no DST |

## What the promise finder gets wrong

Measured with `npm run eval` on the synthetic test data (46 messages, 24 labelled promises): **precision 96%,
recall 100%** (see the README). **Read that number with care: I wrote both the test data and the rules, so the
rules are tuned to this data.** On real chats they will do worse. The mistakes it makes even here:

- **Lines with only a date are no longer instructions**: "Flight lands tomorrow at 6pm" is skipped, but "Report by
  Friday" (a deadline word: by, before, till, EOD, tak) still counts, and so would "The flight lands by 6pm".
- **Newsletters**: "We will be performing maintenance on Saturday" looks exactly like a promise.
- **Cancellations are not linked**: "Thursday nahi ho payega" is (correctly) not a promise, but it does not close
  Rohit's earlier "Thursday tak bhej dunga". Both promises from the moved-date case show up, and the user has to
  untick the old one.
- **Hedges by keyword only**: "I'll try", "koshish karunga", "I don't think I'll", "not sure if I can" are skipped,
  but "I'll do my best" is not.
- **Sarcasm by emoji only** (🙄 🙃 😒, "haan haan", "yeah right"). Deadpan sarcasm gets through.
- **Third-person promises are skipped** ("Rohit will send it"), even when the user would want to track them.
- **"We'll"** is treated as a promise by the speaker. In a group it may be nobody's.
- **Groups**: "I'll send it" in a group is attributed to the last other person who wrote, which may be the wrong one.
- **Hinglish coverage is a word list** (`bhej dunga`, `kar dungi`, `dekh lunga`, `karenge`...). Spellings outside it
  ("bhejdunga", "kr dunga") are missed.

These are the cases where the AI extractor (Groq, same `Extractor` interface) is expected to do better. Its
prompt says how to handle hedges, sarcasm, cancellations and moved dates. It is optional and sends the messages
to Groq, so it is off unless the user adds a key.
