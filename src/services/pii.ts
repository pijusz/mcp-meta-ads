import { createHash } from "node:crypto";

/**
 * PII normalization + SHA256 hashing per Meta's matching rules.
 *
 * References:
 *   https://developers.facebook.com/documentation/ads-commerce/conversions-api/parameters/customer-information-parameters
 *   https://developers.facebook.com/documentation/ads-commerce/marketing-api/audiences/guides/custom-audiences
 *
 * Normalizers return "" for blank input and throw PiiError for input that can't
 * be normalized. A wrong hash never matches and nothing reports it.
 */

/** Messages name the field and the problem, never the value. */
export class PiiError extends Error {
  constructor(
    field: string,
    readonly problem: string,
  ) {
    super(`Invalid ${field}: ${problem}`);
    this.name = "PiiError";
  }
}

export interface HashContext {
  /** Raw or already-hashed ISO country. Drives US ZIP and state handling. */
  country?: string;
  /**
   * Customer-file rules: city, state and first initial are a-z only, and a phone
   * may omit its country code when the row has a COUNTRY.
   */
  audience?: boolean;
}

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

const SHA256 = /^[a-f0-9]{64}$/i;
const MD5 = /^[a-f0-9]{32}$/i;
const US_HASH = sha256Hex("us");

function isUs(country?: string): boolean {
  const c = country?.trim().toLowerCase();
  return c === US_HASH || c?.replace(/[^a-z]/g, "") === "us";
}

/** Letters that NFD does not decompose into a base letter plus an accent. */
const LATIN_FOLD: Record<string, string> = {
  ł: "l",
  đ: "d",
  ð: "d",
  ø: "o",
  ı: "i",
  ß: "ss",
  æ: "ae",
  œ: "oe",
  þ: "th",
};

function toAscii(field: string, value: string): string {
  const folded = value
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[łđðøıßæœþ]/g, (c) => LATIN_FOLD[c] ?? c);
  if (/[^a-z]/.test(folded)) {
    throw new PiiError(field, "use Roman a-z letters");
  }
  return folded;
}

/** Lowercase, composed (NFC), without punctuation, symbols or whitespace. */
function squash(value: string): string {
  return value
    .toLowerCase()
    .normalize("NFC")
    .replace(/[\p{P}\p{S}\s]/gu, "");
}

export function normalizeEmail(value: string): string {
  const email = value.trim().toLowerCase();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@.]+$/.test(email)) {
    throw new PiiError("email", "expected name@domain.tld");
  }
  return email;
}

export function normalizePhone(value: string, context: HashContext = {}): string {
  const raw = value.trim();
  if (!raw) return "";
  if (/\p{L}/u.test(raw)) {
    throw new PiiError("phone", "remove letters and extensions");
  }
  // Whether the trunk 0 stays depends on the country, so don't guess.
  if (/\d\s*\(0\)/.test(raw)) {
    throw new PiiError("phone", 'remove the "(0)" trunk prefix');
  }
  const digits = raw.replace(/\D/g, "");
  const isNational = /^0(?!0)/.test(digits);
  if (isNational && !(context.audience && context.country?.trim())) {
    throw new PiiError("phone", "include the country code");
  }
  const phone = digits.replace(/^0+/, "");
  if (phone.length < 7 || phone.length > 15) {
    throw new PiiError("phone", "expected 7-15 digits including the country code");
  }
  return phone;
}

/** Keeps accents and non-Latin scripts: Meta hashes them as UTF-8. */
export function normalizeName(value: string): string {
  const name = squash(value);
  if (name && !/\p{L}/u.test(name)) throw new PiiError("name", "contains no letters");
  return name;
}

/** First five characters of a first/last name (CAPI). */
export function normalizeF5(value: string): string {
  return [...normalizeName(value)].slice(0, 5).join("");
}

export function normalizeFi(value: string, context: HashContext = {}): string {
  const initial = [...normalizeName(value)][0] ?? "";
  return context.audience && initial
    ? toAscii("first initial", initial).slice(0, 1)
    : initial;
}

function normalizePlace(field: string, value: string, context: HashContext): string {
  const squashed = squash(value);
  const place = squashed.replace(/\p{N}/gu, "");
  if (squashed && !place) throw new PiiError(field, "contains no letters");
  return context.audience && place ? toAscii(field, place) : place;
}

export function normalizeCity(value: string, context: HashContext = {}): string {
  return normalizePlace("city", value, context);
}

export function normalizeState(value: string, context: HashContext = {}): string {
  const state = normalizePlace("state", value, context);
  if (state && isUs(context.country) && !/^[a-z]{2}$/.test(state)) {
    throw new PiiError("state", "US states need the 2-letter code");
  }
  return state;
}

/**
 * US ZIPs keep the first 5 digits. Without a country only the unmistakable
 * ZIP+4 form is shortened, so other 5-digit postcodes stay whole.
 */
export function normalizeZip(value: string, country?: string): string {
  const raw = value.trim();
  const zip = squash(raw);
  if (!zip) return "";
  if (/[^a-z0-9]/.test(zip)) {
    throw new PiiError("postal code", "expected letters a-z and digits");
  }
  if (isUs(country)) {
    if (!/^\d{5}(\d{4})?$/.test(zip)) {
      throw new PiiError("postal code", "US ZIP codes have 5 digits (or ZIP+4)");
    }
    return zip.slice(0, 5);
  }
  return !country?.trim() && /^\d{5}-\d{4}$/.test(raw) ? zip.slice(0, 5) : zip;
}

// ISO 3166-1 alpha-2, plus XK (Kosovo).
const COUNTRIES = new Set(
  (
    "ad ae af ag ai al am ao aq ar as at au aw ax az ba bb bd be bf bg bh bi bj bl bm bn bo bq br bs bt bv bw by bz " +
    "ca cc cd cf cg ch ci ck cl cm cn co cr cu cv cw cx cy cz de dj dk dm do dz ec ee eg eh er es et fi fj fk fm fo fr " +
    "ga gb gd ge gf gg gh gi gl gm gn gp gq gr gs gt gu gw gy hk hm hn hr ht hu id ie il im in io iq ir is it je jm jo jp " +
    "ke kg kh ki km kn kp kr kw ky kz la lb lc li lk lr ls lt lu lv ly ma mc md me mf mg mh mk ml mm mn mo mp mq mr ms mt mu mv mw mx my mz " +
    "na nc ne nf ng ni nl no np nr nu nz om pa pe pf pg ph pk pl pm pn pr ps pt pw py qa re ro rs ru rw " +
    "sa sb sc sd se sg sh si sj sk sl sm sn so sr ss st sv sx sy sz tc td tf tg th tj tk tl tm tn to tr tt tv tw tz " +
    "ua ug um us uy uz va vc ve vg vi vn vu wf ws xk ye yt za zm zw"
  ).split(" "),
);

export function normalizeCountry(value: string): string {
  if (!value.trim()) return "";
  const country = value.toLowerCase().replace(/[^a-z]/g, "");
  if (!COUNTRIES.has(country)) {
    throw new PiiError(
      "country",
      "expected an ISO 3166-1 2-letter code, e.g. us, gb, lt",
    );
  }
  return country;
}

export function normalizeGender(value: string): string {
  const v = value.trim().toLowerCase();
  if (!v) return "";
  if (v === "m" || v === "male") return "m";
  if (v === "f" || v === "female") return "f";
  throw new PiiError("gender", "expected m, f, male or female");
}

/** Accepts YYYYMMDD, year-first dates, and D/M/YYYY or M/D/YYYY when unambiguous. */
export function normalizeDob(value: string): string {
  const v = value.trim();
  if (!v) return "";
  let year = 0;
  let month = 0;
  let day = 0;
  const yearFirst =
    /^(\d{4})(\d{2})(\d{2})$/.exec(v) ??
    /^(\d{4})[-/. ](\d{1,2})[-/. ](\d{1,2})(?:T.*)?$/i.exec(v);
  const yearLast = /^(\d{1,2})[-/. ](\d{1,2})[-/. ](\d{4})$/.exec(v);
  if (yearFirst) {
    [year, month, day] = yearFirst.slice(1).map(Number);
  } else if (yearLast) {
    const [a, b, y] = yearLast.slice(1).map(Number);
    if (a <= 12 && b <= 12 && a !== b) {
      throw new PiiError("date of birth", "day and month are ambiguous, use YYYY-MM-DD");
    }
    year = y;
    [month, day] = a > 12 ? [b, a] : [a, b];
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  const isReal = date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  if (!isReal || year < 1900 || date.getTime() > Date.now()) {
    throw new PiiError("date of birth", "expected a real past date as YYYY-MM-DD");
  }
  return `${year}${String(month).padStart(2, "0")}${String(day).padStart(2, "0")}`;
}

export function normalizeDoby(value: string): string {
  const v = value.trim();
  if (!v) return "";
  if (!/^\d{4}$/.test(v) || Number(v) < 1900 || Number(v) > new Date().getFullYear()) {
    throw new PiiError("birth year", "expected YYYY from 1900 to this year");
  }
  return v;
}

function twoDigits(field: string, value: string, max: number): string {
  const v = value.trim();
  if (!v) return "";
  if (!/^\d{1,2}$/.test(v) || Number(v) < 1 || Number(v) > max) {
    throw new PiiError(field, `expected 1-${max}`);
  }
  return v.padStart(2, "0");
}

export function normalizeDobm(value: string): string {
  return twoDigits("birth month", value, 12);
}

export function normalizeDobd(value: string): string {
  return twoDigits("birth day", value, 31);
}

/** Mobile advertiser IDs are sent raw, never hashed. */
export function normalizeMadid(value: string): string {
  const id = value.trim().toLowerCase();
  if (!id) return "";
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) {
    throw new PiiError("mobile advertiser ID", "expected an unhashed UUID with hyphens");
  }
  if (/^[0-]+$/.test(id)) {
    throw new PiiError("mobile advertiser ID", "all zeros means tracking is off");
  }
  return id;
}

type Normalizer = (value: string, context: HashContext) => string;

const HASHED: Record<string, Normalizer> = {
  EMAIL: normalizeEmail,
  PHONE: normalizePhone,
  FN: normalizeName,
  LN: normalizeName,
  FI: normalizeFi,
  F5FIRST: normalizeF5,
  F5LAST: normalizeF5,
  DOB: normalizeDob,
  DOBY: normalizeDoby,
  DOBM: normalizeDobm,
  DOBD: normalizeDobd,
  CT: normalizeCity,
  ST: normalizeState,
  ZIP: (v, ctx) => normalizeZip(v, ctx.country),
  COUNTRY: normalizeCountry,
  GEN: normalizeGender,
  // CAPI external_id: case matters, because every channel must send the same ID.
  EXTERNAL_ID: (v) => v.trim(),
};

/** Report the caller's column name instead of the normalizer's generic one. */
function nameField<T>(field: string, normalize: () => T): T {
  try {
    return normalize();
  } catch (err) {
    throw err instanceof PiiError ? new PiiError(field, err.problem) : err;
  }
}

/**
 * Normalize and hash one value. SHA256 input passes through; blank input gives
 * "" so SHA256("") is never uploaded as an identifier.
 */
export function hashField(
  fieldType: string,
  value: string,
  context: HashContext = {},
): string {
  const normalizer = HASHED[fieldType];
  if (!normalizer) throw new PiiError(fieldType, "not a hashable field");
  const trimmed = value.trim();
  if (SHA256.test(trimmed)) return trimmed.toLowerCase();
  if (MD5.test(trimmed) && fieldType !== "EXTERNAL_ID") {
    throw new PiiError(fieldType, "MD5 is not supported, send the raw value or SHA256");
  }
  const normalized = nameField(fieldType, () => normalizer(value, context));
  return normalized ? sha256Hex(normalized) : "";
}

// ─── Customer file rows ──────────────────────────────────────────────────────

export type Cell = string | number;

function rawId(value: string): string {
  const id = value.trim();
  if (id && !/^\d+$/.test(id)) throw new PiiError("user ID", "expected digits");
  return id;
}

/** Columns Meta wants unhashed. */
const RAW: Record<string, (value: string) => Cell> = {
  EXTERN_ID: (v) => (v.trim() ? v : ""),
  MADID: normalizeMadid,
  APPUID: rawId,
  PAGEUID: rawId,
  LOOKALIKE_VALUE: (v) => {
    const n = Number(v);
    if (!v.trim() || !Number.isFinite(n) || n < 0) {
      throw new PiiError("LOOKALIKE_VALUE", "expected a number of 0 or more");
    }
    return n;
  },
};

function prepareCell(field: string, value: Cell | undefined, context: HashContext): Cell {
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new PiiError(field, "expected a finite number");
  }
  // Digits past 2^53 are already lost by the time we see them.
  if (typeof value === "number" && value > Number.MAX_SAFE_INTEGER) {
    throw new PiiError(field, "too large for a number, pass it as a string");
  }
  const text = String(value ?? "");
  return RAW[field]
    ? nameField(field, () => RAW[field](text))
    : hashField(field, text, context);
}

function rowContext(schema: string[], row: Cell[]): HashContext {
  const country = row[schema.indexOf("COUNTRY")];
  return { audience: true, country: country === undefined ? undefined : String(country) };
}

/** Prepare one row (aligned to `schema`), throwing on the first bad value. */
export function hashRow(schema: string[], row: Cell[]): Cell[] {
  const context = rowContext(schema, row);
  return schema.map((field, i) => prepareCell(field, row[i], context));
}

export interface PreparedRows {
  data: Cell[][];
  /** Input indexes of rows left out. */
  skippedRows: number[];
  /** Why values were left out → input indexes of the rows they were in. */
  problems: Record<string, number[]>;
}

/** Can't identify a person without another column. */
const WEAK = new Set(["COUNTRY", "LOOKALIKE_VALUE"]);

/**
 * Prepare a batch, leaving out what can't be normalized. A bad cell is blanked
 * and the rest of its row kept, unless `wholeRows` is set: when removing people,
 * a row with fewer keys could match someone else.
 */
export function prepareRows(
  schema: string[],
  rows: Cell[][],
  opts: { wholeRows?: boolean } = {},
): PreparedRows {
  const out: PreparedRows = { data: [], skippedRows: [], problems: {} };
  rows.forEach((row, index) => {
    const note = (problem: string) => {
      out.problems[problem] ??= [];
      out.problems[problem].push(index);
    };
    if (row.length !== schema.length) {
      note(`Expected ${schema.length} values in the row`);
      out.skippedRows.push(index);
      return;
    }
    const context = rowContext(schema, row);
    let drop = false;
    const cells = schema.map((field, i): Cell => {
      try {
        return prepareCell(field, row[i], context);
      } catch (err) {
        if (!(err instanceof PiiError)) throw err;
        note(err.message);
        // A made-up value would skew a value-based audience.
        if (opts.wholeRows || field === "LOOKALIKE_VALUE") drop = true;
        return "";
      }
    });
    if (!drop && !cells.some((c, i) => c !== "" && !WEAK.has(schema[i]))) {
      note("No usable identifier in the row");
      drop = true;
    }
    if (drop) out.skippedRows.push(index);
    else out.data.push(cells);
  });
  return out;
}
