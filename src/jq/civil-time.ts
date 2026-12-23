/** Calendar arithmetic of Go's `time` package: any year, seconds since the epoch, and zones with names. */

const DAY = 86_400;

/** A time zone at one moment. */
export interface Zone {
  name: string;
  /** Seconds east of UTC. */
  offset: number;
}

/** Tells the zone in force at a moment given in seconds since the epoch. */
export type Location = (epochSeconds: number) => Zone;

export const fixedZone = (name: string, offset: number): Location => {
  const zone = { name, offset };
  return () => zone;
};

export const UTC: Location = fixedZone('UTC', 0);

/** Abbreviations of the time zone database that no English locale of `Intl` knows, or that it has wrong. */
const ABBREVIATIONS = new Map<string, readonly [standard: string, daylight: string]>(
  (
    [
      ['CST', '', 'Asia/Shanghai Asia/Taipei Asia/Macau'],
      ['CST', 'CDT', 'America/Havana'],
      ['ChST', '', 'Pacific/Guam Pacific/Saipan'],
      ['EST', 'EDT', 'EST5EDT'],
      ['GMT', '', 'GMT'],
      ['GMT', 'BST', 'Europe/Guernsey Europe/Isle_of_Man Europe/Jersey'],
      ['GMT', 'IST', 'Europe/Dublin'],
      ['HKT', '', 'Asia/Hong_Kong'],
      ['HST', 'HDT', 'America/Adak'],
      ['IST', 'IDT', 'Asia/Jerusalem'],
      ['JST', '', 'Asia/Tokyo Japan'],
      ['KST', '', 'Asia/Seoul Asia/Pyongyang'],
      ['MSK', '', 'Europe/Moscow Europe/Kirov Europe/Volgograd Europe/Simferopol'],
      ['MST', '', 'America/Hermosillo America/Dawson America/Whitehorse'],
      ['MST', 'MDT', 'America/Ciudad_Juarez America/Mazatlan'],
      ['PKT', '', 'Asia/Karachi'],
      ['PST', '', 'Asia/Manila'],
      ['SST', '', 'Pacific/Midway Pacific/Pago_Pago'],
      ['WIB', '', 'Asia/Jakarta Asia/Pontianak'],
      ['WIT', '', 'Asia/Jayapura'],
      ['WITA', '', 'Asia/Makassar'],
    ] as const
  ).flatMap(([standard, daylight, zones]) =>
    zones.split(' ').map((zone) => [zone, [standard, daylight]] as const),
  ),
);

/** Zones for which `Intl` has an abbreviation, but the time zone database only a number. */
const NUMERIC_ZONES: ReadonlySet<string> = new Set([
  'Africa/Casablanca',
  'Africa/El_Aaiun',
  'America/Miquelon',
  'Antarctica/Casey',
  'Antarctica/Troll',
  'Asia/Colombo',
  'Asia/Dubai',
  'Asia/Muscat',
  'Australia/Eucla',
  'Australia/Lord_Howe',
]);

/** Each knows the abbreviations used in its part of the world. */
const LOCALES = ['en-US', 'en-GB', 'en-AU', 'en-ZA', 'en-IN', 'en-CA'];

const zoneFormats = new Map<string, Intl.DateTimeFormat>();

function zoneText(
  date: Date,
  timeZone: string,
  locale: string,
  timeZoneName: 'short' | 'longOffset',
): string {
  const key = `${locale} ${timeZoneName} ${timeZone}`;
  let format = zoneFormats.get(key);
  if (format === undefined) {
    format = new Intl.DateTimeFormat(locale, { timeZone, timeZoneName });
    zoneFormats.set(key, format);
  }
  return format.formatToParts(date).find(({ type }) => type === 'timeZoneName')?.value ?? '';
}

/** Seconds east of UTC, from texts like `GMT`, `GMT-03:30` and `GMT+00:53:28`. */
function offsetAt(date: Date, timeZone: string): number {
  const [, sign, hours, minutes, seconds = '0'] =
    /([+-])(\d+):(\d+)(?::(\d+))?$/.exec(zoneText(date, timeZone, 'en-US', 'longOffset')) ?? [];
  if (sign === undefined) return 0;
  const offset = Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
  return sign === '-' ? -offset : offset;
}

function abbreviation(date: Date, timeZone: string, offset: number): string {
  const known = ABBREVIATIONS.get(timeZone);
  if (known !== undefined) {
    const winter = offsetAt(new Date(Date.UTC(date.getUTCFullYear(), 0, 1)), timeZone);
    return (offset === winter ? undefined : known[1]) || known[0];
  }
  for (const locale of NUMERIC_ZONES.has(timeZone) ? [] : LOCALES) {
    const name = zoneText(date, timeZone, locale, 'short');
    if (!/^(GMT|UTC)[+-]/.test(name)) return name;
  }
  // The database uses numbers where no abbreviation is in common use.
  const minutes = Math.floor(Math.abs(offset) / 60);
  const digits = [Math.floor(minutes / 60), minutes % 60].map((n) => String(n).padStart(2, '0'));
  return `${offset < 0 ? '-' : '+'}${digits[0]}${minutes % 60 === 0 ? '' : digits[1]}`;
}

/** Outside the range of `Date`, zones keep the offset they have at its limits. */
const MAX_DATE_SECONDS = 8_640_000_000_000;
const dateOf = (epochSeconds: number): Date =>
  new Date(Math.min(Math.max(epochSeconds, -MAX_DATE_SECONDS), MAX_DATE_SECONDS) * 1000);

/** A zone of the IANA time zone database. Throws a `RangeError` when `Intl` does not know the name. */
export function ianaZone(timeZone: string): Location {
  zoneText(new Date(0), timeZone, 'en-US', 'longOffset');
  return (epochSeconds) => {
    const date = dateOf(epochSeconds);
    const offset = offsetAt(date, timeZone);
    return { name: abbreviation(date, timeZone, offset), offset };
  };
}

/** The zone of this process (`TZ`). */
export const LOCAL: Location = (epochSeconds) => {
  const { timeZone } = new Intl.DateTimeFormat().resolvedOptions();
  if (timeZone === 'UTC') return UTC(epochSeconds);
  const date = dateOf(epochSeconds);
  const offset = offsetAt(date, timeZone);
  return { name: abbreviation(date, timeZone, offset), offset };
};

/** Days from 1970-01-01 to a date of the proleptic Gregorian calendar. Months count from 1 and may overflow. */
export function daysFromCivil(year: number, month: number, day: number): number {
  const months = month - 1;
  const y = year + Math.floor(months / 12);
  const m = months - Math.floor(months / 12) * 12 + 1;
  // Years start in March, so that the leap day comes last.
  const shifted = m <= 2 ? y - 1 : y;
  const era = Math.floor(shifted / 400);
  const yearOfEra = shifted - era * 400;
  const dayOfYear = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const dayOfEra = yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear;
  return era * 146_097 + dayOfEra - 719_468;
}

/** A moment split into calendar fields in some zone. */
export interface CivilTime {
  year: number;
  /** 1 to 12. */
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  nanosecond: number;
  /** 0 is Sunday. */
  weekday: number;
  /** 1 to 366. */
  yearDay: number;
  zone: Zone;
  epochSeconds: number;
}

/** Splits a moment into calendar fields. */
export function civilFromEpoch(epochSeconds: number, nanosecond: number, location: Location): CivilTime {
  const zone = location(epochSeconds);
  const local = epochSeconds + zone.offset;
  // The remainder is exact even for seconds beyond 2^53.
  const rest = ((local % DAY) + DAY) % DAY;
  const days = Math.round((local - rest) / DAY);
  const z = days + 719_468;
  const era = Math.floor(z / 146_097);
  const dayOfEra = z - era * 146_097;
  const yearOfEra = Math.floor(
    (dayOfEra -
      Math.floor(dayOfEra / 1460) +
      Math.floor(dayOfEra / 36_524) -
      Math.floor(dayOfEra / 146_096)) /
      365,
  );
  const dayOfYear = dayOfEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
  const mp = Math.floor((5 * dayOfYear + 2) / 153);
  const day = dayOfYear - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp < 10 ? mp + 3 : mp - 9;
  const year = yearOfEra + era * 400 + (month <= 2 ? 1 : 0);
  return {
    year,
    month,
    day,
    hour: Math.floor(rest / 3600),
    minute: Math.floor(rest / 60) % 60,
    second: rest % 60,
    nanosecond,
    weekday: (((days + 4) % 7) + 7) % 7,
    yearDay: days - daysFromCivil(year, 1, 1) + 1,
    zone,
    epochSeconds,
  };
}

/** Seconds since the epoch of a wall-clock time. Fields may overflow, as in `time.Date`. */
export function epochFromCivil(
  [year, month, day, hour, minute, second]: readonly [number, number, number, number, number, number],
  location: Location,
): number {
  const local = daysFromCivil(year, month, day) * DAY + hour * 3600 + minute * 60 + second;
  const guess = location(local).offset;
  const offset = location(local - guess).offset;
  return local - offset;
}

/** The ISO 8601 year and week of a date. */
export function isoWeek(time: CivilTime): { year: number; week: number } {
  // The week belongs to the year of its Thursday.
  const days = daysFromCivil(time.year, time.month, time.day);
  const thursday = civilFromEpoch((days - ((time.weekday + 6) % 7) + 3) * DAY, 0, UTC);
  return { year: thursday.year, week: Math.floor((thursday.yearDay - 1) / 7) + 1 };
}

export const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

export const WEEKDAYS = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
] as const;
