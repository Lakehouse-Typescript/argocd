"""Writes the expressions of the fixtures: `python3 cases.py <expr source directory> <output directory>`.

The first argument is the checked out or downloaded source of github.com/expr-lang/expr v1.17.8, whose tests and
generated examples are part of the cases. `strings.jsonl` in the output directory must hold the string literals of its
tests (see README.md).
"""

import json
import random
import sys
from pathlib import Path

from random_cases import random_expressions

SOURCE, OUTPUT = Path(sys.argv[1]), Path(sys.argv[2])
rng = random.Random(20240310)


def write(name, cases):
    seen = dict.fromkeys((env, source) for env, source in cases)
    with open(OUTPUT / f"{name}.jsonl", "w", encoding="utf8") as file:
        for case in seen:
            file.write(json.dumps(case, ensure_ascii=False) + "\n")


# --- The tests of expr itself. Most of what is not an expression is a syntax error, which is a test too.

literals = [json.loads(line) for line in open(OUTPUT / "strings.jsonl", encoding="utf8")]
# Depends on the time of day.
UNSTABLE = ("now()", "string($env)", "string(add)", "string(greet)")
write("upstream", [("mock", s) for s in literals if len(s) <= 2000 and not any(u in s for u in UNSTABLE)])

generated = (SOURCE / "testdata/generated.txt").read_text(encoding="utf8").splitlines()
generated += (SOURCE / "test/fuzz/fuzz_corpus.txt").read_text(encoding="utf8").splitlines()
generated = sorted({s for s in generated if s and not any(u in s for u in UNSTABLE)})
write("generated", [("gen", s) for s in rng.sample(generated, 3000)])

# --- Every function and operator with every kind of value.

VALUES = """nil|true|false|0|1|-3|7|2.0|0.5|-2.75|1e300|big|small|half|""|"word"|"42"|" x "|"0x1F"|uni|upper|lines|json|when
[]|ints|floats|words|mixed|nested|items|object|hollow|none|missing|1..5|[1,2,3]|["b","a"]|[3.5, 1]|{a: 1}|{}|$env|add
time.Now()|time.Now().Month()|time.Now().Weekday()|duration("90m")|split("a,b", ",")|groupBy(ints, # % 2)|toPairs({a:1})
toPairs({a:1})[0]|fromPairs([[1, 2]])|concat([])|keys({a:1})|sort(ints)|b"ab"|b"\\xff\\x00"|time.Now|first(words)|ints[1:3]
words[0:2]|9007199254740993|"é"|"a"|date("2024-02-29")|duration("1.5s")|65|1.5e10|[nil]|[[1,2],[3,4]]|[time.Now()]|["a", 1]"""
VALUES = [value for line in VALUES.splitlines() for value in line.split("|")]
FUNCTIONS = """len type abs ceil floor round int float string trim trimPrefix trimSuffix upper lower split replace repeat join
indexOf lastIndexOf hasPrefix hasSuffix max min mean median toJSON fromJSON toBase64 fromBase64 duration date timezone first
last get take keys values toPairs fromPairs reverse uniq concat flatten sort bitnot sum count""".split()
FUNCTIONS_OF_TWO = """trim trimPrefix trimSuffix split splitAfter join indexOf lastIndexOf hasPrefix hasSuffix max min mean
median date get take concat sort bitand bitor bitxor bitnand bitshl bitshr bitushr repeat""".split()
PREDICATE_FUNCTIONS = """all any one none map filter find findIndex findLast findLastIndex count sum groupBy sortBy""".split()
PREDICATES = ["#", "true", "# > 1", "#.n", "#index", "# == 1", "{# in [1,2]}"]
OPERATORS = """+ - * / % ** ^ == != < > <= >= in not_in matches contains startsWith endsWith .. ?? and or""".split()
METHODS = """Year() Month() Day() Hour() Unix() String() Format("Jan_2,_2006_at_3:04pm_(MST)") Add(duration("1h"))
Sub(date("2024-01-01")) Truncate(duration("1h")) Round(duration("1h")) Minutes() Seconds() Milliseconds() Hours()
Before(date("2024-01-01")) AddDate(0,1,0) Weekday() YearDay() IsZero() UTC() Location() Equal(time.Now()) Compare(time.Now())
Nanosecond() Foo() UnixMilli() Abs() Date() In(timezone("Asia/Tokyo")) ISOWeek() Zone() GoString()""".split()
INDEXES = ["0", "-1", "1", "100", '"a"', "1.0", "nil", '"n"', "true", "big", "1:2", "1:", "-2:", ":-1", "5:2", ":100", '"a":1']
TEXTS = ['"a,b,,c"', '""', '"é,ö"', '"aaa"', '","', '"a"', "uni", '"世界"', "lines"]

single = [f"{f}({v})" for f in FUNCTIONS for v in VALUES]
single += [f"{f}({v}, {p})" for f in PREDICATE_FUNCTIONS for v in VALUES for p in PREDICATES]
single += [f"reduce({v}, #acc + #{rest})" for v in VALUES for rest in ("", ", 0")]
single += [form.replace("V", v) for v in VALUES for form in ("-V", "!V", "V ? 1 : 2", "V()", "V?.x", "(V).x", "[V]", "{x: V}")]
single += [f"({v}).{m.replace('_', ' ')}" for v in VALUES for m in METHODS]
single += [f"({v})[{i}]" for v in VALUES for i in INDEXES]
double = [f"{v} {op.replace('_', ' ')} {w}" for v in VALUES for op in OPERATORS for w in VALUES]
double += [f"{f}({v}, {w})" for v in VALUES for f in FUNCTIONS_OF_TWO for w in VALUES]
texts = [f"{f}({a}, {b}, {n})" for f in ("split", "splitAfter") for a in TEXTS for b in TEXTS for n in range(-1, 4)]
texts += [f'replace({a}, {b}, "-", {n})' for a in TEXTS for b in TEXTS for n in range(-1, 4)]
texts += [f"{f}({a}, {b})" for f in ("indexOf", "lastIndexOf", "trim", "trimSuffix") for a in TEXTS for b in TEXTS]
systematic = rng.sample(single, 2500) + rng.sample(double, 3500) + rng.sample(texts, 500)
write("systematic", [("values", s) for s in systematic if not any(u in s for u in UNSTABLE)])

# --- Times and durations.

LAYOUTS = """2006-01-02|15:04:05|Jan 2, 2006 at 3:04pm (MST)|Mon Jan _2 15:04:05 2006|Monday, 02-Jan-06 15:04:05 MST
2006-01-02T15:04:05Z07:00|2006-01-02T15:04:05.999999999Z07:00|2006-01-02T15:04:05.000Z0700|02 Jan 06 15:04 -0700|3:04PM
Jan _2 15:04:05.000000|2006 002 15h|06/1/2 03:4:5 pm -07:00:00|January __2 -07|2006-01-02 15:04:05.000 MST|20060102150405
Z07|2 Jan 2006 .000 ,999|15:04:05,000|05.9|Z070000 Z07:00:00|1/2/06|_2/01/2006 PM"""
LAYOUTS = [layout for line in LAYOUTS.splitlines() for layout in line.split("|")]
ZONES = """UTC America/New_York Asia/Kolkata Europe/Zurich Asia/Tokyo America/Sao_Paulo Pacific/Apia Australia/Lord_Howe
Europe/Dublin America/St_Johns Etc/GMT+5 Asia/Kathmandu""".split()
MOMENTS = """2024-02-29T00:00:00Z 2024-07-14T23:59:59.987654321Z 1999-12-31T12:00:00+05:30 2024-03-10T07:30:00Z
2024-11-03T06:30:00Z 9999-01-30T23:59:59Z 1987-07-20T20:17:40.5-04:00 2024-10-27T01:30:00Z 1985-06-15T01:02:03.004Z""".split()
MOMENTS = [f'time.Parse("{moment}")' for moment in MOMENTS]
OLD = ['time.Parse("0001-01-01T00:00:00Z")', 'time.Parse("1900-01-01T00:00:00Z")']
TIME_METHODS = """Year Month Day Hour Minute Second Nanosecond Weekday YearDay Unix UnixMilli UnixMicro UnixNano ISOWeek Clock Date
IsZero UTC GoString Zone Location String IsDST""".split()
DURATIONS = """1h30m 0s 1ns 999ns 1us 1500us 1.5s 59.9999s -1h2m3.004s 2562047h47m16.854775807s 100h 1ms 12345678ns""".split()
DURATION_METHODS = "Hours Minutes Seconds Milliseconds Microseconds Nanoseconds String Abs".split()
ODD_DURATIONS = """1h1 1.h 1.5.5h .5h +5m - + 1H 1d 3000000h 1e3s -0s 00001h 1h-2m 1μs 9223372036854775807ns
9223372036854775808ns -9223372036854775808ns""".split() + ["1h 2m", " 1h"]
TIME_TEXTS = """2024-02-29|2024-2-9|24-02-29|2024-02-29T10:11:12Z|2024-02-29T10:11:12+01:00|2024-02-29 10:11:12.5|10:11:12
10:11:12.123|3:04PM|Feb 29, 2024 at 3:04pm (PST)|Thu Feb 29 10:11:12 2024|Thu Feb  9 10:11:12 2024|Fri Feb 29 10:11:12 2024
Thursday, 29-Feb-24 10:11:12 GMT|29 Feb 24 10:11 -0700|29 feb 24 10:11 +0000|20240229101112|2024 060 10h|2024-02-29T24:00:00Z
2024-02-29T10:60:00Z|2023-02-29|2024-00-10|2024-02-29T10:11:12Zx|2024-02-29T10:11:12+25:00|2024-02-29T10:11||x|02/29/24
29 Feb 2024 .123 ,4|10:11:12,123|12.5|0:1:2|13:04PM|0:04AM|12:04AM|12:04pm|Z|+01|-0130|2024-02-29 10:11:12.000 CEST
2024-02-29 10:11:12.000 +03|2024-02-29 10:11:12.000 GMT+3|2024-02-29 10:11:12.000 WITA|2024-02-29 10:11:12.000 ABCDE"""
TIME_TEXTS = [text for line in TIME_TEXTS.splitlines() for text in line.split("|")]
WALL_CLOCKS = ["2024-03-10 02:30", "2024-11-03 01:30", "2024-07-01 12:00", "1995-01-01 00:00", "2050-07-01 12:00"]


def quote(text):
    return json.dumps(text, ensure_ascii=False)


times = [f"{t}.Format({quote(layout)})" for t in MOMENTS + OLD for layout in LAYOUTS]
times += [f"{t}.{method}()" for t in MOMENTS + OLD for method in TIME_METHODS]
for t in MOMENTS:
    zoned = [f'{t}.In(timezone("{zone}"))' for zone in ZONES]
    times += [f"{z}.{rest}" for z in zoned for rest in ("String()", "IsDST()", "AddDate(0, 1, 0)", "AddDate(0, 0, 1).Zone()")]
    times += [f"{t}.{m}(duration({quote(d)}))" for m in ("Truncate", "Round", "Add") for d in DURATIONS + ["24h", "7m"]]
    times += [f"{t}{form.replace('U', u)}" for u in MOMENTS + OLD for form in (".Sub(U)", ".Compare(U)", ".Equal(U)", " - U")]
for d in DURATIONS:
    times += [f"duration({quote(d)}).{method}()" for method in DURATION_METHODS]
    times += [f"duration({quote(d)}).{m}(duration({quote(e)}))" for m in ("Round", "Truncate") for e in DURATIONS]
    times += [f"duration({quote(d)}) {op} duration({quote(e)})" for op in ("+", "<=") for e in DURATIONS]
times += [f'date("{wall}", "2006-01-02 15:04", "{zone}")' for zone in ZONES for wall in WALL_CLOCKS]
times += [f"duration({quote(d)})" for d in ODD_DURATIONS]
times += [f"date({quote(text)})" for text in TIME_TEXTS]
times += [f"date({quote(text)}, {quote(layout)})" for text in TIME_TEXTS for layout in LAYOUTS]
write("times", [("values", s) for s in rng.sample(times, 1800)])

# --- What Argo CD users write, and corner cases, by hand.

hand = Path(__file__).with_name("cases.txt").read_text(encoding="utf8")
cases, env = [], ""
for line in hand.splitlines():
    if line.startswith("# "):
        env = line[2:].split(" ")[0]
    elif line:
        cases.append((env, line.replace("⏎", "\n")))
write("handwritten", cases)

# --- Random nested expressions that mostly make sense.

write("random", [("values", s) for s in random_expressions(rng, 3000)])
