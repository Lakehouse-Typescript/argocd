--- if and else
local function f(x) if x > 0 then return "pos" elseif x < 0 then return "neg" else return "zero" end end return f(1), f(-1), f(0)
--- truthiness
local r = {} for _, v in ipairs({0, "", false, {}}) do r[#r + 1] = v and "t" or "f" end return table.concat(r), nil and 1, false or nil
--- and and or return operands
return 1 and 2, nil and 1, false and 1, nil or 1, false or nil, 1 or error("x"), nil and error("x")
--- and and or with comparisons
local a, b = 5, nil return a and b, a or b, b or a, not a, not b, not not a, (a == 5 and "yes" or "no"), (b and 1 or 2)
--- conditions with several operators
local x = 5 return x > 1 and x < 10, x < 1 or x == 5, not (x == 5), x ~= 5 or x == 5 and x > 10
--- while
local i, s = 0, 0 while i < 5 do i = i + 1 if i ~= 3 then s = s + i end end return i, s
--- repeat
local i = 0 repeat local j = i i = i + 1 until j >= 3 return i
--- break
local r = {} for i = 1, 10 do if i == 4 then break end r[#r + 1] = i end while true do break end repeat break until false return #r
--- nested break
local n = 0 for i = 1, 3 do for j = 1, 3 do if j == 2 then break end n = n + 1 end end return n
--- goto continue
local r = {} for i = 1, 5 do if i % 2 == 0 then goto continue end r[#r + 1] = i ::continue:: end return table.concat(r, ",")
--- goto backwards
local i = 1 ::top:: if i < 5 then i = i + 1 goto top end return i
--- goto out of nested loops
for i = 1, 3 do for j = 1, 3 do if i * j == 4 then goto done end end end ::done:: return "done"
--- goto without a label
goto nowhere
--- goto into a local's scope
goto x local a = 1 ::x:: return a
--- duplicate labels
::a:: ::a:: return 1
--- break outside a loop
break
--- numeric for with expressions
local function f() return 3 end local n = 0 for i = f() - 2, f() * 2, f() do n = n + i end return n
--- generic for with a custom iterator
local function range(n) local i = 0 return function() i = i + 1 if i <= n then return i, i * i end end end local s = 0 for i, q in range(4) do s = s + q end return s
--- generic for with state
local function iter(s, i) i = i + 1 if s[i] then return i, s[i] end end local r = {} for i, v in iter, {"a", "b"}, 0 do r[#r + 1] = i .. v end return table.concat(r)
--- generic for with nil
for i in nil do end
--- generic for with a table
for i in {} do end
--- generic for with many variables
local function f() local done return function() if not done then done = true return 1, 2, 3 end end end for a, b, c, d in f() do return a, b, c, d end
--- blocks and scopes
local x = 1 do local x = 2 x = 3 end return x
--- shadowed locals
local x = 1 local x = x + 1 local x = x * 10 return x
--- a local function sees itself
local function f(n) if n == 0 then return 1 end return n * f(n - 1) end return f(10)
--- a local assigned function does not see itself
local f = function() return f end return f()
--- global variables
x = 5 y = x + 1 return x, y, _G.x, _G["y"], z
--- undefined global
return undefinedvar
--- calling an undefined global
undefinedfunction()
--- calling an undefined field
local t = {} t.foo()
--- calling an undefined method
local t = {} t:foo()
--- calling a global table's missing field
string.nofunction()
--- calling a number
local x = 5 x()
--- calling a string
("x")()
--- calling a call result
local function f() return nil end f()()
--- calling an upvalue
local g local function f() g() end f()
--- calling a field of an upvalue
local t = {} local function f() t.x.y() end f()
--- multiple returns
local function f() return 1, 2, 3 end return f(), f()
--- multiple returns in parentheses
local function f() return 1, 2, 3 end return (f())
--- multiple returns in calls
local function f() return 1, 2, 3 end return select("#", f()), select("#", f(), f()), select("#", (f())), math.max(f())
--- no return values
local function f() end return f(), (f()), select("#", f())
--- return in the middle of a chunk
do return 1 end return 2
--- semicolons
local a = 1; local b = 2; return a + b;
--- tail calls
local function loop(n) if n == 0 then return "done" end return loop(n - 1) end return loop(10000)
--- mutual tail calls
local even, odd function even(n) if n == 0 then return true end return odd(n - 1) end function odd(n) if n == 0 then return false end return even(n - 1) end return even(1001)
--- recursion that is too deep
local function f(n) return 1 + f(n + 1) end return f(1)
--- recursion below the limit
local function f(n) if n == 0 then return 0 end return 1 + f(n - 1) end return f(200)
--- fibonacci
local function fib(n) if n < 2 then return n end return fib(n - 1) + fib(n - 2) end return fib(18)
--- numbers from varargs
local function sum(...) local s = 0 for _, v in ipairs({...}) do s = s + v end return s end return sum(1, 2, 3), sum()
--- varargs
local function f(...) local a, b = ... return a, b, select("#", ...) end return f(1, nil, 3, nil)
--- varargs are cut
local function f(...) return ..., "x" end return f(1, 2, 3)
--- varargs with named parameters
local function f(a, b, ...) return a, b, ... end return f(1), f(1, 2, 3, 4)
--- the arg table
function f(...) return arg.n, arg[1], arg[2] end return f("x", "y")
--- the arg table is missing when dots are used
function f(...) local a = ... return arg end return f("x")
--- varargs in the main chunk
return select("#", ...), ...
--- dots outside a vararg function
function f() return ... end
--- select
return select(2, "a", "b", "c"), select(-1, "a", "b", "c"), select("#"), select("#", nil, nil), select(5, 1, 2)
--- select with zero
return select(0, 1)
--- select with a large negative index
return select(-5, 1)
--- select with a bad string
return select("x", 1)
--- select with nil
return select(nil, 1)
--- missing and extra arguments
local function f(a, b, c) return a, b, c end return f(1), f(1, 2, 3, 4)
--- method definitions
local obj = {n = 0} function obj:add(k) self.n = self.n + (k or 1) return self end obj:add():add(5) return obj.n
--- nested function names
local a = {b = {c = {}}} function a.b.c.f(x) return x * 2 end function a.b.c:g(x) return self == a.b.c, x end return a.b.c.f(4), a.b.c:g(1)
--- call without parentheses
local function f(x) return type(x) end return f"str", f{1}, f[[long]]
--- long if chains
local function f(x) if x == 1 then return "a" elseif x == 2 then return "b" elseif x == 3 then return "c" elseif x == 4 then return "d" end return "?" end return f(1) .. f(2) .. f(3) .. f(4) .. f(5)
--- comparison results are values
local a = 1 < 2 local b = not (1 < 2) local t = {1 == 1, 1 ~= 1} return a, b, t[1], t[2]
--- assignment evaluation order
local r = {} local function v(n) r[#r + 1] = n return n end local t = {} t[v(1)], t[v(2)] = v(3), v(4) return table.concat(r)
--- loops with many registers
local s = 0 for i = 1, 3 do local a, b, c, d, e, f, g = i, i, i, i, i, i, i s = s + a + b + c + d + e + f + g end return s
--- conditional expression in a loop
local evens, odds = 0, 0 for i = 1, 10 do if i % 2 == 0 then evens = evens + i else odds = odds + i end end return evens, odds
