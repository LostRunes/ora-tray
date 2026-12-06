// Phone numbers for the Telegram sign-in: what the user typed + the picked country -> +<code><number>.

import { getCountryCallingCode, parsePhoneNumberFromString, type CountryCode } from "libphonenumber-js";

/** The number in international form (+919876543210), or "" if nothing was typed. */
export function toInternational(text: string, cc: CountryCode): string {
  const t = text.trim();
  if (!t) return "";
  const p = parsePhoneNumberFromString(t, t.startsWith("+") ? undefined : cc);
  if (p) return p.number;
  const digits = t.replace(/\D/g, "");
  return t.startsWith("+") ? `+${digits}` : `+${getCountryCallingCode(cc)}${digits.replace(/^0+/, "")}`;
}

