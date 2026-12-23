--- basic
local co = coroutine.create(function(a, b) local c = coroutine.yield(a + b) local d, e = coroutine.yield(c * 2) return d + e end) return coroutine.resume(co, 1, 2), coroutine.resume(co, 10), coroutine.resume(co, 3, 4), coroutine.resume(co)
--- status
local co = coroutine.create(function() coroutine.yield() end) local a = coroutine.status(co) coroutine.resume(co) local b = coroutine.status(co) coroutine.resume(co) return a, b, coroutine.status(co)
--- status inside
local co co = coroutine.create(function() return coroutine.status(co) end) return coroutine.resume(co)
--- normal status
local outer outer = coroutine.create(function() local inner = coroutine.create(function() return coroutine.status(outer) end) return coroutine.resume(inner) end) return coroutine.resume(outer)
--- wrap
local gen = coroutine.wrap(function() for i = 1, 3 do coroutine.yield(i) end end) return gen(), gen(), gen(), gen()
--- wrap in a loop
local r = {} for v in coroutine.wrap(function() for i = 1, 3 do coroutine.yield(i * 2) end end) do r[#r + 1] = v end return table.concat(r, ",")
--- wrap a dead coroutine
local f = coroutine.wrap(function() end) f() f()
--- errors
local co = coroutine.create(function() error("oops") end) return coroutine.resume(co)
--- errors after a yield
local co = coroutine.create(function() coroutine.yield(1) local x = nil + 1 end) return coroutine.resume(co), coroutine.resume(co), coroutine.status(co)
--- errors with values
local co = coroutine.create(function() error({5}) end) local ok, e = coroutine.resume(co) return ok, e[1]
--- errors in wrap
local f = coroutine.wrap(function() error("oops") end) return pcall(f)
--- yield in nested calls
local function inner() coroutine.yield("in") return "ret" end local co = coroutine.create(function() local x = inner() coroutine.yield(x) return "end" end) return coroutine.resume(co), coroutine.resume(co), coroutine.resume(co)
--- yield many values
local co = coroutine.create(function(...) local n = select("#", coroutine.yield(...)) return n end) return coroutine.resume(co, 1, 2, 3), coroutine.resume(co, 1, 2, 3, 4)
--- yield as an argument
local co = coroutine.create(function() return "got " .. tostring(coroutine.yield()) end) coroutine.resume(co) return coroutine.resume(co, 5)
--- yield outside a coroutine
coroutine.yield(1)
--- running
local co co = coroutine.create(function() return coroutine.running() == co end) return coroutine.running(), coroutine.resume(co)
--- resume itself
local co co = coroutine.create(function() return coroutine.resume(co) end) return coroutine.resume(co)
--- resume a non coroutine
return coroutine.resume(5)
--- create with a non function
return coroutine.create(5)
--- producer and consumer
local function producer() return coroutine.create(function() for _, v in ipairs({"a", "b", "c"}) do coroutine.yield(v) end end) end local p, r = producer(), {} while true do local ok, v = coroutine.resume(p) if not v then break end r[#r + 1] = v end return table.concat(r)
--- closures in coroutines
local n = 0 local co = coroutine.wrap(function() while true do n = n + 1 coroutine.yield(n) end end) co() co() n = 10 return co(), n
--- coroutines with loops and tables
local function gen(t) return coroutine.wrap(function() for k, v in pairs(t) do coroutine.yield(k, v) end end) end local r = {} for k, v in gen({a = 1, b = 2, c = 3}) do r[#r + 1] = k .. v end return table.concat(r, " ")
--- nested coroutines
local outer = coroutine.wrap(function() local inner = coroutine.wrap(function() coroutine.yield(1) coroutine.yield(2) end) coroutine.yield(inner() * 10) coroutine.yield(inner() * 10) end) return outer(), outer()
--- permutations
local function permgen(a, n) if n == 0 then coroutine.yield(table.concat(a)) else for i = 1, n do a[n], a[i] = a[i], a[n] permgen(a, n - 1) a[n], a[i] = a[i], a[n] end end end local r = {} for p in coroutine.wrap(function() permgen({"a", "b", "c"}, 3) end) do r[#r + 1] = p end return table.concat(r, " ")
--- pcall inside a coroutine
local co = coroutine.create(function() local ok, e = pcall(error, "x") coroutine.yield(ok, e) return "done" end) return coroutine.resume(co), coroutine.resume(co)
--- the traceback of a coroutine
local co = coroutine.create(function() coroutine.yield() end) coroutine.resume(co) return debug.traceback(co)
--- many coroutines
local s = 0 for i = 1, 200 do local co = coroutine.wrap(function(x) local y = coroutine.yield(x + 1) return y * 2 end) s = s + co(i) + co(i) end return s
