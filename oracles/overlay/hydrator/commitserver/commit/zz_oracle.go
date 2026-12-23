package commit

import (
	"os"

	"github.com/argoproj/argo-cd/v3/commitserver/apiclient"
	"github.com/argoproj/argo-cd/v3/util/hydrator"
)

func OracleWriteManifests(root *os.Root, dir string, m []*apiclient.HydratedManifestDetails) error {
	return writeManifests(root, dir, m)
}

func OracleWriteMetadata(root *os.Root, dir string, m hydrator.HydratorCommitMetadata) error {
	return writeMetadata(root, dir, m)
}

func OracleWriteReadme(root *os.Root, dir string, m hydrator.HydratorCommitMetadata, tmpl string) error {
	return writeReadme(root, dir, m, tmpl)
}
