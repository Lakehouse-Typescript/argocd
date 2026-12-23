/** The Git repository that the applications of the live tests are deployed from. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const deployment = (name: string, image: string, replicas: number, extra = ''): string => `apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${name}
  labels:
    app: ${name}
spec:
  replicas: ${replicas}
  selector:
    matchLabels:
      app: ${name}
  template:
    metadata:
      labels:
        app: ${name}
    spec:
      terminationGracePeriodSeconds: 1
      containers:
        - name: ${name}
          image: ${image}${extra}
`;

const service = (name: string): string => `apiVersion: v1
kind: Service
metadata:
  name: ${name}
spec:
  ports:
    - port: 80
      targetPort: 80
  selector:
    app: ${name}
`;

const LOGGER = `
          command:
            - sh
            - -c
            - |
              i=0
              while true; do
                i=$((i+1))
                echo "request $i handled in $((i % 90)) ms"
                [ $((i % 7)) = 0 ] && printf '\\033[33mwarn\\033[0m slow response for request %s\\n' "$i"
                sleep 1
              done
        - name: sidecar
          image: busybox:1.37
          command: ["sh", "-c", "while true; do echo heartbeat; sleep 5; done"]`;

const FILES: Readonly<Record<string, string>> = {
  'guestbook/deployment.yaml': deployment('guestbook-web', 'nginx:alpine', 2),
  'guestbook/service.yaml': service('guestbook-web'),
  'guestbook/config.yaml': `apiVersion: v1
kind: ConfigMap
metadata:
  name: guestbook-settings
  annotations:
    link.argocd.argoproj.io/external-link: https://docs.example.com/guestbook
data:
  greeting: hello
  limit: "20"
`,
  'guestbook/secret.yaml': `apiVersion: v1
kind: Secret
metadata:
  name: guestbook-session
stringData:
  key: not-a-real-secret
`,
  'worker/deployment.yaml': deployment('worker', 'busybox:1.37', 1, LOGGER),
  'worker/cronjob.yaml': `apiVersion: batch/v1
kind: CronJob
metadata:
  name: cleanup
spec:
  schedule: "0 3 * * *"
  jobTemplate:
    spec:
      template:
        spec:
          restartPolicy: Never
          containers:
            - name: cleanup
              image: busybox:1.37
              command: ["true"]
`,
  'broken/deployment.yaml': deployment('broken', 'busybox:1.37', 1, '\n          command: ["false"]'),
  'chart/Chart.yaml': 'apiVersion: v2\nname: storefront\nversion: 1.2.0\nappVersion: "3.4"\n',
  'chart/values.yaml': 'replicas: 1\nimage:\n  repository: nginx\n  tag: alpine\nmessage: from the chart\n',
  'chart/values-production.yaml': 'replicas: 2\nmessage: from production\n',
  'chart/templates/deployment.yaml': deployment(
    '{{ .Release.Name }}-web',
    '{{ .Values.image.repository }}:{{ .Values.image.tag }}',
    1,
  ).replace('replicas: 1', 'replicas: {{ .Values.replicas }}'),
  'chart/templates/config.yaml': `apiVersion: v1
kind: ConfigMap
metadata:
  name: {{ .Release.Name }}-message
data:
  message: {{ .Values.message | quote }}
`,
  'overlay/kustomization.yaml': `resources:
  - deployment.yaml
namePrefix: staging-
images:
  - name: nginx
    newTag: alpine
`,
  'overlay/deployment.yaml': deployment('catalog', 'nginx', 1),
  'hooks/job.yaml': `apiVersion: batch/v1
kind: Job
metadata:
  generateName: migrate-
  annotations:
    argocd.argoproj.io/hook: PreSync
    argocd.argoproj.io/hook-delete-policy: BeforeHookCreation
spec:
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: migrate
          image: busybox:1.37
          command: ["sh", "-c", "echo migrated; sleep 2"]
`,
  'hooks/config.yaml':
    'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: migrated\ndata:\n  version: "4"\n',
  'invalid/config.yaml': 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: "unterminated\n',
};

/** A Git repository in a directory. */
export class Repository {
  readonly directory: string;
  readonly url: string;

  constructor(directory: string) {
    this.directory = directory;
    this.url = `file://${directory}`;
    rmSync(directory, { recursive: true, force: true });
    mkdirSync(directory, { recursive: true });
    this.#git('init', '--quiet', '--initial-branch=main');
    this.commit(FILES, 'Add the example applications');
    this.#git('tag', 'v1.0.0');
  }

  /** Writes files and commits them. */
  commit(files: Readonly<Record<string, string>>, message: string): string {
    for (const [name, content] of Object.entries(files)) {
      const path = join(this.directory, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
    }
    this.#git('add', '--all');
    this.#git('commit', '--quiet', '--message', message);
    return this.#git('rev-parse', 'HEAD');
  }

  #git(...args: string[]): string {
    return execFileSync(
      'git',
      ['-C', this.directory, '-c', 'user.name=Example', '-c', 'user.email=dev@example.com', ...args],
      { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } },
    ).trim();
  }
}
