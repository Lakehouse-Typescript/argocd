/** Says in words when a cron schedule starts, for the simple forms that most people use. */

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;
const NAMES = new Map(DAYS.map((day, index) => [day.slice(0, 3).toLowerCase(), index]));

const numberIn = (text: string, limit: number): number | undefined =>
  /^\d{1,2}$/.test(text) && Number(text) <= limit ? Number(text) : undefined;

const dayOf = (text: string): number | undefined => {
  const day = NAMES.get(text.toLowerCase()) ?? numberIn(text, 7);
  return day === undefined ? undefined : day % 7;
};

/** The names of the days of a list such as `1-5` or `sat,sun`. */
function namesOfDays(field: string): string | undefined {
  const parts: string[] = [];
  for (const part of field.split(',')) {
    const [first = '', last, ...rest] = part.split('-');
    const from = dayOf(first);
    const to = last === undefined ? from : dayOf(last);
    if (from === undefined || to === undefined || rest.length > 0) return undefined;
    parts.push(from === to ? `${DAYS[from]}` : `${DAYS[from]} to ${DAYS[to]}`);
  }
  return parts.join(', ');
}

const twoDigits = (value: number): string => String(value).padStart(2, '0');

/** Undefined for schedules that have no short description. */
export function describeSchedule(schedule: string): string | undefined {
  const [minutes = '', hours = '', day, month, weekdays = '', ...rest] = schedule.trim().split(/\s+/);
  if (rest.length > 0 || day !== '*' || month !== '*') return undefined;
  if (minutes === '*' && hours === '*' && weekdays === '*') return 'every minute';
  const minute = numberIn(minutes, 59);
  if (minute === undefined) return undefined;
  const when = weekdays === '*' ? 'every day' : namesOfDays(weekdays);
  if (when === undefined) return undefined;
  if (hours === '*') return `every hour at minute ${minute}${weekdays === '*' ? '' : `, ${when}`}`;
  const times = hours.split(',').map((hour) => numberIn(hour, 23));
  if (times.includes(undefined)) return undefined;
  return `${when} at ${times.map((hour = 0) => `${twoDigits(hour)}:${twoDigits(minute)}`).join(' and ')}`;
}
