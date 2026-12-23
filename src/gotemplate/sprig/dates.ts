/** Sprig's date functions. */

import type { CallContext } from '../context.ts';
import { defineFunction, type FunctionMap } from '../functions.ts';
import { parseInt64 } from '../strconv.ts';
import {
  durationToString,
  GoTime,
  Location,
  loadLocation,
  parseDuration,
  parseTime,
  roundDuration,
  TimeError,
} from '../time.ts';
import { GoInt, type Value } from '../values.ts';
import { reporting } from './shared.ts';

const SECOND = 1_000_000_000n;
const HOUR = 3600n * SECOND;

/** A date argument: a `time.Time` or Unix seconds; the current time for anything else. */
function toTime(context: CallContext, value: Value, integers: readonly string[]): GoTime {
  if (value instanceof GoTime) return value;
  if (value instanceof GoInt && integers.includes(value.type)) return GoTime.fromUnix(value.value, context);
  return GoTime.now(context);
}

function dateInZone(context: CallContext, layout: string, date: Value, zone: string): string {
  const location = loadLocation(zone, context.timeZone) ?? Location.utc;
  return toTime(context, date, ['int', 'int32', 'int64']).in(location).format(layout);
}

/** The duration written in `text`, or `undefined` when it is not one. */
function tryDuration(text: string): bigint | undefined {
  try {
    return parseDuration(text);
  } catch (error) {
    if (error instanceof TimeError) return undefined;
    throw error;
  }
}

function modify(_: CallContext, change: string, date: GoTime): GoTime {
  const duration = tryDuration(change);
  return duration === undefined ? date : date.add(duration);
}

function mustModify(_: CallContext, change: string, date: GoTime): GoTime {
  return date.add(reporting(TimeError, () => parseDuration(change)));
}

function ago(context: CallContext, date: Value): string {
  const elapsed = GoTime.now(context).subtract(toTime(context, date, ['int', 'int64']));
  return durationToString(roundDuration(elapsed, SECOND));
}

function duration(_: CallContext, seconds: Value): string {
  let count = 0n;
  if (typeof seconds === 'string') count = parseInt64(seconds, 10).value;
  else if (seconds instanceof GoInt && seconds.type === 'int64') count = seconds.value;
  return durationToString(BigInt.asIntN(64, count * SECOND));
}

const UNITS: readonly (readonly [bigint, string])[] = [
  [24n * 365n * HOUR, 'y'],
  [24n * 30n * HOUR, 'mo'],
  [24n * HOUR, 'd'],
  [HOUR, 'h'],
  [60n * SECOND, 'm'],
  [SECOND, 's'],
];

/** A duration in its largest unit, for example `2h`. */
function durationRound(context: CallContext, value: Value): string {
  let length = 0n;
  if (typeof value === 'string') length = tryDuration(value) ?? 0n;
  else if (value instanceof GoInt && value.type === 'int64') length = value.value;
  else if (value instanceof GoTime) length = GoTime.now(context).subtract(value);
  if (length < 0n) length = -length;
  const unit = UNITS.find(([size]) => length > size);
  return unit === undefined ? '0s' : `${length / unit[0]}${unit[1]}`;
}

function toDate(context: CallContext, layout: string, text: string): GoTime {
  return parseTime(layout, text, loadLocation('Local', context.timeZone)!);
}

function lenientToDate(context: CallContext, layout: string, text: string): GoTime {
  try {
    return toDate(context, layout, text);
  } catch (error) {
    if (error instanceof TimeError) return GoTime.zero;
    throw error;
  }
}

const inZone = defineFunction('string, any, string -> string', dateInZone);
const dateModify = defineFunction('string, time -> time', modify);
const mustDateModify = defineFunction('string, time -> time', mustModify);

/** The date functions by name. */
export const DATES: FunctionMap = new Map([
  ['now', defineFunction(' -> time', (context) => GoTime.now(context))],
  ['ago', defineFunction('any -> string', ago)],
  [
    'date',
    defineFunction('string, any -> string', (context, layout, date) =>
      dateInZone(context, layout, date, 'Local'),
    ),
  ],
  ['date_in_zone', inZone],
  ['dateInZone', inZone],
  ['date_modify', dateModify],
  ['dateModify', dateModify],
  ['must_date_modify', mustDateModify],
  ['mustDateModify', mustDateModify],
  ['duration', defineFunction('any -> string', duration)],
  ['durationRound', defineFunction('any -> string', durationRound)],
  [
    'htmlDate',
    defineFunction('any -> string', (context, date) => dateInZone(context, '2006-01-02', date, 'Local')),
  ],
  [
    'htmlDateInZone',
    defineFunction('any, string -> string', (context, date, zone) =>
      dateInZone(context, '2006-01-02', date, zone),
    ),
  ],
  ['toDate', defineFunction('string, string -> time', lenientToDate)],
  [
    'mustToDate',
    defineFunction('string, string -> time', (context, layout, text) =>
      reporting(TimeError, () => toDate(context, layout, text)),
    ),
  ],
  ['unixEpoch', defineFunction('time -> string', (_, date) => String(date.unix))],
]);
