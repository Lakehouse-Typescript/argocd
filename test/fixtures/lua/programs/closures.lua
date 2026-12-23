--- counters
local function counter() local n = 0 return function() n = n + 1 return n end end local a, b = counter(), counter() a() a() return a(), b()
--- closures in loops capture fresh variables
local f = {} for i = 1, 3 do f[i] = function() return i end end return f[1](), f[2](), f[3]()
--- closures in a while loop
local f, i = {}, 1 while i <= 3 do local j = i f[i] = function() j = j + 1 return j end i = i + 1 end return f[1](), f[1](), f[2](), f[3]()
--- closures in a repeat loop
local f, i = {}, 0 repeat local j = i f[#f + 1] = function() return j end i = i + 1 until j >= 2 return f[1](), f[2](), f[3]()
--- closures share a variable
local function pair() local v = 0 return function(x) v = x end, function() return v end end local set, get = pair() set(5) return get()
--- closures over parameters
local function adder(a) return function(b) return a + b end end return adder(1)(2), adder("3")(4)
--- closures over nested levels
local a = 1 local function f() local b = 2 return function() local c = 3 return function() a = a + 1 return a + b + c end end end local g = f()() return g(), g(), a
--- closures and break
local f for i = 1, 5 do local x = i * 10 f = function() return x end if i == 2 then break end end return f()
--- closures and goto
local f = {} do local i = 1 ::top:: local x = i f[#f + 1] = function() return x end i = i + 1 if i <= 3 then goto top end end return f[1](), f[2](), f[3]()
--- closures in generic loops
local f = {} for k, v in pairs({a = 1, b = 2}) do f[#f + 1] = function() return k .. v end end return f[1](), f[2]()
--- a closure changes the loop's local
local s = 0 for i = 1, 3 do local x = i local function inc() x = x + 1 end inc() s = s + x end return s
--- recursion through an upvalue
local fact fact = function(n) return n <= 1 and 1 or n * fact(n - 1) end return fact(5)
--- upvalues after an error
local x = 1 local function f() x = 2 error("e") end pcall(f) return x
--- upvalues of an active function after an error
local x = 1 local get = function() return x end pcall(function() x = 5 error("e") end) x = 7 return get(), x
--- upvalues after an error in a library function
local x = 1 local get = function() return x end pcall(function() local y = ("x"):rep({}) end) x = 7 return get(), x
--- upvalues after an error with a handler
local x = 1 local get = function() return x end xpcall(function() error("e") end, function(e) return e end) x = 7 return get(), x
--- functions as values
local ops = {add = function(a, b) return a + b end, mul = function(a, b) return a * b end} return ops.add(2, 3), ops["mul"](2, 3)
--- immediately called functions
return (function(...) return select("#", ...) end)(1, 2, 3)
--- memoize
local calls = 0 local function memo(f) local c = {} return function(x) if c[x] == nil then c[x] = f(x) end return c[x] end end local sq = memo(function(x) calls = calls + 1 return x * x end) return sq(3), sq(3), sq(4), calls
--- map and filter
local function map(t, f) local r = {} for i, v in ipairs(t) do r[i] = f(v) end return r end local function filter(t, p) local r = {} for _, v in ipairs(t) do if p(v) then r[#r + 1] = v end end return r end return table.concat(map(filter({1, 2, 3, 4}, function(x) return x % 2 == 0 end), function(x) return x * x end), ",")
--- many upvalues
local a, b, c, d, e = 1, 2, 3, 4, 5 local function f() a, b, c, d, e = e, d, c, b, a return a .. b .. c .. d .. e end return f(), f(), a
--- getfenv and setfenv
local function f() return x end setfenv(f, {x = 5}) return f(), getfenv(f).x, getfenv() == _G, getfenv(1) == _G, getfenv(0) == _G
--- setfenv on a level
local r = {} local function f() setfenv(1, {y = 7}) return y end return f(), y
--- setfenv of a library function
return pcall(setfenv, print, {})
--- the environment is inherited
local function f() return (function() return z end)() end setfenv(f, {z = 3}) return f()
