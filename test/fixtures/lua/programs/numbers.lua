--- integers print without exponent
return tostring(1), tostring(-1), tostring(0), tostring(123456789), tostring(2^53), tostring(2^53 + 1)
--- integers beyond 2^53
return tostring(2^60), tostring(2^62), tostring(2^63), tostring(-2^63), tostring(2^64), tostring(1e15), tostring(1e18), tostring(1e19)
--- floats print the shortest digits
return tostring(0.1), tostring(1/3), tostring(1.5), tostring(100000.5), tostring(1234567.5), tostring(123456789012.5)
--- small and large floats
return tostring(1e20), tostring(1e21), tostring(1e100), tostring(1e-4), tostring(1e-5), tostring(0.00001234), tostring(5e-324), tostring(1.7976931348623157e308)
--- infinities and nan
return tostring(1/0), tostring(-1/0), tostring(0/0), tostring(-(0/0)), 1/0 == 1/0, 0/0 == 0/0
--- negative zero
return tostring(-0), 0 == -0, 1/(-0), tostring(0 * -1), 1/(0 * -1)
--- number literals
return 3, 3.0, 3.1416, 314.16e-2, 0.31416E1, 0xff, 0x56, 0XA, .5, 5e3, 5E-3, 1e+2
--- odd number literals
return 010, 0010, 007, 1e400, 0x7fffffffffffffff
--- octal looking literals
return 08
--- arithmetic
return 7 + 2, 7 - 2, 7 * 2, 7 / 2, 7 % 2, 7 ^ 2, -7
--- precedence
return 2 + 3 * 4 ^ 2 / 2, -2 ^ 2, not 1 == 2, 2 ^ 3 ^ 2, 1 .. 2 .. 3, 5 - 3 - 1, "a" .. 1 + 2
--- modulo with negatives
return 5 % 3, -5 % 3, 5 % -3, -5 % -3, 5.5 % 2, -5.5 % 2, 5 % 0.3
--- modulo with zero and infinity
return 5 % 0, 0 % 5, -0 % 5, 5 % (1/0), -5 % (1/0), 5 % (-1/0)
--- division by zero
return 1 / 0, -1 / 0, 0 / 0 ~= 0 / 0
--- powers
return 2 ^ 0.5, 2 ^ -1, (-8) ^ (1/3), 0 ^ 0, 10 ^ 2, 10 ^ 15, 10 ^ -3, 2 ^ 1023, 2 ^ 1024, 1.1 ^ 10
--- strings are converted in arithmetic
return "10" + 5, "3" * "4", "0x10" + 0, " 5 " + 1, "1e1" * 1, "5" / 2, "7" % 4, "2" ^ 3, -"3"
--- strings with a base prefix or leading zeros
return "010" + 0, "0b11" + 0, "0o17" + 0, "1_000" + 0
--- a string that is no number
return "abc" + 1
--- an empty string is no number
return "" + 1
--- nil in arithmetic
local x return x + 1
--- booleans in arithmetic
return true * 2
--- tables in arithmetic
return {} - 1
--- unary minus on a table
return -{}
--- unary minus on a bad string
return -"abc"
--- unary minus on nil
local x return -x
--- numbers are concatenated
return 1 .. "", 1.5 .. "x", 2^63 .. "", 0/0 .. "", -0.0 .. ""
--- comparison of numbers and strings
return 1 < 2, "a" < "b", "a" < "B", "10" < "9", "" < "a", "a" < "ab", 1 == "1", "Z" < "a"
--- comparison of different types
return 1 < "2"
--- comparison of booleans
return true < false
--- comparison of tables
return {} < {}
--- comparison of nil
return nil < 1
--- comparison with less or equal
return {} <= {}
--- comparison with greater
return 1 > "x"
--- comparison with greater or equal
return "x" >= 1
--- equality
local t = {} return t == t, t == {}, nil == false, "a" == "a", 1 == 1.0, print == print
--- tonumber with strings
return tonumber("10"), tonumber("  10  "), tonumber("1.5"), tonumber("abc"), tonumber(""), tonumber(" "), tonumber("10abc"), tonumber("0x1F")
--- tonumber with exponents
return tonumber("1e5"), tonumber("1.5e5"), tonumber("1.e5"), tonumber(".5"), tonumber("5."), tonumber("-5"), tonumber("+5"), tonumber("--5")
--- tonumber with leading zeros and special names
return tonumber("007"), tonumber("08"), tonumber("inf"), tonumber("nan"), tonumber("1.inf"), tonumber("-0x10"), tonumber("0x")
--- tonumber with a base
return tonumber("ff", 16), tonumber("FF", 16), tonumber("0xff", 16), tonumber("777", 8), tonumber("1010", 2), tonumber("zz", 36), tonumber("9", 8), tonumber("1.5", 16)
--- tonumber with a bad base
return tonumber("10", 99)
--- tonumber with other values
return tonumber(5), tonumber(nil), tonumber({}), tonumber(true)
--- tonumber without argument
return tonumber()
--- large integer strings
return tonumber("9223372036854775807"), tonumber("9223372036854775808"), tonumber("123456789012345678901234567890"), tonumber("1e400")
--- numeric for loop
local r = {} for i = 1, 3 do r[#r + 1] = i end for i = 3, 1, -1 do r[#r + 1] = i end for i = 1, 2, 0.5 do r[#r + 1] = i end return unpack(r)
--- numeric for loop without iterations
local n = 0 for i = 1, 0 do n = n + 1 end for i = 0, 1, -1 do n = n + 1 end return n
--- numeric for loop with step zero ends at once or never
local n = 0 for i = 1, 0, 0 do n = n + 1 if n > 3 then break end end return n
--- numeric for loop with a zero step below the limit
local n = 0 for i = 1, 5, 0 do n = n + 1 if n > 3 then break end end return n
--- numeric for loop with strings
local n = 0 for i = "1", 2 do n = n + 1 end return n
--- numeric for loop with a string limit
local n = 0 for i = 1, "2" do n = n + 1 end return n
--- numeric for loop with a nil limit
for i = 1, nil do end
--- numeric for loop with a bad step
for i = 1, 2, {} do end
--- the loop variable is a copy
local r = {} for i = 1, 3 do local j = i i = i * 10 r[#r + 1] = j + i end return unpack(r)
--- fractions accumulate
local n = 0 for i = 0, 1, 0.1 do n = n + 1 end return n
--- float loop values
local r = {} for x = 0.1, 0.5, 0.1 do r[#r + 1] = tostring(x) end return table.concat(r, " ")
--- infinite limits
local n = 0 for i = 1, 1/0 do n = n + 1 if n == 5 then break end end for i = -1, -1/0, -1 do n = n + 1 if n == 9 then break end end return n
--- nan in loops
local n = 0 for i = 1, 0/0 do n = n + 1 end for i = 0/0, 5 do n = n + 1 end return n
--- integer keys and floats
local t = {} t[1] = "a" t[1.0] = "b" t[2^53] = "c" return t[1], #t, t[2^53], t[9007199254740992]
--- math functions
return math.floor(1.5), math.floor(-1.5), math.ceil(1.2), math.ceil(-1.2), math.abs(-3), math.max(1, 5, 3), math.min(4, 2, 8), math.sqrt(16)
--- math functions convert strings
return math.floor("1.5"), math.max("10", 9), math.abs("-1")
--- math.fmod, mod and modf
return math.fmod(5, 3), math.fmod(-5, 3), math.mod(-5, 3), math.modf(3.7), math.modf(-3.7)
--- math.modf special values
local a, b = math.modf(5) local c, d = math.modf(-0.5) return a, b, c, d
--- math.frexp and ldexp
local a, b = math.frexp(8) local c, d = math.frexp(0.3) return a, b, c, d, math.ldexp(0.5, 4), math.frexp(0)
--- math.pi and huge
return math.pi, math.huge, -math.huge, math.huge == 1/0
--- math.log and exp
return math.log(1), math.log10(100), math.log10(1000), math.exp(0), math.log(0), math.log(-1)
--- math.pow and angles
return math.pow(2, 10), math.pow(2, 0.5), math.deg(math.pi), math.rad(180), math.sin(0), math.cos(0)
--- math.max without arguments
return math.max()
--- math.floor with a bad argument
return math.floor("x")
--- math.floor without argument
return math.floor()
--- math.floor of nil
return math.floor(nil)
--- math.random ranges
for i = 1, 100 do local x = math.random() if x < 0 or x >= 1 then return false end x = math.random(5) if x < 1 or x > 5 then return false end x = math.random(-3, 3) if x < -3 or x > 3 then return false end end return true
--- math.random with an empty range
return math.random(0)
--- math.random with a reversed range
return pcall(math.random, 5, 1)
--- math.random with one value
return math.random(1), math.random(7, 7)
--- os functions
return type(os.time()), type(os.clock()), os.difftime(10, 5), type(os.date())
--- os.time with a table
return os.time({year = 2024, month = 1, day = 2, hour = 3, min = 4, sec = 5})
--- os.time normalises fields
return os.time({year = 2024, month = 14, day = -3}), os.time({year = 2024, month = 1, day = 1})
--- os.time with strings
return os.time({year = "2024", month = "01", day = "0x2"})
--- os.date with a time
return os.date("!%Y-%m-%d %H:%M:%S", 0), os.date("!%c", 1e9), os.date("!%x %X %p %y %B %b %A %a %d %I %w %z %Z", 1700000000)
--- os.date formats
return os.date("!%F %P %j %% %", 1700000000), os.date("!%", 0), os.date("!", 0)
--- os.date as table
return os.date("!*t", 86400)
--- os.date with a bad time
return os.date("%c", "x")
--- integer overflow in conversions
return string.format("%d", 2^63), string.format("%d", -2^63), string.format("%d", 1e300)
