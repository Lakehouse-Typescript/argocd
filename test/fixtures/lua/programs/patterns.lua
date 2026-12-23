--- classes
local r = {} for _, c in ipairs({"a", "c", "d", "l", "p", "s", "u", "w", "x", "z", "A", "C", "D", "L", "P", "S", "U", "W", "X", "Z"}) do r[#r + 1] = c .. ":" .. (("aZ5 \t_-\1\0é."):gsub("%" .. c, "#")) end return table.concat(r, "\n")
--- escaped characters
return ("a.b"):match("%."), ("a%b"):match("%%"), ("a(b"):match("%("), ("a]b"):match("%]"), ("aéb"):match("%é")
--- dot matches everything
return ("a\nb\0"):gsub(".", "x")
--- sets
return ("hello"):gsub("[aeiou]", "*"), ("hello"):gsub("[^aeiou]", "*"), ("a-z"):gsub("[a-]", "*"), ("a-z"):gsub("[-z]", "*"), ("abc123"):gsub("[a-c1]", "*")
--- sets with classes
return ("a1 b2_"):gsub("[%w_]", "*"), ("a1 b2_"):gsub("[^%w_]", "*"), ("a.b%c"):gsub("[.%%]", "*"), ("x]y"):gsub("[]]", "*"), ("x]y"):gsub("[^]]", "*")
--- sets with special characters
return ("a^b"):gsub("[b^]", "*"), ("a$b.c"):gsub("[$.]", "*"), ("[x]"):gsub("[[]", "*"), ("a*b"):gsub("[*+]", "#")
--- sets with odd ranges
return ("abcxyz"):gsub("[a-c-z]", "*"), ("a-b"):gsub("[a--]", "*"), ("123"):gsub("[3-1]", "*"), ("ab-"):gsub("[%a-z]", "*")
--- closing bracket outside a set
return ("a]b"):gsub("]", "*")
--- quantifiers
return ("aaa"):match("a*"), ("aaa"):match("a-"), ("aaa"):match("a+"), ("aaa"):match("a?"), ("baaa"):match("a*"), ("aaab"):match("a-b"), ("ab"):match("ax?b")
--- greedy and lazy
return ("<a><b>"):match("<.*>"), ("<a><b>"):match("<.->"), ("[[x]]"):match("%[%[(.-)%]%]")
--- quantifier characters without an item
return ("a*b"):match("*"), ("a+b"):match("+b"), ("a-b"):match("^-"), ("a?"):match("?")
--- double quantifiers
return ("a**"):match("a**"), ("aa+"):match("a++"), ("ab"):match("a?*b")
--- quantifier after a capture
return ("abab*"):match("(ab)*"), ("ab+"):match("(ab)+")
--- anchors
return ("abc"):match("^abc$"), ("abc"):match("^bc"), ("abc"):match("ab$"), ("a^b"):match("a^b"), ("a$b"):match("a$b"), ("$"):match("$"), ("a$"):match("a$$")
--- anchor in captures
return ("abc"):match("(^a)"), ("^a"):match("(^a)"), ("abc"):match("(c$)"), ("c$"):match("(c$)")
--- captures
return ("2024-01-02"):match("(%d+)-(%d+)-(%d+)"), ("abc"):match("((a)(b)c)"), ("abc"):match("()a()b()")
--- nested captures
return ("abcd"):match("(a(b(c)))"), ("abcd"):gsub("(a(b))", "%2%1")
--- back references
return ("hello"):match("(l)%1"), ("'a' \"b\""):match("(['\"])(.-)%1"), ("abab"):match("(ab)%1"), ("abc"):match("(a)%1")
--- balanced matches
return ("f(a(b)c)d"):match("%b()"), ("((x)"):match("%b()"), ("{a{b}}"):gsub("%b{}", "x"), ("xax"):match("%bxx"), ("no"):match("%b()")
--- balanced match without characters
return ("abc"):match("%b")
--- balanced match with one character
return ("abc"):match("%b(")
--- frontier is not supported
return ("THE (quick) fox"):find("%f[%a]%a+")
--- pattern ending with a percent sign
return ("abc"):match("%")
--- unfinished set
return ("abc"):match("[abc")
--- unfinished negated set
return ("abc"):match("[^")
--- empty set
return ("abc"):match("[]")
--- unfinished capture
return ("abc"):match("(abc")
--- unmatched closing parenthesis
return ("abc"):match("abc)")
--- empty capture list
return ("abc"):match("(")
--- capture zero
return ("abc"):match("%0")
--- invalid back reference
return ("abc"):match("%1")
--- back reference inside its own capture
return ("aa"):match("(a%1)")
--- error position
return ("abc"):gsub("ab)c", "")
--- error in gmatch
for w in ("abc"):gmatch("[a") do end
--- error in find
return ("abc"):find("(()")
--- captures after backtracking
return ("aab"):match("(a-)(a?)b"), ("xaay"):match("(a*)(a)y"), ("abc"):match("(x?)()")
--- optional captures
return ("ab"):match("(a?)(b?)(c?)"), ("b"):match("(a?)b")
--- position captures in gsub
return ("abc"):gsub("()b()", "%1%2"), ("abc"):gsub("()", "%1")
--- zero bytes
return ("a\0b"):match("%z"), ("a\0b"):match("a.b"), ("a\0b"):find("\0"), ("a\0b"):gsub("[%z]", "0")
--- multi byte characters are bytes
return ("é"):match("."), ("é"):gsub(".", "x"), ("aé"):match("[é]")
--- realistic patterns
return ("nginx:1.19@sha256:abc"):match("^([^:@]+):?([^@]*)@?(.*)$"), ("a/b/c.txt"):match("([^/]+)%.(%w+)$"), ("v1.2.3"):match("v(%d+)%.(%d+)%.(%d+)")
--- split
local function split(s, sep) local r = {} for p in (s .. sep):gmatch("(.-)" .. sep:gsub("%p", "%%%0")) do r[#r + 1] = p end return r end return unpack(split("a,b,,c", ","))
--- trim
return ("  a b  "):match("^%s*(.-)%s*$"), ("  "):match("^%s*(.-)%s*$"), ("x"):gsub("%s+", "")
--- long captures
local s = ("a"):rep(100) return #s:match("(a*)"), s:find("b"), #s:gsub("a", "bb")
--- alternation of empty and non-empty matches
return ("abc"):gsub("%w*", "x"), ("a,b"):gsub("[^,]*", "x"), ("hello world"):gsub("o*", "-")
--- uppercase escape of a non class
return ("Eeb"):gsub("%E", "x"), ("e%"):gsub("%e", "x")
