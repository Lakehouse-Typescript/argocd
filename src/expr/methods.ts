/**
 * The methods that expressions may call, by the Go type of the receiver.
 *
 * This table is the only way from an expression to a method: nothing else of a class can be reached.
 */
import { panic } from './errors.ts';
import { GoDuration, type GoLocation, GoTime } from './time.ts';
import {
  BOOL,
  DURATION,
  FLOAT,
  func,
  type GoType,
  INT,
  INT64,
  LOCATION,
  MONTH,
  STRING,
  TIME,
  WEEKDAY,
} from './types.ts';
import {
  BoundMethod,
  formatValue,
  GoNumber,
  type Int,
  int,
  isNullish,
  typeName,
  wrongType,
} from './values.ts';

export interface Method {
  /** The type of the method with its receiver as the first parameter, as Go shows it. */
  readonly type: GoType;
  /** The type without the receiver. */
  readonly boundType: GoType;
  readonly call: (receiver: unknown, args: readonly unknown[]) => unknown;
}

type Methods = ReadonlyMap<string, Method>;

/** Builds the methods of one type. The arguments have been checked when an implementation is called. */
class MethodTable<Receiver> {
  readonly methods = new Map<string, Method>();
  private readonly receiver: GoType;

  constructor(receiver: GoType) {
    this.receiver = receiver;
  }

  add(
    name: string,
    params: readonly GoType[],
    results: GoType | readonly GoType[],
    call: (receiver: Receiver, args: readonly never[]) => unknown,
  ): this {
    const resultTypes = 'name' in results ? [results] : results;
    this.methods.set(name, {
      type: func([this.receiver, ...params], resultTypes),
      boundType: func(params, resultTypes),
      call: call as Method['call'],
    });
    return this;
  }
}

const int64 = (value: Int): GoNumber => new GoNumber('int64', int(value));
const float = (value: number): unknown => (Number.isInteger(value) ? new GoNumber('float64', value) : value);

// Methods with several results return the first one, which is all that an expression can see.
const TIME_METHODS = new MethodTable<GoTime>(TIME)
  .add('Add', [DURATION], TIME, (t, [d]: readonly GoDuration[]) => t.Add(d as GoDuration))
  .add('AddDate', [INT, INT, INT], TIME, (t, [y, m, d]: readonly unknown[]) =>
    t.AddDate(Number(y), Number(m), Number(d)),
  )
  .add('After', [TIME], BOOL, (t, [u]: readonly GoTime[]) => t.After(u as GoTime))
  .add('Before', [TIME], BOOL, (t, [u]: readonly GoTime[]) => t.Before(u as GoTime))
  .add('Clock', [], [INT, INT, INT], (t) => t.Hour())
  .add('Compare', [TIME], INT, (t, [u]: readonly GoTime[]) => t.Compare(u as GoTime))
  .add('Date', [], [INT, MONTH, INT], (t) => t.Year())
  .add('Day', [], INT, (t) => t.Day())
  .add('Equal', [TIME], BOOL, (t, [u]: readonly GoTime[]) => t.Equal(u as GoTime))
  .add('Format', [STRING], STRING, (t, [layout]: readonly string[]) => t.Format(layout as string))
  .add('GoString', [], STRING, (t) => t.GoString())
  .add('Hour', [], INT, (t) => t.Hour())
  .add('ISOWeek', [], [INT, INT], (t) => t.ISOWeek().year)
  .add('In', [LOCATION], TIME, (t, [zone]: readonly (GoLocation | null)[]) =>
    zone ? t.In(zone) : panic('time: missing Location in call to Time.In'),
  )
  .add('IsDST', [], BOOL, (t) => t.IsDST())
  .add('IsZero', [], BOOL, (t) => t.IsZero())
  .add('Local', [], TIME, (t) => t.Local())
  .add('Location', [], LOCATION, (t) => t.Location())
  .add('Minute', [], INT, (t) => t.Minute())
  .add('Month', [], MONTH, (t) => new GoNumber('time.Month', t.Month()))
  .add('Nanosecond', [], INT, (t) => t.Nanosecond())
  .add('Round', [DURATION], TIME, (t, [d]: readonly GoDuration[]) => t.Round(d as GoDuration))
  .add('Second', [], INT, (t) => t.Second())
  .add('String', [], STRING, (t) => t.String())
  .add('Sub', [TIME], DURATION, (t, [u]: readonly GoTime[]) => t.Sub(u as GoTime))
  .add('Truncate', [DURATION], TIME, (t, [d]: readonly GoDuration[]) => t.Truncate(d as GoDuration))
  .add('UTC', [], TIME, (t) => t.UTC())
  .add('Unix', [], INT64, (t) => int64(t.Unix()))
  .add('UnixMicro', [], INT64, (t) => int64(t.UnixMicro()))
  .add('UnixMilli', [], INT64, (t) => int64(t.UnixMilli()))
  .add('UnixNano', [], INT64, (t) => int64(t.UnixNano()))
  .add('Weekday', [], WEEKDAY, (t) => new GoNumber('time.Weekday', t.Weekday()))
  .add('Year', [], INT, (t) => t.Year())
  .add('YearDay', [], INT, (t) => t.YearDay())
  .add('Zone', [], [STRING, INT], (t) => t.Zone().name).methods;

const DURATION_METHODS = new MethodTable<GoDuration>(DURATION)
  .add('Abs', [], DURATION, (d) => d.Abs())
  .add('Hours', [], FLOAT, (d) => float(d.Hours()))
  .add('Microseconds', [], INT64, (d) => int64(d.Microseconds()))
  .add('Milliseconds', [], INT64, (d) => int64(d.Milliseconds()))
  .add('Minutes', [], FLOAT, (d) => float(d.Minutes()))
  .add('Nanoseconds', [], INT64, (d) => int64(d.Nanoseconds()))
  .add('Round', [DURATION], DURATION, (d, [m]: readonly GoDuration[]) => d.Round(m as GoDuration))
  .add('Seconds', [], FLOAT, (d) => float(d.Seconds()))
  .add('String', [], STRING, (d) => d.String())
  .add('Truncate', [DURATION], DURATION, (d, [m]: readonly GoDuration[]) =>
    d.Truncate(m as GoDuration),
  ).methods;

const named = (type: GoType): Methods =>
  new MethodTable<GoNumber>(type).add('String', [], STRING, (value) => formatValue(value)).methods;

const METHODS = new Map<string, Methods>([
  [TIME.name, TIME_METHODS],
  [DURATION.name, DURATION_METHODS],
  [MONTH.name, named(MONTH)],
  [WEEKDAY.name, named(WEEKDAY)],
  [
    LOCATION.name,
    new MethodTable<GoLocation>(LOCATION).add('String', [], STRING, (zone) => zone.String()).methods,
  ],
]);

/** Finds a method by the name of the receiver's type. */
export const methodOf = (type: string, name: string): Method | undefined => METHODS.get(type)?.get(name);

/** Types of methods that expr-lang calls without reflection when the checker finds them. */
const DIRECT_TYPES: ReadonlySet<string> = new Set([
  'func(string) string',
  'func(time.Duration) time.Duration',
  'func(time.Duration) time.Time',
  'func(time.Time) bool',
  'func(time.Time) time.Duration',
]);

/** The value of a nil argument. */
function zeroOf(type: GoType): unknown {
  switch (type.name) {
    case TIME.name:
      return new GoTime(-62_135_596_800);
    case DURATION.name:
      return new GoDuration(0n);
    case INT.name:
      return 0;
    case STRING.name:
      return '';
    default:
      return null;
  }
}

/** Takes a method of a value, like `t.Format`, or returns `undefined` when there is none. */
export function bindMethod(receiver: unknown, name: string): BoundMethod | undefined {
  const method = methodOf(typeName(receiver), name);
  if (method === undefined) return undefined;
  const { params } = method.boundType.signature as { params: readonly GoType[] };
  return new BoundMethod(method.boundType.name, (args, isChecked) => {
    if (args.length !== params.length) {
      panic(`invalid number of arguments: expected ${params.length}, got ${args.length}`);
    }
    const values = params.map((param, i) => {
      const value = args[i];
      const isDirect = isChecked && DIRECT_TYPES.has(method.boundType.name);
      if (isNullish(value) && !isDirect) return zeroOf(param);
      if (typeName(value) !== param.name) {
        if (isDirect) wrongType(value, param.name);
        panic(`reflect: Call using ${typeName(value)} as type ${param.name}`);
      }
      return value;
    });
    return method.call(receiver, values);
  });
}
