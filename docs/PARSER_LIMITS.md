# What the date and promise parsers get wrong

Ora parses dates and finds promises with hand-written rules (`src/parse.ts`, `src/extract/rules.ts`), with no
date library and no model. That keeps it small, offline and explainable, and it also means it is wrong in
predictable ways. Everything below was checked by running the parser. Reference time: **Thursday 3 Dec 2026, 10:00 IST**.

## How it reads a date

| Words | Becomes |
|---|---|
| `5pm`, `5:30 pm`, `17:00`, `noon` | that time |
| `at 6`, `6 baje` | 1 to 7 is read as PM (`at 6` = 18:00), 8 to 12 as AM; `subah`/`shaam`/`raat` override this |
| `today`, `aaj` / `tonight`, `aaj raat` / `EOD` | today 18:00 / today 20:00 / 18:00 on whatever day is mentioned |
| `tomorrow`, `kal` / `day after tomorrow`, `parso` | next day / in two days, 09:00 unless a time or `subah`/`shaam` is given |
| `Friday`, `by Fri`, `Friday tak` | the next Friday; **today** if it is Friday and the time is still ahead |
| `next Friday` | the Friday *after* the coming one (see below) |
| `end of week`, `eow`, `is hafte` / `next week`, `agle hafte` | Friday 17:00 / next Monday 09:00 |
| `in 2 hours`, `in 30 min`, `in 3 days`, `2 ghante` | now + that much |
| `Friday nahi, Monday tak` | the first date is dropped as rejected, so Monday |

For imports, "now" is **the message's own timestamp**, so "kal" in a message from last Tuesday means last Wednesday.

## Known mistakes

| Input | What Ora does | Why / what would fix it |
|---|---|---|
| `Send the deck by next Friday` | **11 Dec**. Many people mean 4 Dec | "next Friday" is ambiguous in English. Ora picks "the one after this week's". A fix would be to ask: show both dates in the capture preview |
| `We will deliver the laptops by next Monday` (sent Wed 2 Dec) | **14 Dec**; the label in the test data says 7 Dec | Same rule. This is the one wrong due date in the test-data evaluation |
| `Book tickets for the 15th`, `Pay rent on 1 Jan` | no date | Day-of-month and month names are not parsed at all |
| `Finish report by end of month`, `sometime next month`, `in a couple of days` | no date | Not implemented |
| `Call Priya between 4 and 5` | no date | Ranges are not understood |
| `Meet Rohit Monday or Tuesday` | Monday, and the title becomes "Meet Rohit or Tuesday" | Only the first date is taken, and only that one is cut from the title |
| `Review deck before the meeting tomorrow, send notes Friday` | one promise due tomorrow; "send notes Friday" stays in the title | The first date wins. Two actions with two dates in one line are not split |
| `Ping Neha in the evening` | no date | "evening" only sets the hour when there is also a day or a time |
| `Call mom at 8` (at 10:00) | **tomorrow 08:00** | A bare 8 to 12 is read as AM; that has passed, so it moves to tomorrow. The user probably meant 20:00 |
| `Submit by 5pm IST`, `9am EST` | the time in *local* time; "IST"/"EST" stays in the title | Time zones are ignored. Everything is local time |
| `Deck for Yash by Friday` said **on Friday 18:00** | next Friday 09:00 | Correct by the rule ("already past"), but people sometimes mean "tonight" |
| `kal` | always tomorrow | In Hindi *kal* is also **yesterday** ("kal wali file" = yesterday's file). In a promise it is almost always tomorrow, so the rule accepts the error |
| `send the deck to yash by friday 5pm` (lowercase) | date right, **no person** | Names are found by capital letters. Lowercase names are missed |
| `Tell the team about Yash's promotion` | no person | Names are only taken after `to / for / with / from`, after a verb like call/email/ping, or as `@name` |
| `Lunch with Arjun Kumar` | person "Arjun" | Only the first name is kept |
| `Reply to John Doe` / `Email maria.g@x.com the contract` | "John" / no person | Email addresses are not turned into names in quick capture (the .eml importer does this) |
| Daylight saving | calendar-day arithmetic, so DST shifts keep 09:00 at 09:00 | Tested only in IST, which has no DST |

## What the promise finder gets wrong

Measured with `npm run eval` on the synthetic test data (46 messages, 24 labelled promises): **precision 92%,
recall 100%** (see the README). **Read that number with care: I wrote both the test data and the rules, so the
rules are tuned to this data.** On real chats they will do worse. The mistakes it makes even here:

- **"Tomorrow 5pm, as promised."** becomes a promise titled "As promised". A sentence with a deadline counts as an
  instruction, and the rules can't tell it is an answer to a question.
- **Newsletters**: "We will be performing maintenance on Saturday" looks exactly like a promise.
- **Cancellations are not linked**: "Thursday nahi ho payega" is (correctly) not a promise, but it does not close
  Rohit's earlier "Thursday tak bhej dunga". Both promises from the moved-date case show up, and the user has to
  untick the old one.
- **Hedges by keyword only**: "I'll try" and "koshish karunga" are skipped, but "I'll do my best" is not.
- **Sarcasm by emoji only** (🙄 🙃 😒, "haan haan", "yeah right"). Deadpan sarcasm gets through.
- **Third-person promises are skipped** ("Rohit will send it"), even when the user would want to track them.
- **"We'll"** is treated as a promise by the speaker. In a group it may be nobody's.
- **Groups**: "I'll send it" in a group is attributed to the last other person who wrote, which may be the wrong one.
- **Hinglish coverage is a word list** (`bhej dunga`, `kar dungi`, `dekh lunga`, `karenge`...). Spellings outside it
  ("bhejdunga", "kr dunga") are missed.

These are the cases where the AI extractor (Groq, same `Extractor` interface) is expected to do better. Its
prompt says how to handle hedges, sarcasm, cancellations and moved dates. It is optional and sends the messages
to Groq, so it is off unless the user adds a key.
