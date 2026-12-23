// Prints the command tree of the original argocd command as JSON, for test/fixtures/cli/commands.json.gz.
package main

import (
	"encoding/json"
	"os"

	"github.com/spf13/cobra"
	"github.com/spf13/pflag"

	"github.com/argoproj/argo-cd/v3/cmd/argocd/commands"
)

type flagInfo struct {
	Name                string `json:"name"`
	Shorthand           string `json:"shorthand,omitempty"`
	Usage               string `json:"usage"`
	Type                string `json:"type"`
	Default             string `json:"default"`
	NoOptDefault        string `json:"noOptDefault,omitempty"`
	Deprecated          string `json:"deprecated,omitempty"`
	ShorthandDeprecated string `json:"shorthandDeprecated,omitempty"`
	Hidden              bool   `json:"hidden,omitempty"`
	Required            bool   `json:"required,omitempty"`
	Persistent          bool   `json:"persistent,omitempty"`
}

type commandInfo struct {
	Path       string        `json:"path"`
	Use        string        `json:"use"`
	Aliases    []string      `json:"aliases,omitempty"`
	Short      string        `json:"short,omitempty"`
	Long       string        `json:"long,omitempty"`
	Example    string        `json:"example,omitempty"`
	Deprecated string        `json:"deprecated,omitempty"`
	Hidden     bool          `json:"hidden,omitempty"`
	Runnable   bool          `json:"runnable,omitempty"`
	HasArgs    bool          `json:"hasArgs,omitempty"`
	ValidArgs  []string      `json:"validArgs,omitempty"`
	NoFlags    bool          `json:"disableFlagParsing,omitempty"`
	Flags      []flagInfo    `json:"flags"`
	Commands   []commandInfo `json:"commands,omitempty"`
}

func describe(c *cobra.Command) commandInfo {
	info := commandInfo{
		Path: c.CommandPath(), Use: c.Use, Aliases: c.Aliases, Short: c.Short, Long: c.Long, Example: c.Example,
		Deprecated: c.Deprecated, Hidden: c.Hidden, Runnable: c.Runnable(), HasArgs: c.Args != nil,
		NoFlags: c.DisableFlagParsing, Flags: []flagInfo{},
	}
	for _, v := range c.ValidArgs {
		info.ValidArgs = append(info.ValidArgs, string(v))
	}
	c.LocalFlags().VisitAll(func(f *pflag.Flag) {
		required := f.Annotations[cobra.BashCompOneRequiredFlag]
		info.Flags = append(info.Flags, flagInfo{
			Name: f.Name, Shorthand: f.Shorthand, Usage: f.Usage, Type: f.Value.Type(), Default: f.DefValue,
			NoOptDefault: f.NoOptDefVal, Deprecated: f.Deprecated, ShorthandDeprecated: f.ShorthandDeprecated,
			Hidden: f.Hidden, Required: len(required) > 0 && required[0] == "true",
			Persistent: c.PersistentFlags().Lookup(f.Name) != nil,
		})
	})
	for _, sub := range c.Commands() {
		info.Commands = append(info.Commands, describe(sub))
	}
	return info
}

func main() {
	encoder := json.NewEncoder(os.Stdout)
	encoder.SetEscapeHTML(false)
	encoder.SetIndent("", " ")
	if err := encoder.Encode(describe(commands.NewCommand())); err != nil {
		panic(err)
	}
}
