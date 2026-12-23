// Prints how the slugs of the original write each character from U+0080 to U+FFFF, one per line.
package main

import (
	"fmt"
	"regexp"
	"strings"

	"github.com/gosimple/unidecode"
)

func main() {
	other := regexp.MustCompile(`[^a-z0-9_]+`)
	for c := rune(0x80); c <= 0xffff; c++ {
		text := ""
		if c < 0xd800 || c > 0xdfff {
			text = other.ReplaceAllString(strings.ToLower(unidecode.Unidecode(string(c))), "-")
		}
		fmt.Println(text)
	}
}
