/** Documents like those that users write. The random tests change them a little. */

const DEPLOYMENT = `# The web frontend
apiVersion: apps/v1
kind: Deployment
metadata:
  name: guestbook-ui
  namespace: guestbook   # created by the project
  labels: {app: guestbook-ui, "app.kubernetes.io/version": '1.10'}
  annotations:
    argocd.argoproj.io/sync-wave: "-1"
    description: >-
      Shows the entries
      of the guestbook.

      Reads them from redis.
spec:
  replicas: 3
  selector:
    matchLabels:
      app: guestbook-ui
  template:
    metadata:
      labels:
        app: guestbook-ui
    spec:
      containers:
      - name: guestbook-ui
        image: registry.example.com:5000/guestbook-ui@sha256:0123456789abcdef
        args: ["--port=8080", --verbose, '-c', 'it''s "quoted"']
        command: [
          sh, -c,
          "exec server"
        ]
        ports:
        - containerPort: 8080
        resources:
          limits: { cpu: 500m, memory: 1Gi }
        env:
        -   name: URL
            value: http://example.com/?a=1&b=%20#top
        -   name: EMPTY
            value:
      terminationGracePeriodSeconds: 0030
`;

const CONFIG_MAP = `apiVersion: v1
kind: ConfigMap
metadata: {name: scripts}
data:
  run.sh: |
    #!/bin/sh
    set -e

    if [ "$1" = "-h" ]; then
    	echo "usage: run.sh"
    fi
  keep.txt: |+
    two empty lines follow


  indented: |2-
      four spaces
    two spaces
  "yes": on
  folded: "a long text
    on several lines \\
    \\u00e9 \\x41\\t
    end"
  plain: a long text
    on several lines
  time: 2001-12-14t21:59:43.10-05:00
  ? |
    a block key
  : - one
    - [two, {three: 3}]
`;

/** go-yaml accepts brackets and quoted text that are less indented than the key. */
const LESS_INDENTED = `spec:
  template:
    args: [
      "a",
      b
    ]
    params: {
  a: 1,
  b: 2
}
    message: 'first line
  second line

third line'
    other: "first
second"
`;

const ANCHORS = `defaults: &defaults
  image: &image nginx:1.27
  ports: [80, 443]
  probe: &probe {path: /healthz, port: 80}
web:
  <<: *defaults
  probe:
    <<: *probe
    port: 8080
jobs:
- <<: [*probe, *defaults]
  name: first
- !!str 123
- !custom {image: *image}
- &list [1, 2.50, 0x1F, 0o17, 1_000, .5, 1e3, ~, null, no]
- *list
`;

const JSON_LIKE = `{
  "apiVersion": "v1",
  "kind": "List",
  "items": [
    {"kind": "Service", "metadata": {"name": "guestbook-ui"}, "spec": {"ports": [{"port": 80}]}},
    {"kind": "Secret", "data": {"key": "aGVsbG8="}, "immutable": true, "count": 1.5e3}
  ]
}
`;

/** All samples. */
export const SAMPLES = [
  DEPLOYMENT,
  CONFIG_MAP,
  LESS_INDENTED,
  ANCHORS,
  JSON_LIKE,
  DEPLOYMENT.replaceAll('\n', '\r\n'),
  `%YAML 1.1\n%TAG !e! tag:yaml.org,2002:\n---\n${ANCHORS.replaceAll('!!', '!e!')}...\n`,
];
