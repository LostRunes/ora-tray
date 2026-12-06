// Phone number with a country picker (flag + dialling code). Typing the number with its own
// "+code" works too: the picker then follows what was typed.

import { useEffect, useMemo, useRef, useState } from "react";
import { AsYouType, getCountries, getCountryCallingCode, parsePhoneNumberFromString, type CountryCode } from "libphonenumber-js";
import { polyfillCountryFlagEmojis } from "country-flag-emoji-polyfill";
import flagFont from "country-flag-emoji-polyfill/dist/TwemojiCountryFlags.woff2?url";
import { toInternational } from "../phone";

// Windows has no flag emoji; this loads a small bundled flag font (never from the network).
polyfillCountryFlagEmojis("Twemoji Country Flags", flagFont);

const LAST = "ora.phoneCountry";

export function flag(cc: string): string {
  return String.fromCodePoint(...[...cc.toUpperCase()].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65));
}

interface Country {
  cc: CountryCode;
  name: string;
  code: string;
}

let all: Country[] | null = null;
function countries(): Country[] {
  if (all) return all;
  let names: Intl.DisplayNames | null = null;
  try {
    names = new Intl.DisplayNames(["en"], { type: "region" });
  } catch {
    names = null;
  }
  all = getCountries()
    .map((cc) => ({ cc, name: names?.of(cc) ?? cc, code: getCountryCallingCode(cc) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return all;
}

// Time zone -> country, for the first guess (Windows in India is often set to en-US, so the
// language alone would say +1).
const ZONES: Record<string, string> = {
  "Asia/Kolkata": "IN", "Asia/Calcutta": "IN", "Asia/Karachi": "PK", "Asia/Dhaka": "BD", "Asia/Kathmandu": "NP",
  "Asia/Colombo": "LK", "Asia/Dubai": "AE", "Asia/Riyadh": "SA", "Asia/Qatar": "QA", "Asia/Singapore": "SG",
  "Asia/Kuala_Lumpur": "MY", "Asia/Jakarta": "ID", "Asia/Manila": "PH", "Asia/Bangkok": "TH", "Asia/Ho_Chi_Minh": "VN",
  "Asia/Shanghai": "CN", "Asia/Hong_Kong": "HK", "Asia/Tokyo": "JP", "Asia/Seoul": "KR", "Asia/Tehran": "IR",
  "Asia/Jerusalem": "IL", "Europe/London": "GB", "Europe/Dublin": "IE", "Europe/Paris": "FR", "Europe/Berlin": "DE",
  "Europe/Madrid": "ES", "Europe/Rome": "IT", "Europe/Amsterdam": "NL", "Europe/Moscow": "RU", "Europe/Kiev": "UA",
  "Europe/Kyiv": "UA", "Europe/Istanbul": "TR", "Europe/Warsaw": "PL", "Africa/Lagos": "NG", "Africa/Nairobi": "KE",
  "Africa/Cairo": "EG", "Africa/Johannesburg": "ZA", "Australia/Sydney": "AU", "Australia/Melbourne": "AU",
  "Pacific/Auckland": "NZ", "America/Sao_Paulo": "BR", "America/Mexico_City": "MX", "America/Toronto": "CA",
  "America/Vancouver": "CA", "America/Argentina/Buenos_Aires": "AR", "America/Bogota": "CO", "America/Lima": "PE",
};

function defaultCountry(): CountryCode {
  const known = (c: string | undefined) => !!c && countries().some((x) => x.cc === c);
  const saved = localStorage.getItem(LAST) ?? undefined;
  if (known(saved)) return saved as CountryCode;
  let zone = "";
  try {
    zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    zone = "";
  }
  if (known(ZONES[zone])) return ZONES[zone] as CountryCode;
  const region = (navigator.language.split("-")[1] ?? "").toUpperCase();
  return (known(region) ? region : "IN") as CountryCode;
}

export default function PhoneInput({
  onChange,
  onEnter,
}: {
  /** Called with the international form on every change. */
  onChange: (international: string) => void;
  onEnter: () => void;
}) {
  const [cc, setCc] = useState<CountryCode>(defaultCountry);
  const [text, setText] = useState("");
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const box = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);

  // "+44 7700..." typed by hand: follow it in the picker
  const typedCc = useMemo(() => {
    if (!text.trim().startsWith("+")) return null;
    const t = new AsYouType();
    t.input(text);
    return t.getCountry() ?? null;
  }, [text]);
  const shown = typedCc ?? cc;

  useEffect(() => onChange(toInternational(text, cc)), [text, cc, onChange]);

  useEffect(() => {
    if (!open) return;
    setTimeout(() => search.current?.focus(), 0);
    const close = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open]);

  const list = useMemo(() => {
    const s = q.trim().toLowerCase().replace(/^\+/, "");
    if (!s) return countries();
    return countries().filter((c) => c.name.toLowerCase().includes(s) || c.code.startsWith(s) || c.cc.toLowerCase() === s);
  }, [q]);

  const pick = (c: CountryCode) => {
    setCc(c);
    localStorage.setItem(LAST, c);
    // a "+code" typed earlier would fight the picker: keep only the local part
    if (text.trim().startsWith("+")) {
      const p = parsePhoneNumberFromString(text);
      setText(p ? p.nationalNumber : "");
    }
    setOpen(false);
    setQ("");
  };

  const valid = (() => {
    const intl = toInternational(text, cc);
    return !text.trim() || !!parsePhoneNumberFromString(intl)?.isPossible();
  })();

  return (
    <div className="phone" ref={box}>
      <button type="button" className="ghost phone-cc" aria-label="Country code" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="flag">{flag(shown)}</span> +{getCountryCallingCode(shown)} <span className="caret">▾</span>
      </button>
      <input
        type="tel"
        autoComplete="tel-national"
        placeholder="Phone number"
        value={text}
        aria-invalid={!valid}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && text.trim() && onEnter()}
      />
      {open && (
        <div className="phone-menu" role="listbox">
          <input
            ref={search}
            placeholder="Search country or code"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") setOpen(false);
              if (e.key === "Enter" && list[0]) pick(list[0].cc);
            }}
          />
          <ul>
            {list.map((c) => (
              <li key={c.cc} role="option" aria-selected={c.cc === shown} className={c.cc === shown ? "on" : ""} onClick={() => pick(c.cc)}>
                <span className="flag">{flag(c.cc)}</span>
                <span className="grow">{c.name}</span>
                <span className="muted">+{c.code}</span>
              </li>
            ))}
            {!list.length && <li className="muted">No country matches</li>}
          </ul>
        </div>
      )}
    </div>
  );
}
