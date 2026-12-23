"""Random nested expressions over the environment `values`. Their parts have fitting types, so that most of them work."""

TEMPLATES = {
    # A lower-case letter stands for a leaf of a type, an upper-case one for any expression of it, which can have parts.
    "I": """I + I|I - I|I * I|(I % I)|len(X)|int(N)|int(S)|count(A, P)|indexOf(S, S)|bitand(I, I)|bitor(I, I)|bitxor(I, I)
        bitnand(I, I)|bitshl(I, I)|bitshr(I, I)|bitushr(I, I)|-i|abs(N)|(B ? I : I)|sum(A)|reduce(A, #acc + I, i)|(O ?? I)
        findIndex(A, P)|T.Year()|T.Unix()|T.YearDay()|T.Hour()|T.Day()|sum(A, N)""",
    "N": """I|N + N|N - N|N * N|N / N|N ** N|N ^ N|ceil(N)|floor(N)|round(N)|float(N)|abs(N)|max(A)|min(A)|mean(A)|median(A)
        max(N, N)|min(N, N)|mean(N, N)|median(N, N)|(N)|D.Hours()|D.Minutes()|D.Seconds()|-n|+n""",
    "S": """S + S|string(X)|upper(S)|lower(S)|trim(S)|join(A, s)|replace(S, s, s)|word[i:i]|word[:i]|digits[i:]|type(X)
        toJSON(X)|trimPrefix(S, s)|trimSuffix(S, s)|repeat(S, i)|T.Format(time.RFC822)|T.Format(`2006-01-02`)|D.String()
        T.Format(`Mon Jan _2 3:04PM .000 -07`)|toBase64(S)|(B ? S : S)|(O ?? S)""",
    "B": """N C N|S C S|X == X|X != X|X in A|X not in A|S in M|S not in M|I in i..i|S contains S|S startsWith S|S endsWith S
        S not contains S|S matches "^[a-z]+$"|S matches `w.r`|S matches word|S matches "(?i)A"|not b|!b|B and B|B or B|B && B
        B || B|all(A, P)|any(A, P)|one(A, P)|none(A, P)|(B)|T.Before(T)|T.After(T)|T.Equal(T)|T C T|D C D|N < N <= N""",
    "A": """map(A, E)|filter(A, P)|A | filter(P) | map(E)|sort(A)|sort(A, "desc")|sortBy(A, E)|reverse(A)|uniq(A)|concat(A, A)
        flatten(A)|take(A, i)|ints[i:i]|words[i:i]|keys(M)|toPairs(M)|values(M)|[X, X]|split(S, s)|(O ?? A)""",
    "M": """{a: X, "b c": X}|groupBy(A, E)|fromPairs(toPairs(M))|{(S): X}|fromJSON(toJSON(M))""",
    "T": """(T + D)|(T - D)|T.Add(D)|T.Truncate(time.Hour)|T.In(timezone("America/New_York"))|T.AddDate(1, 2, 3)
        T.AddDate(-1, 0, 40)""",
    "D": """(D + D)|(T - T)|T.Sub(T)|D.Round(time.Minute)|D.Truncate(time.Hour)""",
    "O": """get(M, S)|M?.a|(M).b|(M).n|A[i]|find(A, P)|first(A)|last(A)|(M)[S]|filter(A, P)[0]|M?.a?.b.c|get(A, I)""",
    "X": "I|N|S|B|A|M|T|D|O|O",
    "P": """# > 1|#index % 2 == 0|# != nil|.n == 2|{type(#) == "int"}|B|# == "a"|{let v = #; v == 3}|len(string(#)) > 1""",
    "E": """#|.n|#index|string(#)|X|{[#, #index]}|type(#)|{let q = #; [q]}""",
    "C": "==|!=|<|>|<=|>=",
    "Z": """X|X|X|X|X|X|X|let v1 = X; let v2 = S; X|if B { X } else { X }|X; X|let f = X; let g = f; [f, g == f]""",
}
LEAVES = {
    "I": """0|1|2|3|-1|7|10|seven|neg|one|zero|#index|len(words)|len(uni)|ints[0]|ints[-1]|0x1f|1_000|big""",
    "N": """0|1|3|seven|0.5|2.0|pi|negf|half|1e3|.5|floats[1]|1.5""",
    "S": """""|"a"|"b"|word|uni|digits|"foo"|"a,b"|words[0]|lines|`x``y`|'q'|object.b|upper|"\\u00e9\"""",
    "B": "true|false|yes|no",
    "A": """ints|floats|words|mixed|nothing|nested|items|[1,2,3]|1..4|0..seven|[[1,"a"],["b",2]]|["a","b"]
        split("a,b,c", ",")|[nil, 1]|reverse(ints)""",
    "M": """object|hollow|{a: 1}|{(word): 1}|items[0]|{a: {b: {c: 1}}}|fromPairs([["a",1]])|fromJSON(json)""",
    "T": """time.Now()|date("2024-02-29")|time.Parse(when)|date("2023-08-14T23:30:00+09:00")""",
    "D": """duration("1h")|duration("-90s")|time.Minute|time.Now() - time.Parse(when)""",
    "O": "nil|none|missing|$env.word|object.missing|object?.x?.y|items[5]?.n",
}


def _alternatives(text):
    # The pipe operator has spaces around it.
    return [part.strip() for line in text.split("\n") for part in line.replace(" | ", "\0").split("|")]


TEMPLATES = {name: _alternatives(text) for name, text in TEMPLATES.items()}
LEAVES = {name: _alternatives(text) for name, text in LEAVES.items()}


def _expression(rng, kind, depth):
    leaves = LEAVES.get(kind)
    if leaves and (depth <= 0 or rng.random() < 0.2):
        return rng.choice(leaves)
    template = rng.choice(TEMPLATES[kind]).replace("\0", " | ")
    out, quote = [], ""
    for i, char in enumerate(template):
        near = template[max(i - 1, 0) : i] + template[i + 1 : i + 2]
        is_placeholder = not quote and char.upper() in TEMPLATES and not any(c.isalnum() or c in "_#" for c in near)
        # A dot before a letter makes it a field.
        if is_placeholder and template[i - 1 : i] != "." or not quote and char.isupper() and near == ".":
            leaf = char.islower()
            out.append(_expression(rng, char.upper(), 0 if leaf else depth - 1))
            continue
        if quote:
            quote = "" if char == quote else quote
        elif char in "\"'`":
            quote = char
        out.append(char)
    return "".join(out)


def random_expressions(rng, count):
    found = {}
    while len(found) < count:
        source = _expression(rng, "Z", rng.choice([2, 2, 3, 3, 4]))
        if len(source) < 400:
            found[source] = True
    return list(found)
