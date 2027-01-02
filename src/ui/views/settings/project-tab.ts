import type { AppProject, AppProjectSpec } from '../../../api/types.ts';
import { setParameters } from '../../browser.tsx';

/** What the tabs need to show and change a project. */
export interface ProjectProps {
  readonly project: AppProject;
  readonly canEdit: boolean;
  /** Changes the newest version of the project and shows the result. */
  readonly update: (change: (spec: AppProjectSpec) => AppProjectSpec) => Promise<void>;
}

/** Opens a part of a project with the address, so that it can be linked. */
export const openTabItem = (name: string, value: string | undefined): void =>
  setParameters({ [name]: value });
