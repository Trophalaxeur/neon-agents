// Model routing: every agent step runs on an explicit {provider, model, effort} chosen by rules, never by the
// model itself. Order: role default → project override → escalation on task facts → operator defaults for
// what is still unset → operator allowlist. The rule chain is recorded with the step (`route.selected`).
import type { ControlConfig, RouteOverride } from './config.js';
import type { Role } from './roles.js';
import type { Provider } from './state.js';

export interface RouteFacts {
  /** Earlier attempts of this step that ended in a retryable failure or a red check. */
  retries: number;
  size?: 'S' | 'M' | 'L';
  /** The proportionality review asked for a smaller plan or change. */
  simplify?: boolean;
}

export interface Route {
  provider: Provider;
  model?: string;
  effort?: string;
  /** How the route was chosen, e.g. `role-default+escalation:retry`. */
  rule: string;
}

type Operator = Pick<ControlConfig, 'models' | 'allowedModels'>;

function applies(when: string, facts: RouteFacts): boolean {
  if (when === 'retry') return facts.retries > 0;
  if (when === 'size-l') return facts.size === 'L';
  return when === 'simplify' && facts.simplify === true;
}

export function selectRoute(role: Role, facts: RouteFacts, operator: Operator, project?: RouteOverride): Route {
  const { default: base, escalation } = role.header.model;
  let route: Route = { provider: base.provider, model: base.model, effort: base.effort, rule: 'role-default' };
  if (project && Object.keys(project).length) {
    const provider = project.provider ?? route.provider;
    route = {
      provider,
      model: project.model ?? (provider === route.provider ? route.model : undefined),
      effort: project.effort ?? (provider === route.provider ? route.effort : undefined),
      rule: 'project-override',
    };
  }
  for (const step of escalation) {
    if (!applies(step.when, facts)) continue;
    route = { ...route, model: step.model ?? route.model, effort: step.effort ?? route.effort, rule: route.rule + '+escalation:' + step.when };
  }
  const defaults = operator.models?.[route.provider];
  if (!route.model && defaults?.model) route = { ...route, model: defaults.model, rule: route.rule + '+operator-model' };
  if (!route.effort && defaults && 'effort' in defaults && defaults.effort) {
    route = { ...route, effort: defaults.effort, rule: route.rule + '+operator-effort' };
  }
  const allowed = operator.allowedModels?.[route.provider];
  if (route.model && allowed && !allowed.includes(route.model)) {
    const fallback = defaults?.model && allowed.includes(defaults.model) ? defaults.model : undefined;
    route = { ...route, model: fallback, rule: route.rule + '+operator-allowlist' };
  }
  // Claude Code takes a model, not a reasoning effort.
  if (route.provider === 'claude') route = { ...route, effort: undefined };
  return route;
}
