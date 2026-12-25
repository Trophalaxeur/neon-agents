// The repositories Neon works in: those the operator declares, those it created for a request, and the front desk.
import { projectSchema, type ControlConfig, type FrontDesk, type Project } from './config.js';
import type { State } from './state.js';

/** The front desk, for what reads and writes the issues of any repository. It holds no code: no contract is read there. */
function deskOf({ owner, name, id, actorIds }: FrontDesk, research: boolean): Project {
  return projectSchema.parse({ owner, name, id, actorIds, baseRef: 'main', policySha: '0'.repeat(40), publish: true, research });
}

/** What Neon created may use the web research of this Neon, whatever it was at their birth; a declared project says so itself. */
export function projectsOf(cfg: ControlConfig, state: State): Project[] {
  const declared = new Set(cfg.projects.map(({ id }) => id));
  return [...cfg.projects, ...state.listProjects().map(({ project }) => ({ ...projectSchema.parse(project), research: cfg.research !== undefined })).filter(({ id }) => !declared.has(id))];
}

/** The same with the front desk first. */
export function repositoriesOf(cfg: ControlConfig, state: State): Project[] {
  return [...(cfg.frontDesk ? [deskOf(cfg.frontDesk, cfg.research !== undefined)] : []), ...projectsOf(cfg, state)];
}
