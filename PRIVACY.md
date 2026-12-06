# Ora Tray privacy policy

Last updated: 6 December 2026

Ora Tray ("Ora") is a desktop app that remembers the promises you make and the ones made to you. It runs
on your computer. **There is no Ora server:** nobody behind Ora receives, stores, sells or shares your
data, and Ora has no analytics or tracking.

With every connection switched off (the default), Ora makes no network requests at all.

## What Ora reads from Google, and why

Google access is optional. It starts only when you click **Sign in with Google** in Connections.

- **Gmail (read only, `gmail.readonly`).** Ora reads new messages you receive or send *after* you
  connect, skipping the Promotions and Social tabs. It uses them only to find promises, tasks and due
  dates in them, which it then shows you to approve. Ora never sends, deletes, labels or changes mail.
- **Google Calendar (`calendar.events`).** Ora writes an event only when you click **Add to Google
  Calendar** on a promise. The event holds the promise's title, the person, your notes and the due time.
  Ora does not read your existing events.
- **Your Google account's email address** is used to show which account is connected.

Ora asks for no other Google permissions.

## Where your data is kept

- **On your device only.** Promises and queued messages are kept in an encrypted database (`ora.db`,
  SQLCipher, AES-256) in your user profile. A message waiting to be checked is deleted once you add or
  skip what Ora found in it.
- **Sign-in tokens** (the Google refresh token, and Telegram's session or bot token if you connect it)
  are kept only in your operating system's keychain (Windows Credential Manager, macOS Keychain or the
  Linux Secret Service). They are never written to a file and never sent anywhere except back to the
  service they belong to.
- **Sync between your own devices** is optional and goes through a folder you choose. Everything Ora puts
  there is encrypted end to end with keys that only your paired devices hold.

## What leaves your device

Only what a connection you switched on needs:

| Connection | Goes to | What is sent |
|---|---|---|
| Google | Google (Gmail, Calendar, sign-in) | your access token; one calendar event each time you click *Add to Google Calendar* |
| Telegram (optional) | Telegram | your sign-in, and the requests needed to receive your new messages. Ora never sends messages from your account |
| AI extractor (optional) | Groq (`api.groq.com`) | see below |

**AI.** Ora finds promises with rules that run on your device. You can optionally add your own Groq API
key in Settings and choose the AI extractor on the **Import** screen. Only then is the text of the chats
or emails you are importing sent to Groq to find promises in them. **Messages Ora receives from Gmail
(through Google's API) and from Telegram are never sent to an AI service;** they are checked on your
device only.

## No selling, no sharing, no advertising

Ora does not sell, rent or share your data. It does not use it for advertising, and it does not use it to
train AI models. Nobody but you can read it.

## Google API Services User Data Policy

Ora's use and transfer of information received from Google APIs will adhere to the
[Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy),
including the Limited Use requirements.

## Removing access and deleting your data

- **In Ora:** Connections → **Disconnect** (Google) or **Sign out** (Telegram). For Google, Ora also
  revokes its token at Google, deletes the token from the keychain and drops any queued Gmail messages.
- **At Google:** remove Ora Tray at [myaccount.google.com/permissions](https://myaccount.google.com/permissions).
- **Everything:** Settings → **Delete everything** erases your promises and queued messages on this device
  and on your paired devices. Uninstalling Ora and deleting its data folder also removes its database.

Promises you already added stay in Ora until you delete them. Events you added to Google Calendar stay in
your calendar until you delete them there.

## Changes

If this policy changes, the new version will be published in this file, with a new date above.

## Contact

Questions or requests: open an issue at
[github.com/LostRunes/ora-tray/issues](https://github.com/LostRunes/ora-tray/issues).
