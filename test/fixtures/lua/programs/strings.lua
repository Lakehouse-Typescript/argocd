--- escapes
return "a\nb", "a\tb", 'a\'b', "a\"b", "a\\b", "\65\066\0067", "\0", "a\
b", "\a\b\f\v\r"
--- unknown escapes
return "\q\z\x41\d"
--- escape with a large number
return "\300"
--- long strings
return [[a
b]], [==[a]]b]==], [[
first newline is dropped]], [=[]]]=]
--- carriage returns in long strings
return #[[

x]]
--- strings hold bytes
return #"é", ("é"):byte(1, -1)
--- string.len counts zero bytes
return #"a\0b", ("a\0b"):len(), "a\0b" == "a\0c"
--- string.sub
local s = "hello" return s:sub(2, 3), s:sub(2), s:sub(-3), s:sub(-3, -2), s:sub(0), s:sub(0, 2), s:sub(10), s:sub(3, 2), s:sub(-100, 2), s:sub(2, 100), s:sub(1, 0), s:sub(1, -10)
--- string.sub without start
return ("x"):sub()
--- string.sub with a string position
return ("abc"):sub("2")
--- string.upper and lower
return ("Hello é"):upper(), ("HELLO É"):lower(), ("ß"):upper(), ("\200a"):upper(), ("İ"):lower(), ("ᾳ ŉ ﬁ"):upper()
--- string.rep
return ("ab"):rep(3), ("ab"):rep(0), ("ab"):rep(-1), (""):rep(1000), ("x"):rep(2.9)
--- string.reverse
return ("abc"):reverse(), (""):reverse(), ("é"):reverse()
--- string.byte
return ("abc"):byte(), ("abc"):byte(2), ("abc"):byte(-1), ("abc"):byte(1, 3)
--- string.byte ranges
return select("#", ("abc"):byte(10)), select("#", ("abc"):byte(2, 1)), select("#", ("abc"):byte(-10, 10)), select("#", (""):byte()), select("#", ("abc"):byte(0)), select("#", ("abc"):byte(0, 2))
--- string.char
return string.char(72, 105), string.char(), string.char(0, 255), string.char(256, -1)
--- string.char with a string
return string.char("65")
--- string.dump
return string.dump(function() end)
--- numbers have no string methods
return (5):rep(2)
--- string functions convert numbers
return string.rep(5, 2), string.len(12345), string.sub(12345, 2, 3), string.upper(1.5)
--- string indexing
return ("x").len == string.len, ("x").foo, #"abc"
--- string index with a number
return ("abc")[1]
--- assignment to a string field
local s = "x" s.y = 1
--- adding a method to strings
function string.shout(s) return s:upper() .. "!" end return ("hi"):shout()
--- string methods with wrong arguments
return ("x"):rep({})
--- string.rep without count
return ("x"):rep()
--- string.find plain text
return ("hello world"):find("wor"), ("hello"):find("l"), ("hello"):find("xyz"), ("hello"):find("")
--- string.find with init
return ("hello"):find("l", 4), ("hello"):find("l", 5), ("hello"):find("l", -2), ("hello"):find("l", -100), ("hello"):find("", 10), ("hello"):find("h", 0)
--- string.find beyond the end
return ("abc"):find("b", 10), ("abc"):find("$", 4), ("abc"):find("^", 4), ("abc"):find("x*", 4)
--- string.find plain
return ("a.b"):find(".", 1, true), ("a.b"):find("%.", 1, true), ("a+b"):find("+", 1, true), ("a.b"):find(".", 1, false), ("abc"):find("c", 4, true)
--- string.find plain beyond the end
return ("abc"):find("b", 10, true)
--- string.find with captures
return ("key=value"):find("(%w+)=(%w+)"), ("abc"):find("()b()")
--- string.match
return ("hello 123"):match("%d+"), ("key=value"):match("(%w+)=(%w+)"), ("abc"):match("x"), ("abc"):match("()b()"), ("abc"):match("")
--- string.match returns nothing without a match
return select("#", ("abc"):match("x")), (("abc"):match("x"))
--- string.match with init
return ("abcabc"):match("a%w", 2), ("abc"):match("^b", 2), ("abc"):match("b", -2), ("abc"):match("a", -100), ("abc"):match("c", 10)
--- string.gmatch
local r = {} for w in ("one two  three"):gmatch("%a+") do r[#r + 1] = w end return table.concat(r, ","), #r
--- string.gmatch with captures
local r = {} for k, v in ("a=1, b=2"):gmatch("(%w+)=(%w+)") do r[#r + 1] = k .. v end return table.concat(r, ",")
--- string.gmatch with empty matches
local r = {} for w in ("abc"):gmatch("x*") do r[#r + 1] = "[" .. w .. "]" end return table.concat(r)
--- string.gmatch with position captures
local r = {} for p in ("abc"):gmatch("()") do r[#r + 1] = p end return table.concat(r, ",")
--- string.gmatch with an anchor
local n = 0 for w in ("aaa"):gmatch("^a") do n = n + 1 end return n
--- string.gmatch called directly
local f, s = ("ab"):gmatch(".") return type(f), type(s), f(s), f(s), f(s)
--- string.gmatch called without state
local f, s = ("ab"):gmatch(".") return f()
--- string.gfind
local r = {} for w in string.gfind("a b", "%a") do r[#r + 1] = w end return #r
--- string.gsub
return ("hello world"):gsub("o", "0"), ("hello"):gsub("l", "L", 1), ("hello"):gsub("x", "y"), ("abc"):gsub("", "-"), ("abc"):gsub(".", {a = "1", b = true, c = false})
--- string.gsub with captures
return ("hello world"):gsub("(%w+)", "<%1>"), ("hello world"):gsub("(%w+) (%w+)", "%2 %1"), ("abc"):gsub("%w", "%0%0"), ("abc"):gsub("%w", "%1")
--- string.gsub with a function
return ("hello"):gsub("l", function(c) return c:upper() end), ("hello"):gsub("l", function() end), ("abc"):gsub("(a)(b)", function(a, b) return b .. a end), ("abc"):gsub("%w", function(c) if c == "b" then return 5 end end)
--- string.gsub with a table
return ("$name is $age"):gsub("%$(%w+)", {name = "Bob", age = 42}), ("abc"):gsub("b", {}), ("ab"):gsub("()", {"x", "y"})
--- string.gsub with metatables
return ("abc"):gsub("%w", setmetatable({}, {__index = function(_, k) return k .. k end}))
--- string.gsub with percent signs
return ("abc"):gsub("b", "%%"), ("abc"):gsub("b", "%"), ("abc"):gsub("b", "%a"), ("abc"):gsub("b", "50%%1")
--- string.gsub with a missing capture
return ("abc"):gsub("b", "%2")
--- string.gsub results of other types
return ("abc"):gsub("b", function() return {} end)
--- string.gsub with a number as replacement
return ("abc"):gsub("b", 5)
--- string.gsub with nil
return ("abc"):gsub("b", nil)
--- string.gsub limits
return ("aaaa"):gsub("a", "b", 0), ("aaaa"):gsub("a", "b", 2), ("aaaa"):gsub("a", "b", -1), ("aaaa"):gsub("a", "b", 100), ("baaa"):gsub("a", "b", 0)
--- string.gsub with anchors
return ("hello hello"):gsub("^hello", "x"), ("a b a"):gsub("a$", "x"), ("  trim  "):gsub("^%s*(.-)%s*$", "%1")
--- string.gsub on a number keeps the number
return string.gsub(123, "x", "y"), string.gsub(123, "2", "y")
--- string.gsub errors in the function
return ("abc"):gsub("b", function() error("oops") end)
--- concatenation
return "a" .. "b" .. "c", "a" .. 1 .. 2.5, ("x"):rep(3) .. "y"
--- concatenation with nil
local t = {} return "a" .. t.x
--- concatenation of a nil in the middle
local t = {} return "a" .. t.x .. "b"
--- concatenation with a boolean
return "a" .. true
--- concatenation with a table
return {} .. "a"
--- comments
-- line comment
--[[ long
comment ]] --[==[ another ]] ]==]
return 1 --[[inline]] + 2 -- end
--- tostring
return tostring(nil), tostring(true), tostring("x"), tostring(1.0), type(tostring({}))
--- tostring with a metamethod
return tostring(setmetatable({}, {__tostring = function() return "custom" end})), tostring(setmetatable({}, {__tostring = function() return 5 end}))
--- tostring without argument
return tostring()
