package main

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	metricsutil "github.com/argoproj/argo-cd/v3/commitserver/metrics"

	"github.com/argoproj/argo-cd/v3/commitserver/apiclient"
	"github.com/argoproj/argo-cd/v3/commitserver/commit"
	"github.com/argoproj/argo-cd/v3/util/git"
)

var tempPaths = regexp.MustCompile(`/tmp/[^\s'"` + "`" + `:]+`)

func gitOutput(dir string, stdin string, args ...string) string {
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Stdin = strings.NewReader(stdin)
	out, err := cmd.CombinedOutput()
	if err != nil {
		panic(string(out) + err.Error())
	}
	return string(out)
}

func init() {
	// Sends requests to a commit server one after the other. The repository is made by git fast-import; it is known as
	// https://git.example.com/guestbook.git. All dates are fixed, so equal commits have equal ids.
	handlers["commits"] = func(p json.RawMessage) (any, error) {
		q := decode[struct {
			Stream   string                                      `json:"stream"`
			Requests []*apiclient.CommitHydratedManifestsRequest `json:"requests"`
		}](p)
		dir, err := os.MkdirTemp("", "oracle-commits-")
		if err != nil {
			panic(err)
		}
		defer func() {
			// For a look at the repository when the implementations differ.
			if keep := os.Getenv("KEEP"); keep != "" {
				_ = os.Rename(dir, keep)
			}
			_ = os.RemoveAll(dir)
		}()
		remote := filepath.Join(dir, "remote.git")
		config := filepath.Join(dir, "gitconfig")
		text := "[url \"" + remote + "\"]\n\tinsteadOf = https://git.example.com/guestbook.git\n"
		if err := os.WriteFile(config, []byte(text), 0o600); err != nil {
			panic(err)
		}
		for k, v := range map[string]string{
			"GIT_CONFIG_GLOBAL":   config,
			"GIT_CONFIG_NOSYSTEM": "1",
			"GIT_AUTHOR_DATE":     "2025-01-02T03:04:05Z",
			"GIT_COMMITTER_DATE":  "2025-01-02T03:04:05Z",
		} {
			os.Setenv(k, v)
		}
		gitOutput(dir, "", "init", "--quiet", "--bare", "--initial-branch=main", remote)
		gitOutput(remote, q.Stream, "fast-import", "--quiet")

		service := commit.NewService(git.NoopCredsStore{}, metricsutil.NewMetricsServer(), nil)
		results := []any{}
		for _, r := range q.Requests {
			ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
			response, err := service.CommitHydratedManifests(ctx, r)
			cancel()
			result := map[string]any{
				"hydratedSha": response.GetHydratedSha(),
				"refs":        strings.Fields(gitOutput(remote, "", "for-each-ref", "--format=%(refname)=%(objectname)")),
			}
			if err != nil {
				result["error"] = tempPaths.ReplaceAllString(err.Error(), "<path>")
			}
			results = append(results, result)
		}
		return results, nil
	}
}
