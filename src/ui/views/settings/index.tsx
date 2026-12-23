/** The settings of Argo CD: an overview and its sections. */
import { Fragment } from 'preact';
import type { VersionMessage } from '../../../rpc/messages.ts';
import { linkTo, session } from '../../browser.tsx';
import { useStore, useTitle } from '../../hooks.tsx';
import type { SettingsSection } from '../../lib/routes.ts';
import { Link } from '../../parts/controls.tsx';
import { Icon, type IconName } from '../../parts/icon.tsx';
import { AccountsSection, AccountView } from './accounts.tsx';
import { AppearanceSection } from './appearance.tsx';
import { CertificatesSection } from './certificates.tsx';
import { ClustersSection, ClusterView } from './clusters.tsx';
import { KeysSection } from './keys.tsx';
import { ProjectView } from './project.tsx';
import { ProjectsSection } from './projects.tsx';
import { RepositoriesSection } from './repositories.tsx';

const SECTIONS: readonly { section: SettingsSection; label: string; text: string; icon: IconName }[] = [
  {
    section: 'projects',
    label: 'Projects',
    text: 'What applications may deploy, from where and to where. Roles, tokens and sync windows.',
    icon: 'project',
  },
  {
    section: 'repos',
    label: 'Repositories',
    text: 'Git, Helm and OCI repositories, and the credentials for them.',
    icon: 'repository',
  },
  {
    section: 'clusters',
    label: 'Clusters',
    text: 'The Kubernetes clusters that applications are deployed to.',
    icon: 'cluster',
  },
  {
    section: 'certs',
    label: 'Certificates and known hosts',
    text: 'How the servers of repositories prove who they are.',
    icon: 'certificate',
  },
  {
    section: 'gpgkeys',
    label: 'GnuPG keys',
    text: 'Public keys that verify the signatures of commits.',
    icon: 'key',
  },
  {
    section: 'accounts',
    label: 'Accounts',
    text: 'Local users and their tokens.',
    icon: 'user',
  },
  {
    section: 'appearance',
    label: 'Appearance',
    text: 'Theme and other choices for this browser.',
    icon: 'palette',
  },
];

export function SettingsView({
  section,
  item,
}: {
  section: SettingsSection | undefined;
  item: string | undefined;
}) {
  switch (section) {
    case undefined:
      return <Overview />;
    case 'projects':
      return item === undefined ? <ProjectsSection /> : <ProjectView key={item} name={item} />;
    case 'repos':
      return <RepositoriesSection />;
    case 'clusters':
      return item === undefined ? <ClustersSection /> : <ClusterView key={item} server={item} />;
    case 'certs':
      return <CertificatesSection />;
    case 'gpgkeys':
      return <KeysSection />;
    case 'accounts':
      return item === undefined ? <AccountsSection /> : <AccountView key={item} name={item} />;
    case 'appearance':
      return <AppearanceSection />;
  }
}

function Overview() {
  useTitle('Settings');
  const version = useStore(session)?.version;
  return (
    <>
      <header class="view-header">
        <h1 tabIndex={-1}>Settings</h1>
      </header>
      <ul class="sections">
        {SECTIONS.map(({ section, label, text, icon }) => (
          <li key={section}>
            <Link to={linkTo({ view: 'settings', section, item: undefined })} class="card section-link">
              <Icon name={icon} size={20} />
              <span>
                <strong>{label}</strong>
                <span class="muted">{text}</span>
              </span>
            </Link>
          </li>
        ))}
      </ul>
      {version && <About version={version} />}
    </>
  );
}

function About({ version }: { version: VersionMessage }) {
  const facts = [
    ['Argo CD', version.Version],
    ['Built', version.BuildDate],
    ['Commit', version.GitCommit],
    ['Kustomize', version.KustomizeVersion],
    ['Helm', version.HelmVersion],
    ['Kubernetes client', version.KubectlVersion],
    ['Jsonnet', version.JsonnetVersion],
    ['Platform', version.Platform],
  ].filter(([, value]) => value);
  return (
    <section class="card" aria-labelledby="about">
      <h2 id="about">This server</h2>
      <dl class="facts">
        {facts.map(([label, value]) => (
          <Fragment key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </Fragment>
        ))}
      </dl>
    </section>
  );
}
