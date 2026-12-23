--- getinfo of the running function
local function f() return debug.getinfo(1) end local i = f() return i.name, i.what, i.source, i.currentline, i.nups, i.linedefined, i.lastlinedefined, i.func == f
--- getinfo of a level that does not exist
return debug.getinfo(10)
--- getinfo with options
return debug.getinfo(1, "l"), debug.getinfo(print, "S"), debug.getinfo(1, "x")
--- getinfo with a bad argument
return debug.getinfo("x")
--- getinfo of a function
local function f(a) return a end return debug.getinfo(f, "Slu")
--- getlocal
local function f(a, b) local c = 3 local r = {} for i = 1, 5 do local n, v = debug.getlocal(1, i) r[#r + 1] = tostring(n) .. "=" .. type(v) end return table.concat(r, " ") end return f(1, 2)
--- getlocal of a level that does not exist
return debug.getlocal(20, 1)
--- setlocal
local x = 1 local n = debug.setlocal(1, 1, 5) return n, x
--- upvalues
local a, b = 1, 2 local function f() return a, b end return debug.getupvalue(f, 1), debug.getupvalue(f, 2), debug.getupvalue(f, 3), debug.setupvalue(f, 1, 10), a
--- traceback
local function f() return debug.traceback("msg") end
local function g()
  local t = f()
  return t
end
return g()
--- traceback with a level
local function f() return debug.traceback("msg", 2) end local function g() local t = f() return t end return g()
--- traceback of a deep stack
local function f(n) if n == 0 then return debug.traceback() end local t = f(n - 1) return t end return f(30)
--- traceback with tail calls
local function f() return debug.traceback() end local function g() return f() end local t = g() return t
--- traceback without a string
return debug.traceback({}), debug.traceback(nil)
--- traceback in methods and fields
local t = {} function t.f() return debug.traceback() end function t:m() local x = self.f() return x end local x = t:m() return x
--- getfenv and setfenv
local function f() return v end debug.setfenv(f, {v = 1}) return f(), debug.getfenv(f).v, debug.getfenv(1)
--- metatables
debug.setmetatable(5, {__index = {x = 1}}) local a = (5).x debug.setmetatable(5, nil) return a, debug.getmetatable("x").__index == string, debug.getmetatable({})
--- metatables of nil and functions
debug.setmetatable(nil, {__index = function(_, k) return k end}) local x local r = x.foo debug.setmetatable(nil, nil) return r
