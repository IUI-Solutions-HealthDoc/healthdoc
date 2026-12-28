import { localizeField, translate, type MessageKey, type SupportedLocale } from "@/lib/i18n";

const UHID_PATTERN = /^IN-[A-Z]{2}-[A-Z0-9_]{1,20}-\d{4}-\d{6,}-\d$/;
const THID_PATTERN = /^TH-[A-Z0-9_]{1,20}-\d{6}-\d{4,}$/;
const FORBIDDEN_NAME_CHARACTERS = /[\d<>{}\[\]|\\^~`@#$%*_=+;]/u;

export function digitsOnly(value: string): string {
  return value.replace(/\D/g, "");
}

export function normaliseIndianMobileInput(value: string): string | null {
  const raw = value.trim();
  if (!raw) return null;
  if (/[^\d+\- ]/.test(raw) || (raw.includes("+") && !raw.startsWith("+"))) return null;

  let digits = digitsOnly(raw);
  if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);

  if (!/^[6-9]\d{9}$/.test(digits)) return null;
  return `+91${digits}`;
}

export function isValidPatientName(value: string): boolean {
  const name = value.trim().replace(/\s+/g, " ");
  return name.length >= 2 && !FORBIDDEN_NAME_CHARACTERS.test(name);
}

export function isValidAbhaInput(value: string): boolean {
  const raw = value.trim();
  return /^[\d -]+$/.test(raw) && digitsOnly(raw).length === 14;
}

export function normaliseUhidInput(value: string): string {
  return value.trim().toUpperCase();
}

export function isValidUhidInput(value: string): boolean {
  const norm = normaliseUhidInput(value);
  return UHID_PATTERN.test(norm) || THID_PATTERN.test(norm);
}

/**
 * Today on this machine's calendar as YYYY-MM-DD. `toISOString()` is the UTC
 * date, which is still yesterday in India until 05:30 — a baby born after
 * midnight could not have their date of birth entered.
 */
export function localToday(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** India Post PIN codes are six digits and never start with 0. */
export function isValidPincodeInput(value: string): boolean {
  return /^[1-9]\d{5}$/.test(value.trim());
}

/** ISO 3166-2:IN subdivision codes, the same scheme the state field's examples use. */
export const INDIAN_STATES: ReadonlyArray<{ code: string; name: string; name_hi: string }> = [
  { code: "AN", name: "Andaman and Nicobar Islands", name_hi: "अंडमान और निकोबार द्वीपसमूह" },
  { code: "AP", name: "Andhra Pradesh", name_hi: "आंध्र प्रदेश" },
  { code: "AR", name: "Arunachal Pradesh", name_hi: "अरुणाचल प्रदेश" },
  { code: "AS", name: "Assam", name_hi: "असम" },
  { code: "BR", name: "Bihar", name_hi: "बिहार" },
  { code: "CH", name: "Chandigarh", name_hi: "चंडीगढ़" },
  { code: "CT", name: "Chhattisgarh", name_hi: "छत्तीसगढ़" },
  { code: "DH", name: "Dadra and Nagar Haveli and Daman and Diu", name_hi: "दादरा और नगर हवेली और दमन और दीव" },
  { code: "DL", name: "Delhi", name_hi: "दिल्ली" },
  { code: "GA", name: "Goa", name_hi: "गोवा" },
  { code: "GJ", name: "Gujarat", name_hi: "गुजरात" },
  { code: "HP", name: "Himachal Pradesh", name_hi: "हिमाचल प्रदेश" },
  { code: "HR", name: "Haryana", name_hi: "हरियाणा" },
  { code: "JH", name: "Jharkhand", name_hi: "झारखंड" },
  { code: "JK", name: "Jammu and Kashmir", name_hi: "जम्मू और कश्मीर" },
  { code: "KA", name: "Karnataka", name_hi: "कर्नाटक" },
  { code: "KL", name: "Kerala", name_hi: "केरल" },
  { code: "LA", name: "Ladakh", name_hi: "लद्दाख" },
  { code: "LD", name: "Lakshadweep", name_hi: "लक्षद्वीप" },
  { code: "MH", name: "Maharashtra", name_hi: "महाराष्ट्र" },
  { code: "ML", name: "Meghalaya", name_hi: "मेघालय" },
  { code: "MN", name: "Manipur", name_hi: "मणिपुर" },
  { code: "MP", name: "Madhya Pradesh", name_hi: "मध्य प्रदेश" },
  { code: "MZ", name: "Mizoram", name_hi: "मिज़ोरम" },
  { code: "NL", name: "Nagaland", name_hi: "नागालैंड" },
  { code: "OR", name: "Odisha", name_hi: "ओडिशा" },
  { code: "PB", name: "Punjab", name_hi: "पंजाब" },
  { code: "PY", name: "Puducherry", name_hi: "पुडुचेरी" },
  { code: "RJ", name: "Rajasthan", name_hi: "राजस्थान" },
  { code: "SK", name: "Sikkim", name_hi: "सिक्किम" },
  { code: "TG", name: "Telangana", name_hi: "तेलंगाना" },
  { code: "TN", name: "Tamil Nadu", name_hi: "तमिलनाडु" },
  { code: "TR", name: "Tripura", name_hi: "त्रिपुरा" },
  { code: "UP", name: "Uttar Pradesh", name_hi: "उत्तर प्रदेश" },
  { code: "UT", name: "Uttarakhand", name_hi: "उत्तराखंड" },
  { code: "WB", name: "West Bengal", name_hi: "पश्चिम बंगाल" },
];

export function isValidStateCode(value: string): boolean {
  return INDIAN_STATES.some((state) => state.code === value);
}

/** A stored code in words; a code from another list is shown as it is. */
export function stateName(code: string | null | undefined, locale: SupportedLocale): string | null {
  const state = INDIAN_STATES.find((item) => item.code === code);
  return state ? localizeField(state.name, state.name_hi, locale) : code ?? null;
}

/** Patient photos the server accepts; it sniffs the bytes, this only saves a round trip. */
export const PHOTO_MIME_TYPES: ReadonlyArray<string> = ["image/jpeg", "image/png"];

export interface DerivedAgeInfo {
  years: number;
  months: number;
  days: number;
  displayText: string;
}

/** `locale` defaults to the language on screen. */
export function deriveAgeFromDob(
  dobString: string,
  referenceDate = new Date(),
  locale?: SupportedLocale,
): DerivedAgeInfo | null {
  if (!dobString) return null;
  // `new Date("YYYY-MM-DD")` is UTC midnight, but the arithmetic below reads
  // local fields; west of UTC that is the previous day. Build it locally.
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dobString);
  const dob = parts
    ? new Date(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3]))
    : new Date(dobString);
  if (isNaN(dob.getTime())) return null;

  let years = referenceDate.getFullYear() - dob.getFullYear();
  let months = referenceDate.getMonth() - dob.getMonth();
  let days = referenceDate.getDate() - dob.getDate();

  if (days < 0) {
    months -= 1;
    const prevMonthDays = new Date(referenceDate.getFullYear(), referenceDate.getMonth(), 0).getDate();
    days += prevMonthDays;
  }
  if (months < 0) {
    years -= 1;
    months += 12;
  }

  if (years < 0) return null;

  const count = (value: number, one: MessageKey, many: MessageKey) => translate(value === 1 ? one : many, locale, { count: value });
  const dayCount = () => count(days, "age.dayCount", "age.dayCount_plural");
  const monthCount = () => count(months, "age.monthCount", "age.monthCount_plural");
  const yearCount = () => count(years, "age.yearCount", "age.yearCount_plural");
  let displayText: string;
  if (years === 0 && months === 0) {
    displayText = translate("age.newborn", locale, { age: dayCount() });
  } else if (years === 0) {
    displayText = translate("age.infant", locale, { age: `${monthCount()}, ${dayCount()}` });
  } else if (years < 5) {
    displayText = `${yearCount()}, ${monthCount()}`;
  } else {
    displayText = yearCount();
  }

  return { years, months, days, displayText };
}

