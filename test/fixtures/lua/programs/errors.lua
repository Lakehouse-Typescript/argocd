--- error with a string
error("message")
--- error on another line


error("message")
--- error without position
error("message", 0)
--- error at the caller
local function f() error("message", 2) end
f()
--- error at a high level
local function f() error("message", 3) end
local function g() f() end
g()
--- error with a huge level
error("message", 50)
--- error with a table
error({code = 5})
--- error with nil
error(nil)
--- error without argument
error()
--- error with a number
error(42)
--- error with a boolean
error(true)
--- error with an empty string
error("")
--- pcall
return pcall(function() return 1, 2 end), pcall(error, "x"), pcall(error, "x", 0), pcall(error), pcall(error, nil)
--- pcall returns error values
local t = {} local ok, e = pcall(error, t) return ok, e == t
--- pcall with arguments
return pcall(function(...) return select("#", ...), ... end, 1, nil, 3)
--- pcall of a non function
return pcall(5), pcall(nil), pcall("x"), pcall({})
--- pcall without argument
pcall()
--- pcall positions
local ok, e = pcall(function()
  local x = nil
  return x.y
end)
return ok, e
--- nested pcall
return pcall(pcall, error, "x"), pcall(pcall), select("#", pcall(pcall, pcall))
--- pcall around runtime errors
local r = {} for i, f in ipairs({function() return 1 + nil end, function() return {} .. "x" end, function() return #5 end, function() return nil > 1 end, function() local a a.b = 1 end, function() local a a() end}) do local ok, e = pcall(f) r[#r + 1] = e end return unpack(r)
--- the state is intact after an error
local t = {} for i = 1, 5 do local ok, e = pcall(function() local a, b, c = 1, 2, 3 error(i) end) t[i] = e end return table.concat(t, ",")
--- rethrown errors
local ok, e = pcall(function() local ok, e = pcall(error, "inner") error(e, 0) end) return e
--- xpcall
return xpcall(function() return 1, 2 end, print), xpcall(function() error("x") end, function(e) return "handled " .. e end)
--- xpcall handler with a traceback
local ok, t = xpcall(function() error("x") end, debug.traceback) return ok, t
--- xpcall handler that fails
return xpcall(function() error("x") end, function(e) error("y") end)
--- xpcall without a handler
return xpcall(function() end)
--- xpcall handler sees locals
local seen xpcall(function() local secret = 5 error("x") end, function() seen = 1 end) return seen
--- assert
return assert(1, 2, 3), pcall(assert, false), pcall(assert, nil, "msg"), pcall(assert, false, "msg")
--- assert with a table as message
return pcall(assert, false, {})
--- assert without argument
return pcall(assert)
--- assert adds a position
assert(false, "failed")
--- assert returns nothing for nothing
return select("#", assert(true))
--- argument errors name the function
("x"):rep()
--- argument errors in pcall
return pcall(string.rep)
--- argument errors through a local
local f = string.rep f()
--- argument errors through a field
local t = {f = string.rep} t.f()
--- argument errors as method
local t = {f = string.rep} t:f()
--- argument errors in a call result
local function g() return string.rep end g()()
--- argument errors in iterators
for x in string.rep do end
--- argument type errors
string.rep("x", "y")
--- argument type errors with nil
string.len(nil)
--- argument type errors with a table
string.len({})
--- argument type errors with a boolean
string.upper(true)
--- index of a string field
local s = "x" return s.y.z
--- index of a number
local n = 5 return n.x
--- index of a boolean
local b = true return b.x
--- index of a function
return print.x
--- index with a number key
local x return x[1]
--- index with a table key
local x return x[true]
--- index with a string expression
local x, k = nil, "key" return x[k]
--- index of a global
return config.value
--- assignment to a field of nil
config.value = 1
--- assignment to a field of a string
local s = "x" s.a = 1
--- method call on nil
local x x:foo()
--- error in a nested function
local function a() local x = nil; return x.field end
local function b() return (a()) end
b()
--- error lines with multi line expressions
local x = 1 +
  2 +
  nil
--- error lines with multi line calls
local function f(...) error("here", 2) end
f(
  1,
  2
)
--- error lines in table constructors
local t = {
  a = 1,
  b = nil .. "x",
}
--- error lines with method chains
local s = "x"
s:upper()
  :lower()
  :nomethod()
--- errors in a loop
for i = 1, 3 do
  if i == 2 then
    error("at " .. i)
  end
end
--- loadstring
local f = loadstring("return 1 + 1") return f(), loadstring("syntax error here")
--- loadstring with a name
local f, e = loadstring("x =", "chunk") local g = loadstring("error('x')", "=name") return f, e, pcall(g)
--- loadstring with arguments
return loadstring("return ...")(1, 2)
--- loadstring sees globals
x = 5 return loadstring("return x")()
--- loadstring errors
return pcall(loadstring("local t = nil return t.x"))
--- load
local parts = {"return ", "1", "+2"} local i = 0 return load(function() i = i + 1 return parts[i] end)()
--- load with a bad reader
return load(function() return {} end)
--- load of a string
return load("return 1")
--- dofile, loadfile and require
return pcall(dofile, "/nonexistent"), pcall(loadfile, "/nonexistent")
--- require of a missing module
local ok, e = pcall(require, "missing") return ok, e
--- require of os
local os = require("os") return type(os.time), type(os.date), os.getenv
--- print and io exist
return type(print), type(io), type(io.write), type(collectgarbage), collectgarbage(), collectgarbage("count")
--- runtime panics can be caught
return pcall(string.find, "abc", "b", 10, true)
--- a runtime panic in a function
local function f() return math.random(0) end return f()
--- stack overflow can be caught
local function f() return 1 + f() end local ok, e = pcall(f) return ok, e
--- stack overflow in mutual recursion
local f, g f = function() return (g()) end g = function() return (f()) end local ok, e = pcall(f) return ok, e
--- unpack of too many values
local t = {} for i = 1, 10000 do t[i] = i end return pcall(unpack, t)
--- table.concat of too many values
local t = {} for i = 1, 10000 do t[i] = i end return pcall(table.concat, t)
--- too many results
local function f(n) if n == 0 then return end return n, f(n - 1) end return pcall(f, 300)
