--- empty
--- only a comment
-- nothing
--- unexpected symbol
x = = 1
--- unexpected end
if x then
--- missing then
if x return 1 end
--- missing end
for i = 1, 2 do
--- unclosed parenthesis
return (1 + 2
--- extra closing parenthesis
return 1)
--- unclosed table
return {1, 2
--- double comma in a table
return {a = 1,, b = 2}
--- only a comma in a table
return {,}
--- missing value in a table
return {a = }
--- missing expression
return 1 +
--- assignment without value
x =
--- a value as statement
5
--- a name as statement
x
--- a comparison as statement
x == 1
--- assignment to a call
f() = 1
--- assignment to a value in parentheses
(x) = 1
--- assignment to an expression
x + 1 = 2
--- keyword as name
local end = 1
--- keyword as field
return t.end
--- reserved words as keys
return {["end"] = 1}["end"]
--- a table index without parentheses
return ({a = 1}).a, ("x"):upper()
--- unfinished string
return "abc
--- unfinished string at the end
return "abc
--- unfinished long string
return [[abc
--- unfinished long comment
--[[ abc
--- invalid characters
return 1 @ 2
--- invalid operator
return 1 != 2
--- integer division is not supported
return 7 // 2
--- bitwise operators are not supported
return 5 & 3
--- shifts are not supported
return 1 << 2
--- not equal in c style
if a != b then end
--- plus equals
x += 1
--- malformed numbers
return 3x
--- two dots after a number
return 1..2
--- malformed exponent
return 1e
--- malformed hexadecimal
return 0xg
--- statements after return
return 1 x = 2
--- return without value in a block
if true then return end
--- a semicolon alone
;
--- labels
::a:: ::b:: return 1
--- function without a name
function () end
--- function without end
function f() return 1
--- method in a local function
local function a.b() end
--- parameters after dots
function f(..., a) end
--- parameters with values
function f(a = 1) end
--- for without in or equals
for i do end
--- for with one value
for i = 1 do end
--- else without if
else
--- end without a block
end
--- until without repeat
until true
--- elseif after else
if a then else elseif b then end
--- string call chains
local s = "x" return s:upper():lower()
--- a call on the next line
local x = tostring
(1) return x
--- nested comments and strings
return --[[ "x" ]] "a" --[=[ ]] ]=] .. 'b'
--- unicode names
local é = 1
--- unicode in strings
return "日本語", #"日本語"
--- shebang
#!/usr/bin/lua
--- locals without values
local a, b, c return a, b, c
--- attribs are not supported
local x <const> = 1
--- numeric for with a field name
for a.b = 1, 2 do end
--- error line numbers after comments
-- one
--[[ two
three ]]
x = = 1
--- error line numbers in long strings
local s = [[
a
b
]] x = = 1
--- escaped line feeds count
local s = "a\
b" x = = 1
--- deep nesting
return ((((((((((((((((((((1))))))))))))))))))))
