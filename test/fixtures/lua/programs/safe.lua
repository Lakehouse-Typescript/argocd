--- without open libraries there is no string library
return string, math, io, os, debug, coroutine, channel
--- strings have no methods without the string library
return ("x"):upper()
--- strings cannot be indexed without the string library
return ("x").len
--- the length operator works without the string library
return #"abc", "a" .. 1, "a" < "b"
--- global os is missing
return os.getenv("HOME")
--- the safe os library can be required
local os = require("os") return type(os.time()), type(os.date()), os.clock, os.getenv, os.exit
--- the safe os functions are not in the table library
return table.time, table.date, require("os") == require("os")
--- safe os.time
local os = require("os") return os.time({year = 2024, month = 1, day = 2, hour = 3, min = 4, sec = 5}), os.time({year = 2024, month = 1, day = 1})
--- safe os.time ignores strings
local os = require("os") return os.time({year = "2024", month = 1, day = 1}), os.time({})
--- safe os.time with a string
require("os").time("x")
--- safe os.time with nil
require("os").time(nil)
--- safe os.date
local os = require("os") return os.date("%Y-%m-%dT%H:%M:%SZ", 1700000000), os.date("!%Y-%m-%dT%XZ", 1700000000), os.date("%A %a %B %b %c %d %F %H %I %m %M %p %P %S %x %X %y %Y %z %Z %w %%", 1700000000)
--- safe os.date with other letters
return require("os").date("%j %U %e %D %% %q %", 0)
--- safe os.date as table
return require("os").date("*t", 1700000000), require("os").date("!*t", 0)
--- safe os.date with a bad format
return require("os").date({})
--- require of a missing module
return pcall(require, "string")
--- package
return type(package.loaded), package.loaded.table == table, package.loaded._G == _G, package.loaded.string, type(package.preload), package.path, package.cpath, package.config
--- base functions
local names = {} for k in pairs(_G) do names[#names + 1] = k end table.sort(names) return table.concat(names, " ")
--- table functions
local names = {} for k in pairs(table) do names[#names + 1] = k end table.sort(names) return table.concat(names, " ")
--- the object and the parameters
return type(obj), type(actionParams), _VERSION
--- pcall works
return pcall(error, "x"), pcall(function() return obj.missing.field end)
--- loadstring works
return loadstring("return 1 + 1")()
--- modules
module("m", package.seeall) x = 1 return type(x), _NAME
--- modules are global
local function f() module("mod") y = 5 end f() return mod.y, mod._NAME, y
--- loaded modules
package.preload.foo = function(name) return {name = name} end return require("foo").name, require("foo") == require("foo"), package.loaded.foo.name
--- a module that fails
package.preload.bad = function() error("cannot load") end return pcall(require, "bad")
--- a module without a value
package.preload.none = function() end return require("none"), package.loaded.none
