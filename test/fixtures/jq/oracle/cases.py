"""Writes the programs and inputs that the oracle runs.

    python3 cases.py cli PATH/cli/test.yaml       cases of gojq's own command line tests
    python3 cases.py jq PATH/tests/*.test         cases of the test files of the original jq
    python3 cases.py functions                    every function and operator on values of every type, dates, regexes
    python3 cases.py math                         mathematical functions
    python3 cases.py mutations cli.jsonl jq.jsonl randomly damaged copies of the first two sets
    python3 cases.py argo PATH/util/argo/testdata deletions in Kubernetes objects; run the oracle with -argo

The random choices are seeded, so the output does not change from run to run.
"""
import json
import random
import re
import sys


def write(cases):
    """Prints (program, input as JSON text) pairs, each input once per run of equal ones."""
    seen, last = set(), 'null'
    for program, value in cases:
        if (program, value) in seen:
            continue
        seen.add((program, value))
        if value != last:
            print('{"i": %s}' % value)
            last = value
        print(json.dumps([program], ensure_ascii=False))


def text(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'))


# gojq: cli/test.yaml

FLAGS = {'n': 'null', 's': 'slurp', 'R': 'raw', **dict.fromkeys('crjMCSe')}
LONG_FLAGS = {
    '--null-input': 'null', '--slurp': 'slurp', '--raw-input': 'raw',
    **dict.fromkeys(['--compact-output', '--raw-output', '--join-output', '--monochrome-output', '--color-output',
                     '--tab', '--exit-status', '--raw-output0', '--sort-keys']),
}


class Number(str):
    """A number that keeps its spelling."""


def documents(source):
    decoder = json.JSONDecoder(parse_int=Number, parse_float=Number)
    position = 0
    while True:
        position = re.compile(r'\s*').match(source, position).end()
        if position == len(source):
            return
        value, position = decoder.raw_decode(source, position)
        yield value


def dump(value):
    if isinstance(value, Number):
        return str(value)
    if isinstance(value, list):
        return '[' + ','.join(map(dump, value)) + ']'
    if isinstance(value, dict):
        return '{' + ','.join(text(k) + ':' + dump(v) for k, v in value.items()) + '}'
    return text(value)


def cli_case(case):
    """Cases about files, modules, YAML and flags without a meaning for a library give nothing."""
    args = [str(a) for a in case.get('args') or []]
    modes, program, prefix = set(), None, ''
    while args:
        arg = args.pop(0)
        if arg in ('--arg', '--argjson', '--indent') and len(args) < 2:
            return
        if arg in ('--arg', '--argjson'):
            name, value = args.pop(0), args.pop(0)
            prefix += f'{json.dumps(value) if arg == "--arg" else value} as ${name} | '
        elif arg == '--indent':
            args.pop(0)
        elif arg in LONG_FLAGS:
            modes.add(LONG_FLAGS[arg])
        elif re.fullmatch(r'-[a-zA-Z]+', arg):
            if any(flag not in FLAGS for flag in arg[1:]):
                return
            modes.update(FLAGS[flag] for flag in arg[1:])
        elif program is None and not re.match(r'-[^(]', arg):
            program = arg
        else:
            return
    program = prefix + (program or '.')
    source = case.get('input') or ''
    if 'null' in modes:
        inputs = ['null']
    elif 'raw' in modes:
        inputs = [text(source)] if 'slurp' in modes else [text(line) for line in source.splitlines()]
    else:
        try:
            inputs = [dump(d) for d in documents(source)]
        except ValueError:
            return
        if 'slurp' in modes:
            inputs = ['[' + ','.join(inputs) + ']']
    for value in inputs:
        yield program, value


def cli(path):
    import yaml
    for case in yaml.safe_load(open(path)):
        yield from cli_case(case)


# jq: tests/*.test. A program, an input and the outputs, each on a line of its own, until a blank line.

def blocks(path):
    block = []
    for line in open(path, encoding='utf-8', errors='replace'):
        line = line.rstrip('\n')
        if line.startswith('#'):
            continue
        if line.strip():
            block.append(line)
        elif block:
            yield block
            block = []
    if block:
        yield block


def jq(*paths):
    for path in paths:
        for block in blocks(path):
            if block[0].startswith('%%FAIL'):
                yield block[1], 'null'
            elif len(block) >= 2:
                value = block[1].replace('\ufeff', '')
                try:
                    json.loads(value, parse_constant=lambda _: 1 / 0)
                except (ValueError, ZeroDivisionError):
                    continue
                yield block[0], value


# Functions.

VALUES = [
    None, True, False, 0, -1, 2.5, 123456789012345678901, '', 'abc', 'a,b"c\'<&>\t\\', '日本語😀', [], [1, [2, 'x', None]],
    {}, {'b': 2, 'a': [1]}, 'x' * 50, [['a', 1], ['b', 2]], [3, 1, 2], [{'a': 2, 'b': 1}, {'a': 1, 'b': 2}], '1.50', '-0',
    ' 5', 'true', '2015-03-05T23:51:47Z', 1425599621.678, {'start': 1, 'end': 2},
]
SMALL = [None, True, False, 0, 1, -3, 2.5, '', 'ab', [], [1, 2], {}, {'a': 1}, {'a': {'b': 2}}, 9007199254740993, -2**63]

UNARY = r'''
abs length utf8bytelength keys keys_unsorted values nulls booleans numbers strings arrays objects iterables scalars
add toboolean tonumber tostring type reverse ltrim rtrim trim explode implode ascii_downcase ascii_upcase tojson
fromjson ascii flatten min max sort unique infinite isfinite isinfinite isnan isnormal transpose gmtime localtime
mktime todate fromdate fromdateiso8601 todateiso8601 first last to_entries from_entries paths leaf_paths any all
recurse error @text @json @html @uri @urid @csv @tsv @sh @base64 @base64d tostream fromstream not empty env $ENV
$__loc__ splits combinations walk(.) have_literal_numbers have_decnum pick(.a) getpath([]) input debug halt
error(null) floor sqrt modf frexp .[] .[]? .a .[0] .[-1] .[1:] .[:-1] .[0:2] .. -. +. .+. .-. .*. ./. .%. .==. .<.
[.]|contains([.]) limit(1;.[]?) skip(1;.[]?) nth(0;.[]?) until(true;.) isempty(.[]?) toarray map(.) map_values(.)
add(.[]?) del(.[0]) del(.a) del(.[]) to_entries|from_entries with_entries(.) group_by(.) sort_by(.) unique_by(.)
min_by(.) max_by(.) @json"x\(.)y" @sh"echo\(.)" @csv"\([.])" @html"<\(.)>" "\(.)" .["a","b"]? ascii(65) [paths]
[leaf_paths] [..] [tostream] fromstream(tostream) getpath(["a",0]) tojson|fromjson @base64|@base64d @uri|@urid
ltrimstr("a") rtrimstr("c") trimstr("a") strings|test("a") indices(1) .[[1]] index("a") rindex("a") indices("")
has(0) has("a") in([1,2]) in({"a":1}) inside([1]) inside("abc") join(",") join(1) split(",") split("")
startswith("a") endswith("c") splits("b") test("B";"i") match("b") capture("(?<x>b)") scan("[a-z]") sub("b";"X")
gsub("";"-") gsub("(?<l>[a-z])";"\(.l)\(.l)") bsearch(1) bsearch("b") strftime("%Y-%m-%d") strflocaltime("%Y%Z")
strptime("%Y-%m-%dT%H:%M:%SZ") @text"a\(1,2)b" ltrimstr(1) format("json") format("nope") format(1) flatten(1)
flatten(-1) flatten("a") combinations(2) error("x") halt_error halt_error(1) halt_error("x") setpath([];1)
setpath(["a"];1) setpath([0];1) setpath(1;1) delpaths([[0]]) delpaths([["a"]]) delpaths(1) delpaths([1])
paths(type=="number") getpath(1) getpath([1,2,3]) splits(1) @nope getpath(["a","b"])? limit(-1;.) nth(-1;.)
skip(-1;.) .a=1 .[0]=1 .[1:2]=[9] .a|=1 .[0]|=empty .[]|=. .a+=1 .a//=1 .a?//2 .[-5]=1 (.a,.b)=1 .[]+=1
to_entries[] $x .foo.bar .foo[0] .["a"] .[{"start":0,"end":1}] .[null] .[true] .[1.7] .["a",0] path(..)
[.[]?|tojson] [limit(3;repeat(.))] ltrimstr({}) input_line_number get_search_list $__prog_args modulemeta
getpath(["a"])=3 paths(..) tojson|test("1") significand logb gamma trunc round ceil
'''.split()

TIMES = [0, 1425599621.678, -1.5, 951782400, 1709251199.999, -62135596801, 253402300800, 1e10, 68169600]
BROKEN_DOWN = [
    [2024, 1, 10, 12, 3, 4.5, 1, 41], [2024], [], [2024, 13, 45, 30, 70, 80], [2024, -1, 0], [2024, 1, 'x'], [-5, 0, 1],
    [2024, 1.9, 3.7, 4.2, 5.9, 6.25], [0, 0, 0, 0, 0, 0], [10000, 0, 1], [1969, 11, 31, 23, 59, 59.5],
]
PARSED = [
    ('2015-03-05T23:51:47Z', '%Y-%m-%dT%H:%M:%SZ'), ('Thu, 05 Mar 2015 23:51:47 +0900', '%a, %d %b %Y %H:%M:%S %z'),
    ('10:20 PM', '%I:%M %p'), ('2015 64', '%Y %j'), ('1425599621', '%s'), ('Mar  5 2015', '%b %e %Y'),
    ('15-3-5', '%y-%m-%d'), ('69-3-5', '%y-%m-%d'), ('68-3-5', '%y-%m-%d'), ('2015W10 4', '%GW%V %u'),
    ('20150305', '%Y%m%d'), ('5/3/15', '%D'), ('2015-03-05', '%F'), ('23:51:47', '%T'), ('23:51', '%R'),
    ('2015-02-30', '%Y-%m-%d'), ('2015-13-01', '%Y-%m-%d'), ('2015-3-5 x', '%Y-%m-%d'), ('2015', '%Y-%m'),
    ('+09:00', '%z'), ('+0900', '%z'), ('+09', '%z'), ('-00:30', '%:z'), ('Z', '%z'), ('UTC', '%Z'), ('JST', '%Z'),
    ('  2015', '%Y'), ('2015.123456', '%Y.%f'), ('Thursday March', '%A %B'), ('thu mar', '%a %b'), ('thurs', '%a'),
    ('%', '%%'), ('a', '%'), ('a', '%Q'), ('12 am', '%I %p'), ('12 PM', '%I %p'), ('13 PM', '%I %p'), ('24:00', '%H:%M'),
    ('23:60', '%H:%M'), ('23:59:60', '%T'), ('23:59:61', '%T'), ('366 2015', '%j %Y'), ('366 2016', '%j %Y'),
    ('10 2015 1', '%U %Y %w'), ('10 2015 1', '%W %Y %w'), ('20 15', '%C %y'),
    ('0001-01-01T00:00:00Z', '%Y-%m-%dT%H:%M:%SZ'), ('\t2015\n1', '%t%Y%n%m'), ('Thu Mar  5 23:51:47 2015', '%c'),
    ('03/05/15', '%x'), ('11:51:47 PM', '%r'), ('11:51:47 PM', '%X'), ('', '%Y'), ('', ''),
    ('2015-03-05T10:00:00 +0100', '%Y-%m-%dT%H:%M:%S %z'),
]
REGEXES = [
    ('a+', None), ('(a)(b)?', 'g'), ('(?<x>a)|(?<y>b)', 'g'), ('', ''), ('', 'g'), ('^', 'gm'), ('.', 'g'), ('.', 'gm'),
    ('\\b', 'g'), ('a*?', 'g'), ('[[:alpha:]]+', 'g'), ('\\p{L}+', 'g'), ('A', 'gi'), ('(', ''), ('a', 'x'), ('a', 'gxs'),
    ('(?=a)', ''), ('\\1', ''), ('a{2,1}', ''), ('a{1001}', ''), ('[b-a]', ''), ('*', ''), ('\\d+(?:\\.\\d+)?', 'g'),
    ('(?i)ABC', ''), ('$', 'g'), ('😀', 'g'), ('\\x{1F600}', 'g'), ('(?P<z>.)', 'g'), ('é', 'gi'), ('(?s).+', ''),
    ('\\Aa', ''), ('a\\z', 'g'), ('[^a]', 'g'), ('\\Qa.b\\E', 'g'),
]
MATCHED = ['aab', 'baac ABC', '', 'x\ny\naa', '日本😀é É😀', 'a.b a+b 12.5', 'ab' * 20]
JSON_TEXTS = [
    '1', '1.0', '1e1000', '-0', '-0.0', '01', '1.', '.5', '+1', 'NaN', 'nan', '[1,2', '[1 2]', '{"a":1,"a":2}', '{a:1}',
    '"\\u00e9\\ud83d\\ude00"', '"\\ud800"', '"\\x"', '"\t"', '""', 'tru', 'null null', '  [] ', '{"a"}', '{"a":}', '[,]',
    '123456789012345678901234567890', '1.7976931348623157e309', '"abc', '\ufeff1', '{"b":[{"c":null}],"a":{}}', '1E5',
    '1e-400', '0x10', '-', '[1,]', '{,}', "'a'", '"a"b', '\x00', '',
]
NUMBERS = '''1e1000 0.1 1e21 1e20 1e-7 1.5e300 123456789012345678901234567890 9007199254740993 0.30000000000000004
100000000000000000000000 1e17 5e-324 3.0e0 -1.25e-10 4.35 1e6 -9007199254740993 4503599627370497.5'''.split()


def functions():
    values, small = text(VALUES), text(SMALL)
    for f in UNARY:
        yield f'.[] | [try ({f}) catch {{e: .}}]', values
    for value in (None, 'abc', [3, 1, 2]):
        for f in UNARY:
            yield f, text(value)
    for op in ['+', '-', '*', '/', '%', '==', '!=', '<', '<=', '>', '>=', 'and', 'or', '//']:
        yield f'.[] as $l | [.[] as $r | try ($l {op} $r) catch .]', small
    for f in '''contains inside has index rindex indices join split startswith endswith ltrimstr bsearch flatten getpath
                delpaths error splits test'''.split():
        yield f'.[] as $l | [.[] as $r | try ($l | [{f}($r)]) catch .]', small
    times = text(TIMES)
    for s in 'aAbBcCdDeFgGhHIjklmMnNpPqrRsSTtuUvVwWxXyYzZ%+E0123456789:L':
        yield f'[.[]|strftime("%{s}")]', times
    for flag in '-_0^#:':
        yield '[("dHIjmMSYyeklaAbBpPsUVWCFzZTcDuwGg"/"")[] as $s | .[0,1,3] | strftime("[%%%s\\($s)]")]' % flag, times
    for width in ['3', '10', '03', '_5', '-4', '^10', '010', '::', 'E', 'O', '3^', 'f', '6f', '3N', '9N', 'L', '3L', 'Q', ' ']:
        yield '[("dYaBjsNLzHZ%%"/"")[] as $s | .[0,1] | strftime("[%%%s\\($s)]")]' % width, times
    for layout in ['%', 'abc%', '', '%Q %q %E', '%A, %B %d, %Y']:
        yield f'[.[]|strftime({text(layout)})]', times
    for f in ['mktime', 'todate', 'strftime("%c %j %U %G-W%V-%u")', 'strftime("%s %N %z %Z")', 'strflocaltime("%c %z %Z")']:
        yield f'.[] | try {f} catch .', text(BROKEN_DOWN)
    for f in ['gmtime', 'todate', 'localtime', 'gmtime|mktime', 'gmtime|todate', 'date', 'dateadd("seconds";10)',
              'datesub("seconds";10)', 'strftime("%s")']:
        yield f'[.[] | {f}]', text(TIMES + [1e18, -1e12, 1.9999999999])
    for f in ['fromdate', 'fromdateiso8601', 'todate', 'dateadd("seconds";3)', 'date']:
        yield f'.[] | try {f} catch .', text(['2015-03-05T23:51:47Z', '2015-03-05T23:51:47.123Z', '2015-03-05', 'x'])
    for value, layout in PARSED:
        yield f'strptime({text(layout)})|.,mktime', text(value)
    for regex, _ in REGEXES:
        for f in ['[scan(%s)]', 'split(%s;null)', '[splits(%s)]', 'capture(%s)', '[sub(%s;"x","y")]']:
            yield f % text(regex), text('aab baac 12.5')
    for regex, flags in REGEXES:
        args = text(regex) + (f';{text(flags)}' if flags is not None else '')
        yield f'.[] | try [match({args})] catch .', text(MATCHED)
        yield f'.[] | try test({args}) catch .', text(MATCHED)
        yield f'.[] | try gsub({text(regex)};"<\\(.)>"{f";{text(flags)}" if flags else ""}) catch .', text(MATCHED)
    for f in ['fromjson', 'tonumber', '[.,.]|tojson', 'tojson|fromjson']:
        yield f'.[] | try ({f}) catch .', text(JSON_TEXTS)
    for f in ['.', 'tostring', '@text', '.+0', '-.', '[.,.]|tojson', 'floor', '.%7', '.*1.5', '.-1']:
        yield f'.[] | {f}', '[' + ','.join(NUMBERS) + ']'
    for number in NUMBERS:
        yield number, 'null'
        yield f'[{number}]|tojson', 'null'


# Mathematics.

MATH_1 = '''sin cos tan asin acos atan sinh cosh tanh asinh acosh atanh floor round nearbyint rint ceil trunc significand
fabs sqrt cbrt exp exp10 exp2 expm1 log log10 log1p log2 logb gamma tgamma lgamma erf erfc j0 j1 y0 y1 frexp modf abs
length isnan isinfinite isnormal isfinite'''.split()
MATH_2 = '''atan2 copysign drem fdim fmax fmin fmod hypot jn nextafter nexttoward remainder ldexp scalb scalbln yn
pow'''.split()


def math():
    random.seed(5)
    # 3e-308 is the smallest: Go's assembly for amd64 is wrong about logarithms of denormal numbers.
    values = [
        0, -0.0, 1, -1, 2, -2, 3, 0.5, -0.5, 1.5, 2.5, -2.5, 0.1, -0.1, 1e-9, 1e-300, 3e-308, 1e300, -1e300, 709.1, 710, -745.2,
        -750, 20.5, 33.7, 150.3, 171.2, 180, -5.5, -33.5, -150.5, 1e-5, 0.62, 0.66, 0.7, 0.9, 0.84, 1.2, 1.3, 2.9, 3, 4.6, 6.1,
        7.5, 8.5, 27, 29, 100, 1e6, 1e9, 1e15, 4503599627370497.5, 9007199254740993, 1e22, 123456789.123, 536870912.7, 1e17,
    ]
    values += [round(random.uniform(-10, 10), 6) for _ in range(20)] + [random.uniform(-100, 100) for _ in range(10)]
    for f in MATH_1:
        for i in range(0, len(values), 30):
            yield f'map({f})', text(values[i:i + 30])
        yield f'infinite,-infinite,nan|{f}', 'null'
    args = [0, -0.0, 1, -1, 2, 3, -3, 0.5, -0.5, 2.5, 10, -7, 100.25, 1e10, 1e-10, 1e300, -1e300, 30, 1023, 3e-308]
    for f in MATH_2:
        orders = [x for x in args if abs(x) < 1e5] if f in ('jn', 'yn') else args
        others = [x for x in args if abs(x) < 1e18] if f in ('ldexp', 'scalb', 'scalbln') else args
        for x in orders:
            yield f'[.[] as $y | {f}({x!r};$y)]', text(others)
        if f not in ('jn', 'yn', 'ldexp', 'scalb', 'scalbln'):
            yield f'[(infinite,-infinite,nan,1,0,-2.5) as $x|(infinite,-infinite,nan,1,0,-2.5) as $y|{f}($x;$y)]', 'null'
    for _ in range(60):
        x, y, z = [random.choice(args + [random.uniform(-10, 10)]) for _ in range(3)]
        yield f'fma({x!r};{y!r};{z!r})', 'null'
    for _ in range(60):
        yield ('[pow(.[0];.[1]), (.[0]|exp, exp2, exp10, log, log2, log10, sin, cos, tan, gamma, lgamma)]',
               text([random.uniform(0, 50), random.uniform(-20, 20)]))


# Mutations.

TOKEN = re.compile(r'"(?:\\.|[^"\\])*"|[A-Za-z_]\w*|[0-9.]+(?:e[+-]?\d+)?|\?//|//=|\.\.|[|+\-*/%=!<>]=|//|\s+|.', re.S)


def mutations(*paths):
    random.seed(1)
    programs, value = [], 'null'
    for path in paths:
        for line in open(path):
            if line.startswith('{'):
                value = line[line.index(':') + 1:line.rindex('}')].strip()
            elif len(value) < 100 and len(program := json.loads(line)[0]) < 80:
                programs.append((program, value))
    pool = [t for p, _ in programs for t in TOKEN.findall(p) if not t.isspace()]
    count = 0
    while count < 1500:
        program, value = random.choice(programs)
        tokens = TOKEN.findall(program)
        for _ in range(random.choice([1, 1, 1, 2, 3])):
            k, kind = random.randrange(len(tokens) or 1), random.random()
            if not tokens or kind < .3:
                tokens.insert(k, random.choice(pool))
            elif kind < .6:
                del tokens[k]
            elif kind < .8:
                tokens[k] = random.choice(pool)
            elif kind < .9:
                j = random.randrange(len(tokens))
                tokens[k], tokens[j] = tokens[j], tokens[k]
            else:
                at = random.randrange(len(tokens[k]))
                tokens[k] = tokens[k][:at] + random.choice(' "\\().$@#a1é[]{}:;,?') + tokens[k][at:]
        mutated = ''.join(tokens)
        # Leaves out what depends on the clock, on the caller or on the time limit, and invalid UTF-8.
        if re.search(r'now|input|debug|\d{4}|[eE]\d{3}|repeat|while|until|recurse|infinite|base64d', mutated):
            continue
        count += 1
        yield mutated, value


# Argo CD: `ignoreDifferences[].jqPathExpressions` becomes `del(expression)`.

CONFIG_MAP = {
    'apiVersion': 'v1', 'kind': 'ConfigMap', 'metadata': {'name': 'c', 'annotations': {
        'autoscaling.alpha.kubernetes.io/behavior': '{}', 'autoscaling.alpha.kubernetes.io/metrics': '[1]', 'foo.bar': 'baz'}},
    'data': {'config.yaml': '{"auth":{"token":"x"},"server":{"port":8080,"ratio":0.50}}', 'big': '12345678901234567890'},
}
APPLICATION = {
    'apiVersion': 'argoproj.io/v1alpha1', 'kind': 'Application', 'metadata': {'name': 'a', 'generation': 9007199254740993},
    'spec': {'project': 'default', 'syncPolicy': {'automated': {'prune': True, 'selfHeal': False}, 'syncOptions': ['A=true']},
             'source': {'repoURL': 'https://git.example.com/org/repo', 'targetRevision': 'HEAD', 'helm': {
                 'values': 'a: 1', 'parameters': [{'name': 'image.tag', 'value': '1'}, {'name': 'b', 'value': '2'}]}},
             'sources': [{'repoURL': 'https://git.example.com/org/repo1', 'targetRevision': 'a', 'weight': 1.5},
                         {'repoURL': 'https://git.example.com/org/test-repo', 'targetRevision': 'b', 'helm': {'parameters': []}}]},
    'status': {'refreshTime': 't', 'conditions': [{'type': 'X', 'lastTransitionTime': '1'}, {'type': 'Y'}]},
}

IGNORED = r'''
.
..
.nothing
.[]
.metadata
.metadata.annotations."autoscaling.alpha.kubernetes.io/behavior"
.metadata.annotations["foo.bar"]
.metadata.annotations | select(.["foo.bar"] == "baz")
.metadata.annotations | to_entries[] | select(.key | startswith("autoscaling"))
.metadata.annotations[(.metadata.annotations // {} | keys[] | select(startswith("autoscaling")))]
.metadata.labels[]?
.metadata.generation, .metadata.name
.metadata | (.name, .namespace)
.metadata | .[keys_unsorted[] | select(. != "name")]
.data["config.yaml"]
.data[]
.data | .[keys[]]
.data | .["config.yaml"]?, .big
.nothing) | .data["config.yaml"] |= (fromjson | del(.auth) | tojson
.nothing) | .data["config.yaml"] |= (fromjson? | .server.port += 1 | tojson
.spec.replicas
.spec.replicas?
.spec.replicas // empty
.spec.syncPolicy.automated
.spec.syncPolicy.automated?.prune
.spec.source.targetRevision
.spec.source.helm.values
.spec.source.helm.parameters | select(.name == "image.tag")
.spec.source.helm.parameters[] | select(.name == "image.tag")
.spec.source.helm.parameters[]? | select(.name == "image.tag") | .value
.spec.sources[] | select(.repoURL | contains("test-repo")).helm.parameters
.spec.sources[] | select(.repoURL == "https://git.example.com/org/repo1").targetRevision
.spec.sources[] | select(.weight > 1)
.spec.sources[0:1]
.spec.sources[1:]
.spec.sources[-1]
.spec.sources[5]
.spec.sources[0, 1]
.spec.sources | first, last
.spec.sources | first(.[] | select(.helm))
.spec | select(.project == "default") | .source.targetRevision
.status.refreshTime
.status?.conditions[]?.lastTransitionTime
.status.conditions[]?.lastTransitionTime
.status.conditions | .[] | select(.type | test("^x$"; "i"))
.spec.template.spec.initContainers[] | select(.name == "init-container-0")
.spec.template.spec.initContainers[]? | select(.name == "injected-init-container")
.spec.template.spec.containers[].image
.spec.template.spec.containers[]? | .image, .resources
.spec.template.spec.containers[].env[] | select(.name == "SOME_ENV_VAR")
.spec.template.spec.containers[]?.env[]? | select(.name | IN("SOME_ENV_VAR", "OTHER"))
.spec.template.spec.containers[] | select(.name == "missing-quote)
.spec.template.spec.containers[] | select(.name == "guestbook-ui")
.spec.template.spec.containers[] | select(.name == "init") | .image
.spec.template.spec.containers | map(select(.name == "a"))
.spec.template.spec.containers |= map(del(.image))
.spec.template.spec.volumes[]? | select(.name | test("^kube-api-access"))
.spec.template.metadata.annotations["x"]?
.spec.fakeField.foo[]
.spec.servers[1].enabled
.spec.routes[]
.spec.routes[]?
.spec.ports[] | select(.port == 80) | .nodePort
.spec.ports[]? | .nodePort, .protocol
.webhooks[0].clientConfig.caBundle
.webhooks[1].clientConfig.caBundle
.webhooks[]?.clientConfig.caBundle
.webhooks[]? | select(.failurePolicy == "Fail") | .rules[]?
.. | .image?
.. | .caBundle?
.. | objects | select(has("name")) | .name
.. | select(type == "null")
.. | select(. == {})
paths | select(.[-1] == "image")
path(..)
getpath(["spec", "replicas"])
getpath(["metadata", "annotations", "foo.bar"])
.metadata.name | ascii_downcase
.metadata.name + "x"
"text"
null
empty
error("x")
this is not( valid jq
$ENV.PATH
env.PATH
input
.spec as $s | .metadata.name
.spec as {$project} | .[$project]?
if .kind == "ConfigMap" then .data else .spec end
try .spec.a.b.c catch .metadata
(.metadata.name, .kind) | select(. != "x")
.spec.template | .spec.containers[0].name, .metadata
reduce .spec as $x (.; .spec)
label $f | .spec | ., break $f
limit(2; .metadata[])
def f: .spec; f
.["metadata"]["name"]
."metadata"."name"
.metadata["name", "annotations"]
'''.strip().split('\n')


def argo(path):
    import glob
    import yaml
    objects = [CONFIG_MAP, APPLICATION] + [yaml.safe_load(open(f)) for f in sorted(glob.glob(path + '/*.yaml'))]
    for value in objects:
        for expression in IGNORED:
            yield f'del({expression})', json.dumps(value, ensure_ascii=False, separators=(',', ':'), default=str)


write(globals()[sys.argv[1]](*sys.argv[2:]))
