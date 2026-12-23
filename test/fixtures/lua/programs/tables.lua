--- constructors
return {1, 2, 3}, {a = 1, ["b"] = 2, [3] = 4}, {1, a = 2, 3}, {}, {1, 2, 3,}, {1; 2; a = 3;}
--- constructor with nil
return {1, nil, 3}, {nil}, {nil, nil, 3}, {a = nil}
--- constructor with calls
local function f() return 1, 2, 3 end return {f()}, {f(), f()}, {f(), 10}, {(f())}, {x = f()}
--- constructor with varargs
local function f(...) return {...}, {..., "x"}, {"x", ...} end return f(1, nil, 3)
--- a keyed call at the end of a constructor
local function f() return "v" end return {1, 2, k = f()}
--- a keyed call in the middle of a constructor
local function f() return "v" end return {1, k = f(), 2}
--- a computed key with a call at the end
local function f() return "v" end return {1, [f()] = f()}
--- many array items
local t = {1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31,32,33,34,35,36,37,38,39,40,41,42,43,44,45,46,47,48,49,50,51,52,53,54,55} return #t, t[50], t[51], t[55]
--- length with holes
local t = {1, 2, 3} t[5] = 5 local a = #t t[3] = nil local b = #t t[5] = nil return a, b, #t
--- length after removing elements
local t = {1, 2, 3} t[3] = nil local a = #t t[1] = nil local b = #t t[2] = nil return a, b, #t
--- length ignores hash keys
local t = {} t.x = 1 t[0] = 1 t[-1] = 1 t[1.5] = 1 return #t
--- length of nil and numbers
return #nil
--- length of a number
return #5
--- length of a table with a metamethod
return #setmetatable({1, 2}, {__len = function() return 10 end})
--- keys of all types
local t = {} local k = {} t[k] = "table" t[true] = "bool" t[1.5] = "float" t[-1] = "negative" t[print] = "function" return t[k], t[true], t[false], t[1.5], t[-1], t[print], t[{}]
--- nil keys
local t = {} return t[nil]
--- assignment with a nil key
local t = {} t[nil] = 1
--- assignment with a nan key
local t = {} t[0/0] = 1
--- reading a nan key
local t = {} return t[0/0]
--- nil removes entries
local t = {a = 1, b = 2, c = 3} t.b = nil return t, next({}), t.b
--- iteration order is insertion order
local t = {} t.z = 1 t.a = 2 t.m = 3 t[2] = "two" t[1] = "one" local r = {} for k, v in pairs(t) do r[#r + 1] = tostring(k) .. "=" .. tostring(v) end return table.concat(r, " ")
--- a removed key keeps its place
local t = {} t.a = 1 t.b = 2 t.c = 3 t.a = nil t.a = 4 local r = {} for k in pairs(t) do r[#r + 1] = k end return table.concat(r)
--- iteration skips holes
local t = {1, nil, 3, nil, 5} local r = {} for k, v in pairs(t) do r[#r + 1] = k end return table.concat(r, ",")
--- ipairs stops at a hole
local r = {} for i, v in ipairs({1, 2, nil, 4}) do r[#r + 1] = v end return table.concat(r, ",")
--- ipairs of a non table
for i in ipairs("x") do end
--- ipairs of nil
for i in ipairs(nil) do end
--- pairs of nil
for i in pairs(nil) do end
--- pairs without argument
for i in pairs() do end
--- pairs on a missing field
local obj = {} for k, v in pairs(obj.status) do end
--- removing entries during iteration
local t = {a = 1, b = 2, c = 3, d = 4} local n = 0 for k in pairs(t) do t[k] = nil n = n + 1 end return n, next(t)
--- changing entries during iteration
local t = {a = 1, b = 2, c = 3} for k, v in pairs(t) do t[k] = v * 2 end return t.a, t.b, t.c
--- next
local t = {10, 20, x = 30} return next(t), next(t, 1), next(t, 2), next(t, "x")
--- next with an unknown key
local t = {a = 1, b = 2} return next(t, "zzz")
--- next in a loop
local r = {} for k, v in next, {1, 2, 3} do r[#r + 1] = v end return table.concat(r, ",")
--- next in a loop over a map
local r = {} for k, v in next, {x = 1, y = 2} do r[#r + 1] = k .. v end return table.concat(r, ",")
--- next in a loop with an explicit start
local r = {} for k, v in next, {5, 6, 7}, nil do r[#r + 1] = v end return table.concat(r, ",")
--- table.insert
local t = {} table.insert(t, "a") table.insert(t, 1, "b") table.insert(t, 2, "c") table.insert(t, 4, "d") return t
--- table.insert far away
local t = {} table.insert(t, 5, "x") return t, #t
--- table.insert at zero
local t = {1} table.insert(t, 0, "x") table.insert(t, -1, "y") return t
--- table.insert of nil
local t = {1} table.insert(t, nil) table.insert(t, 1, nil) return t, #t
--- table.insert with holes
local t = {1, 2, 3} t[3] = nil table.insert(t, "x") return t, #t
--- table.insert with one argument
table.insert({})
--- table.insert into nil
table.insert(nil, 1)
--- table.insert into a missing field
local obj = {} table.insert(obj.items, 1)
--- table.insert with a string position
table.insert({1, 2}, "1", "x")
--- table.insert with many arguments
local t = {1} table.insert(t, 1, "x", "y") return t
--- table.remove
local t = {1, 2, 3, 4, 5} return table.remove(t), table.remove(t, 1), table.remove(t, 2), t
--- table.remove from an empty table
local t = {} return table.remove(t), table.remove(t, 1), #t
--- table.remove beyond the end
local t = {1, 2} return table.remove(t, 5), table.remove(t, 0), t
--- table.remove with holes
local t = {1, 2, 3} t[3] = nil return table.remove(t), t
--- table.concat
return table.concat({1, 2, 3}), table.concat({1, 2, 3}, ", "), table.concat({}, "x"), table.concat({"a"}, "x"), table.concat({1.5, "b"}, "-")
--- table.concat with a range
local t = {1, 2, 3, 4} return table.concat(t, ",", 2), table.concat(t, ",", 2, 3), table.concat(t, ",", 3, 2), table.concat(t, ",", 1, 10), table.concat(t, ",", 5), table.concat(t, ",", 0, 2)
--- table.concat with a bad value
return table.concat({1, {}, 3})
--- table.concat with a boolean
return table.concat({"a", true}, ",")
--- table.concat with a nil in the middle
return table.concat({1, nil, 3}, ",")
--- table.concat with a number as separator
return table.concat({1, 2}, 0)
--- table.sort
local t = {3, 1, 2} table.sort(t) local s = {"b", "a", "C"} table.sort(s) return t, s
--- table.sort with a function
local t = {3, 1, 2} table.sort(t, function(a, b) return a > b end) return t
--- table.sort of records
local t = {{n = "b", v = 1}, {n = "a", v = 2}, {n = "c", v = 0}} table.sort(t, function(x, y) return x.n < y.n end) return t[1].n .. t[2].n .. t[3].n
--- table.sort of many elements
local t = {} for i = 1, 200 do t[i] = (i * 7919) % 211 end table.sort(t) for i = 2, 200 do if t[i - 1] > t[i] then return false end end return true, t[1], t[200]
--- table.sort is not stable
local t = {} for i = 1, 40 do t[i] = {k = i % 3, i = i} end table.sort(t, function(a, b) return a.k < b.k end) local r = {} for i = 1, 40 do r[i] = t[i].i end return table.concat(r, ",")
--- table.sort with an inconsistent function
local t = {} for i = 1, 30 do t[i] = i % 7 end table.sort(t, function(a, b) return true end) return table.concat(t, ",")
--- table.sort of descending values
local t = {} for i = 1, 60 do t[i] = 60 - i end table.sort(t) return table.concat(t, ",")
--- table.sort of organ pipes
local t = {} for i = 1, 100 do t[i] = i <= 50 and i or 100 - i end table.sort(t, function(a, b) return a > b end) return table.concat(t, ",")
--- table.sort of mixed types
table.sort({1, "a"})
--- table.sort with nil elements
local t = {3, nil, 1} table.sort(t)
--- table.sort with a bad function
table.sort({1, 2}, 5)
--- table.sort with an error in the function
table.sort({1, 2, 3}, function(a, b) error("cmp") end)
--- table.getn and maxn
return table.getn({1, 2, 3}), table.maxn({1, 2, nil, 4}), table.maxn({[10] = 1, x = 2}), table.getn({})
--- table.unpack and pack do not exist
return table.unpack, table.pack, table.foreach, table.move
--- unpack
return unpack({1, 2, 3})
--- unpack with a range
return unpack({1, 2, 3}, 2), unpack({1, 2, 3}, 2, 3), unpack({1, 2}, 1, 4), unpack({}, 1, 0)
--- unpack with holes
return select("#", unpack({1, nil, 3})), select("#", unpack({nil, nil}))
--- unpack of nil
return unpack(nil)
--- nested tables
local t = {a = {b = {c = 5}}} t.a.b.d = {1} return t.a.b.c, t.a.b.d[1], t
--- a missing nested field
local t = {a = {}} return t.a.b.c
--- assignment to a missing nested field
local t = {} t.a.b = 1
--- multiple assignment
local a, b, c = 1, 2 local d, e = (function() return 3, 4 end)() local i, t = 1, {} i, t[i] = i + 1, 20 return a, b, c, d, e, i, t
--- multiple assignment to locals
local a, b = 1, 2 a, b = b, a return a, b
--- multiple assignment to fields
local t = {x = 1, y = 2} t.x, t.y = t.y, t.x return t.x, t.y
--- multiple assignment with too many values
local a, b = 1, 2, 3 a, b = 4 return a, b
--- multiple assignment from a call
local function f() return 1, 2, 3 end local a, b, c, d = f() local e, g = f(), 10 local t = {} t.a, t.b, t.c = f() return a, b, c, d, e, g, t
--- numbers as strings are different keys
local t = {} t["1"] = "s" t[1] = "n" return t["1"], t[1], #t
--- large indices
local t = {} t[1000] = 1 return #t, t[1000], t[999]
--- negative and zero indices
local t = {} t[0] = "z" t[-5] = "n" t[1] = "o" local r = {} for k, v in pairs(t) do r[#r + 1] = tostring(k) end return table.concat(r, ",")
--- a table as queue
local q = {} for i = 1, 5 do table.insert(q, i) end local r = {} while #q > 0 do r[#r + 1] = table.remove(q, 1) end return table.concat(r)
--- deep copy
local function copy(o) if type(o) ~= "table" then return o end local r = {} for k, v in pairs(o) do r[k] = copy(v) end return r end local a = {x = {1, 2, {y = 3}}} local b = copy(a) b.x[3].y = 4 return a.x[3].y, b.x[3].y
--- table functions as methods do not exist
local t = {} return t:insert(1)
--- the order after overwriting many keys
local t = {} for i = 1, 20 do t["k" .. i] = i end for i = 1, 20, 2 do t["k" .. i] = nil end t.k1 = "again" t.new = true local r = {} for k, v in pairs(t) do r[#r + 1] = k .. "=" .. tostring(v) end return table.concat(r, " ")
--- boolean keys in iteration
local t = {[true] = 1, [false] = 2, x = 3} local r = {} for k, v in pairs(t) do r[#r + 1] = tostring(k) .. v end return table.concat(r, " ")
