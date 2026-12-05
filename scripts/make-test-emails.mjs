// Writes testdata/emails/*.eml: synthetic emails (no real people) for the import tests.
// Run: node scripts/make-test-emails.mjs
import { mkdirSync, writeFileSync } from "node:fs";

const dir = new URL("../testdata/emails/", import.meta.url);
mkdirSync(dir, { recursive: true });
const b64 = (s) => Buffer.from(s, "utf8").toString("base64").replace(/.{76}/g, "$&\r\n");
const word = (s) => `=?UTF-8?B?${Buffer.from(s, "utf8").toString("base64")}?=`;
const ME = "Ananya Rao <ananya.rao@example.com>";

const mails = {
  "01-contract-draft.eml": `From: Neha Kapoor <neha@clientco.example.com>
To: ${ME}
Subject: Contract draft
Date: Tue, 01 Dec 2026 10:15:00 +0530
Message-ID: <contract-1@clientco.example.com>
Content-Type: text/plain; charset=utf-8

Hi Ananya,

Good call today. I'll send the signed contract by Thursday.
Could you share the updated SOW by tomorrow EOD?

Regards,
Neha
`,
  "02-re-contract-draft.eml": `From: ${ME}
To: Neha Kapoor <neha@clientco.example.com>
Subject: Re: Contract draft
Date: Wed, 02 Dec 2026 16:00:00 +0530
Message-ID: <contract-2@example.com>
In-Reply-To: <contract-1@clientco.example.com>
Content-Type: text/plain; charset=utf-8

Hi Neha,

Sharing the updated SOW now (attached). I will also loop in our legal team on Friday.

Best,
Ananya

On Tue, 1 Dec 2026 at 10:15, Neha Kapoor <neha@clientco.example.com> wrote:
> Hi Ananya,
>
> Good call today. I'll send the signed contract by Thursday.
> Could you share the updated SOW by tomorrow EOD?
`,
  "03-laptop-order.eml": `From: Karan Gupta <karan@vendor.example.com>
To: ${ME}
Subject: Laptop order #4471
Date: Wed, 02 Dec 2026 12:30:00 +0530
Message-ID: <order-4471@vendor.example.com>
MIME-Version: 1.0
Content-Type: multipart/alternative; boundary="b1"

--b1
Content-Type: text/plain; charset=utf-8
Content-Transfer-Encoding: quoted-printable

Hi Ananya,

Thanks for the PO. We will deliver the 5 laptops by next Monday. Invoice wil=
l follow.

Karan
--b1
Content-Type: text/html; charset=utf-8

<p>Hi Ananya,</p><p>Thanks for the PO. We will deliver the 5 laptops by next Monday. Invoice will follow.</p><p>Karan</p>
--b1--
`,
  "04-checklist-hinglish.eml": `From: Priya Shah <priya.shah@example.com>
To: ${ME}
Subject: ${word("Launch checklist ✅")}
Date: Fri, 04 Dec 2026 11:20:00 +0530
Message-ID: <checklist@example.com>
MIME-Version: 1.0
Content-Type: text/plain; charset=utf-8
Content-Transfer-Encoding: base64

${b64("Hi Ananya,\n\nChecklist attach kar diya hai. Social media posts main parso tak schedule kar dungi.\n\nPriya\n")}
`,
  "05-investor-update.eml": `From: ${ME}
To: Yash Mehta <yash.mehta@example.com>
Subject: Investor update
Date: Fri, 04 Dec 2026 18:05:00 +0530
Message-ID: <inv-update@example.com>
Content-Type: text/plain; charset=utf-8

Hi Yash,

I'll draft the investor update email by Monday 11am and send it to you for review.

--
Ananya Rao
Launch squad
`,
  "06-fwd-deposit.eml": `From: Yash Mehta <yash.mehta@example.com>
To: ${ME}
Subject: Fwd: Venue deposit
Date: Fri, 04 Dec 2026 19:00:00 +0530
Message-ID: <fwd-deposit@example.com>
Content-Type: text/plain; charset=utf-8

FYI, see below. Nothing needed from you.

-----Original Message-----
From: Venue Desk <bookings@venue.example.com>
Sent: Friday, December 4, 2026 6:40 PM
To: Yash Mehta <yash.mehta@example.com>
Subject: Venue deposit

I'll pay back the deposit tomorrow if you cancel before Sunday.
`,
  "07-maintenance-notice.eml": `From: Team Tasker <noreply@tasker.example.com>
To: ${ME}
Subject: Scheduled maintenance
Date: Sat, 05 Dec 2026 08:00:00 +0530
Message-ID: <maint-77@tasker.example.com>
Content-Type: text/plain; charset=utf-8

Hello,

We will be performing maintenance on Saturday night. No action is needed.

The Tasker team
`,
  "08-invoice-delay.eml": `From: Rohit Verma <rohit.verma@example.com>
To: ${ME}
Subject: Re: GST invoice
Date: Sat, 05 Dec 2026 12:10:00 +0530
Message-ID: <gst-3@example.com>
Content-Type: text/plain; charset=utf-8

Hey Ananya, sorry for the delay on the invoice. Will send it by Monday EOD for sure.

Rohit
`,
  "09-social-calendar.eml": `From: ${ME}
To: Priya Shah <priya.shah@example.com>
Subject: Social calendar
Date: Sat, 05 Dec 2026 13:00:00 +0530
Message-ID: <social-cal@example.com>
Content-Type: text/plain; charset=utf-8

Priya, can you send me the final social calendar by Tuesday?

Thanks!
Ananya
`,
};

for (const [name, body] of Object.entries(mails)) writeFileSync(new URL(name, dir), body.replace(/\r?\n/g, "\r\n"));
console.log(`wrote ${Object.keys(mails).length} emails`);
