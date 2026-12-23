--- index as table and function
local base = {x = 1} local t = setmetatable({}, {__index = base}) local u = setmetatable({}, {__index = function(t, k) return k .. "!" end}) return t.x, t.y, u.foo, u[1]
--- index chain
local a = {x = 1} local b = setmetatable({y = 2}, {__index = a}) local c = setmetatable({z = 3}, {__index = b}) return c.x, c.y, c.z, c.w
--- newindex as function
local log = {} local t = setmetatable({}, {__newindex = function(t, k, v) rawset(t, k, v * 2) log[#log + 1] = k end}) t.a = 1 t.a = 5 t.b = 2 return t.a, t.b, table.concat(log)
--- newindex as table
local store = {} local t = setmetatable({}, {__newindex = store}) t.x = 1 return rawget(t, "x"), store.x
--- arithmetic
local mt = {} mt.__add = function(a, b) return "add" end mt.__sub = function() return "sub" end mt.__mul = function() return "mul" end mt.__div = function() return "div" end mt.__mod = function() return "mod" end mt.__pow = function() return "pow" end mt.__unm = function() return "unm" end mt.__concat = function() return "concat" end local t = setmetatable({}, mt) return t + 1, 1 + t, t - 1, t * 1, t / 1, t % 1, t ^ 1, -t, t .. "x", "x" .. t, t .. t
--- concatenation chains
local mt = {__concat = function(a, b) return (type(a) == "table" and "T" or a) .. "|" .. (type(b) == "table" and "T" or b) end} local t = setmetatable({}, mt) return "a" .. "b" .. t, t .. "a" .. "b", "a" .. t .. "b"
--- comparison
local mt = {__lt = function(a, b) return a.v < b.v end, __le = function(a, b) return a.v <= b.v end, __eq = function(a, b) return a.v == b.v end} local function n(v) return setmetatable({v = v}, mt) end return n(1) < n(2), n(1) > n(2), n(1) <= n(1), n(1) >= n(2), n(1) == n(1), n(1) ~= n(1), n(1) == n(2)
--- less or equal falls back to less than
local mt = {__lt = function(a, b) return a.v < b.v end} local function n(v) return setmetatable({v = v}, mt) end return n(1) <= n(2), n(2) <= n(1), n(1) <= n(1)
--- comparison needs the same metamethod
local a = setmetatable({}, {__lt = function() return true end}) local b = setmetatable({}, {__lt = function() return true end}) return a < b
--- comparison of a table with a number
local a = setmetatable({}, {__lt = function() return true end}) return a < 1
--- equality of different types
local a = setmetatable({}, {__eq = function() return true end}) return a == 1, a == "x", a ~= nil
--- comparison results are booleans
local mt = {__lt = function() return 5 end, __eq = function() return nil end} local a, b = setmetatable({}, mt), setmetatable({}, mt) return a < b, a == b, a ~= b
--- call
local t = setmetatable({}, {__call = function(self, a, b) return type(self), a, b end}) return t(1, 2)
--- call with a chain
local f = setmetatable({}, {__call = setmetatable({}, {__call = function() return "x" end})}) return f()
--- call in pcall
return pcall(setmetatable({}, {__call = function(self, x) return x end}), 5)
--- tostring
local t = setmetatable({}, {__tostring = function() return "me" end}) return tostring(t), ("x" .. tostring(t))
--- the metatable field
local t = setmetatable({}, {__metatable = "locked"}) return getmetatable(t), pcall(setmetatable, t, {})
--- metatables of strings
return getmetatable("x").__index == string, getmetatable(1), getmetatable({}), getmetatable(nil)
--- removing a metatable
local t = setmetatable({}, {__index = {x = 1}}) local a = t.x setmetatable(t, nil) return a, t.x
--- setmetatable with wrong arguments
setmetatable({}, 5)
--- setmetatable on nil
setmetatable(nil, {})
--- setmetatable without a metatable argument
setmetatable({})
--- raw access
local t = setmetatable({}, {__index = function() return "meta" end, __newindex = function() end}) rawset(t, "a", 1) t.b = 2 return rawget(t, "a"), rawget(t, "b"), t.b, rawequal(t, t), rawequal(t, {})
--- rawset with wrong keys
rawset({}, nil, 1)
--- rawget of a string
rawget("x", 1)
--- classes
local A = {} A.__index = A function A.new(n) return setmetatable({n = n}, A) end function A:get() return self.n end local B = setmetatable({}, {__index = A}) B.__index = B function B.new(n) local o = A.new(n) return setmetatable(o, B) end function B:get() return A.get(self) * 2 end return A.new(5):get(), B.new(5):get()
--- index errors name the key
local t = setmetatable({}, {__index = function(t, k) error("no field " .. k) end}) return t.foo
--- index error with a level
local t = setmetatable({}, {__index = function(t, k) error("no field " .. k, 2) end}) return t.foo
--- an endless index chain
local t = {} setmetatable(t, {__index = t}) return t.x
--- an endless newindex chain
local t = {} setmetatable(t, {__newindex = t}) t.x = 1
--- mutual index recursion
local a, b = {}, {} setmetatable(a, {__index = b}) setmetatable(b, {__index = a}) return a.x
--- default values
local function default(t, d) return setmetatable(t, {__index = function() return d end}) end local t = default({}, 0) t.x = t.x + 1 return t.x, t.y
--- read only tables
local t = setmetatable({}, {__index = {a = 1}, __newindex = function(t, k) error("read only: " .. k, 2) end}) t.b = 1
--- metamethods with library functions
local t = setmetatable({}, {__index = function(t, i) if i <= 3 then return i end end}) return #t, unpack(t), table.concat(t)
--- metamethod errors have positions
local t = setmetatable({}, {__add = function(a, b) return a.x.y end})
return t + 1
--- newproxy
local p = newproxy(true) getmetatable(p).__index = {x = 5} return type(p), p.x, type(newproxy()), getmetatable(newproxy())
--- a metamethod that is no function
local t = setmetatable({}, {__add = 5}) return t + 1
--- the length metamethod gets the table
local t = setmetatable({1, 2, 3}, {__len = function(s) return rawget(s, 1) * 100 end}) return #t
