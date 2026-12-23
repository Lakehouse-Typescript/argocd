--- plain values
return string.format("%s %d %i %f %g %x %X %o %c %q %%", "a", 1, 2, 1.5, 1.5, 255, 255, 8, 65, "q")
--- strings
return string.format("[%5s] [%-5s] [%.2s] [%5.1s] [%05s]", "ab", "ab", "abc", "abc", "ab")
--- strings with multi byte characters
return string.format("[%5s] [%.1s] [%-3s]", "é", "éa", "é"), string.format("[%.2s]", "\200\201\202")
--- integers
return string.format("[%5d] [%-5d] [%05d] [%+d] [% d] [%+05d] [%-05d] [%.3d] [%8.3d]", 42, 42, 42, 42, 42, 42, 42, 42, 42)
--- negative integers
return string.format("[%5d] [%-5d] [%05d] [%+d] [% d] [%+05d] [%x] [%o] [%b]", -42, -42, -42, -42, -42, -42, -42, -42, -5)
--- floats as integers
return string.format("%d %d %d %x", 3.9, -3.9, "3", 15.9)
--- hexadecimal and octal
return string.format("%x %X %#x %#X %08x %#o %b %#b %O", 3054, 3054, 3054, 3054, 3054, 8, 5, 5, 8)
--- fixed
return string.format("%f %.0f %.1f %.3f %10.2f %-10.2f| %010.2f %+.1f % .1f", 3.14159, 2.5, 0.25, 1.0005, 3.14159, 3.14159, -3.14159, 1, 1)
--- fixed with many digits
return string.format("%.20f %.30f %f %f", 0.1, 1/3, 1e20, 1e-10)
--- fixed rounds half to even on exact halves
return string.format("%.0f %.0f %.0f %.0f %.1f %.2f", 0.5, 1.5, 2.5, 3.5, 0.45, 1.005)
--- exponent
return string.format("%e %E %.0e %.2e %12.3e %e", 12345.678, 0.00012, 15, 99999, 1.5, 0)
--- general
return string.format("%g %g %g %g %g %g %g", 1, 0.1, 100000, 1000000, 1e20, 1e21, 1e-5)
--- general with precision
return string.format("%.3g %.3g %.10g %.14g %.1g %.0g %#g %#.3g %G", 1234567, 0.00012345, 1/3, 0.1, 15, 15, 1, 1, 1e-10)
--- general keeps no trailing zeros
return string.format("%.5g %.17g %.17g", 1.5, 0.1, 100)
--- infinities and nan
return string.format("%f %g %5.1f %+f % f %05f %e", 1/0, -1/0, 0/0, 1/0, 1/0, 1/0, 0/0)
--- characters
return string.format("%c%c%c", 72, 105, 233), string.format("%c", 1e10), string.format("%5c|%-5c|", 65, 65)
--- unicode
return string.format("%U %#U %U %#U", 65, 65, 0x1F600, 10)
--- quoted strings
return string.format("%q", "a\n\t\"\\\0\1\127é\200"), string.format("%+q", "é😀"), string.format("%#q", "a\\b"), string.format("%#q", "a`b"), string.format("%10q", "a")
--- quoted numbers
return string.format("%q %q", 1, 1.5)
--- hexadecimal strings
return string.format("%x %X %#x % x %# x %.2x %8.2x|%-8.2x|", "abc", "abc", "abc", "abc", "abc", "abc", "abc", "abc")
--- types
return string.format("%T %T %T %T %T %T", 1, "x", true, nil, {}, print)
--- go syntax
return string.format("%v %v %v %v %+v %#v %#v %#v", 1, 1.5, "x", true, 1, "a", 5, 1.5)
--- booleans and nil
return string.format("%s %s %v %t", true, nil, nil, false)
--- booleans and nil as numbers
return string.format("%d %d %f", nil, true, false)
--- numeric strings as numbers
return string.format("%d %d %5d", "10", "x", "7")
--- numeric strings as floats
return string.format("%f %.2f", "1.5", "2")
--- wrong verbs
return string.format("%y %z %k %u", 1, 2.5, "x", 3)
--- wrong verbs on other values
return string.format("%y %y %5y", true, nil, true)
--- missing arguments
return string.format("%s %s", 1), string.format("%d"), string.format("%5.2f")
--- too many arguments
return string.format("%s", 1, 2, 3), string.format("none", 1), string.format("%s %%", 1, 2), string.format("%%%s", 1, 2)
--- odd percent signs
return string.format("%"), string.format("a%", 1), string.format("%5", 1), string.format("%%%%"), string.format("%%%", 1), string.format("% ")
--- explicit indices
return string.format("%[2]s %[1]s", "a", "b"), string.format("%[1]d %[1]x", 10), string.format("%[5]d", 1), string.format("%[x]d", 1), string.format("%[1]", 1), string.format("%[2]*[1]d", 1, 5)
--- star width
return string.format("%*d", 5, 42), string.format("%.*f", 2, 1.5), string.format("%-*d|", 5, 42)
--- huge width
return #string.format("%1000d", 1), string.format("%99999999d", 1)
--- multi byte verbs
return string.format("%é", 1), string.format("%\200", 1)
--- format without argument
return string.format()
--- format with a number as format
return string.format(5)
--- format as a method
return ("%s-%s"):format("a", "b"), ("%5.1f"):format(3.14159)
--- flags are combined
return string.format("%+-5d|%-+5d|%0-5d|%-05d|%# x|%+q", 5, 5, 5, 5, 255, "é")
--- zero precision
return string.format("[%.0d] [%.0d] [%5.0d] [%.d] [%.f]", 0, 5, 0, 7, 2.5)
