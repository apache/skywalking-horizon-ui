/*
 * Licensed to the Apache Software Foundation (ASF) under one or more
 * contributor license agreements.  See the NOTICE file distributed with
 * this work for additional information regarding copyright ownership.
 * The ASF licenses this file to You under the Apache License, Version 2.0
 * (the "License"); you may not use this file except in compliance with
 * the License.  You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * Single source of truth for the RBAC verb gating each route.
 *   - 'public'      → no auth (login / logout / health).
 *   - 'auth'        → signed-in session, no verb (shell bootstrap routes).
 *   - '<verb>'      → signed-in session + that verb grant.
 *   - ['<verb>', …] → signed-in session + EVERY listed verb. A conjunction
 *                     belongs here rather than in a handler check: the hook
 *                     runs first, so a handler-side second verb is invisible
 *                     to this table and to anything derived from it.
 * The `onRoute` hook (server.ts) attaches the matching pre-handler. A
 * missing `/api/*` entry hard-throws at boot — never silently open.
 */

import type { FastifyReply, FastifyRequest, RouteOptions } from 'fastify';
import { sessionHasVerb, sessionHasVerbOnSomeLayer } from './policy.js';
import type { AuthDeps } from '../user/middleware.js';
import type { AccessDeps } from './request-access.js';
import { ROUTE_SCOPE } from './route-scope.js';
import { scopeGate } from './scope-gate.js';
import { LAYER_PAGE_VERBS, LAYER_SCOPED_VERBS } from './verbs.js';

/** Any verb that opens a layer page may fill that page's pickers. */
const LAYER_PICKER_VERBS: readonly string[] = LAYER_PAGE_VERBS;
import { requireAuth } from '../user/middleware.js';
import { isTemplateReadOnly } from '../logic/templates/sync.js';
import { logger } from '../logger.js';

export type RoutePolicy = 'public' | 'auth' | string | string[] | { anyOf: readonly string[] };

/** A config-surface write. The template routes push to OAP's ui_template store
 *  (the alarm pages ride this path too, as `horizon.alert.*` rows). In `templates.mode=readonly` the whole config surface is served
 *  from the local bundle and read-only, so these are denied at the edge
 *  regardless of the verb grant (the UI hides them too, but a direct request must
 *  still fail — the BFF is the authority). */
export function isTemplateWriteRoute(method: string, url: string): boolean {
  if (method === 'GET' || method === 'HEAD') return false;
  return (
    url.startsWith('/api/admin/templates') ||
    url.startsWith('/api/admin/overview-templates')
  );
}
export async function denyTemplateWriteWhenReadOnly(
  _req: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  if (isTemplateReadOnly()) {
    reply.code(409).send({
      error: 'read_only',
      reason: 'templates.mode=readonly — config templates are served from the local bundle and cannot be edited',
    });
  }
}

/**
 * Verb-only check. Assumes a prior pre-handler (`requireAuth`) has
 * already populated `req.session`; sends 401 if not. Several verbs are a
 * conjunction — all are required, and the first one the session lacks is the
 * one reported back.
 */
export function checkVerb(deps: AuthDeps, verb: string | readonly string[], onSomeLayer = false) {
  const has = onSomeLayer ? sessionHasVerbOnSomeLayer : sessionHasVerb;
  const required = typeof verb === 'string' ? [verb] : verb;
  return async function verbOnlyPreHandler(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const session = req.session;
    if (!session) {
      return void reply.code(401).send({ error: 'unauthenticated' });
    }
    for (const v of required) {
      if (!has(deps.config.current, session, v)) {
        return void reply.code(403).send({ error: 'permission_denied', verb: v });
      }
    }
  };
}

export function checkAnyVerb(deps: AuthDeps, verbs: readonly string[], onSomeLayer = false) {
  const has = onSomeLayer ? sessionHasVerbOnSomeLayer : sessionHasVerb;
  return async function anyVerbPreHandler(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const session = req.session;
    if (!session) return void reply.code(401).send({ error: 'unauthenticated' });
    if (verbs.some((verb) => has(deps.config.current, session, verb))) return;
    return void reply.code(403).send({ error: 'permission_denied', verb: verbs.join(' or ') });
  };
}

/** Two policy entries requiring the same thing. Conjunctions are distinct
 *  array objects per key, so identity would read equal lists as a conflict. */
function samePolicy(a: RoutePolicy, b: RoutePolicy): boolean {
  const x = Array.isArray(a) ? a : [a];
  const y = Array.isArray(b) ? b : [b];
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

/**
 * Keyed by `${METHOD} ${url}` (url as registered, with `:param` placeholders).
 * Grouped by the lowest built-in role that can reach each route:
 * viewer ⊂ maintainer ⊂ operator ⊂ admin.
 */
export const ROUTE_POLICY: Record<string, RoutePolicy> = {
  // ── Public — no auth ──
  'POST /api/auth/login':                          'public',
  'POST /api/auth/logout':                         'public',
  'GET /api/health':                               'public',
  // The OAuth authorization server. Public by protocol: discovery and dynamic
  // registration are unauthenticated by spec, /authorize sends the operator to
  // the login page itself, and /token authenticates by presenting a code or a
  // refresh token rather than a session. The two consent routes are NOT public
  // — they are what proves who is granting the access.
  'GET /.well-known/oauth-protected-resource':         'public',
  'GET /.well-known/oauth-protected-resource/api/mcp': 'public',
  'GET /.well-known/oauth-authorization-server':       'public',
  'POST /api/oauth/register':                      'public',
  'GET /api/oauth/authorize':                      'public',
  'POST /api/oauth/token':                         'public',
  'GET /api/oauth/consent':                        'auth',
  'POST /api/oauth/consent':                       'auth',
  'GET /api/auth/health':                          'public',
  // Single sign-on. Public for the same reason the password login is: these
  // are how someone becomes authenticated, so requiring authentication would
  // be circular. /providers lists only ids and labels — no secret, and the
  // login page must render the buttons before anyone is signed in.
  'GET /api/auth/oidc/providers':                  'public',
  'GET /api/auth/oidc/start':                      'public',
  'GET /api/auth/oidc/callback':                   'public',

  // ── Authenticated — any signed-in user (shell bootstrap) ──
  'GET /api/auth/me':                              'auth',
  'GET /api/oap/info':                             'auth',
  'GET /api/menu':                                 'auth',
  'GET /api/preflight':                            'auth',
  'GET /api/configs/bundle':                       'auth',
  // Org-wide settings (theme / global time window / default alarm page) every
  // signed-in user needs to render the shell. The full template rows stay on
  // the admin sync-status route below; this one serves only these three
  // effective values, so no custom role needs `overview:read` to boot.
  'GET /api/configs/settings':                     'auth',

  // ── Viewer — read-only data catalog ──
  'GET /api/alarms':                               'alarms:read',
  'GET /api/alarms/count':                         'alarms:read',
  'GET /api/alarms/services':                      'alarms:read',
  'GET /api/alarms/pages':                         'alarms:read',

  'POST /api/layer/:key/traces':                   'traces:read',
  'GET /api/trace/:traceId':                       'traces:read',
  'GET /api/trace-tags/keys':                      'traces:read',
  'GET /api/trace-tags/values':                    'traces:read',
  'GET /api/zipkin/services':                      'traces:read',
  'GET /api/zipkin/spans':                         'traces:read',
  'GET /api/zipkin/remote-services':               'traces:read',
  'GET /api/zipkin/traces':                        'traces:read',
  'GET /api/zipkin/trace/:traceId':                'traces:read',
  'GET /api/zipkin/autocomplete/keys':             'traces:read',
  'GET /api/zipkin/autocomplete/values':           'traces:read',
  'GET /api/traceql/sources':                      'traces:read',
  'GET /api/traceql/:ds/search':                   'traces:read',
  'GET /api/traceql/:ds/trace/:traceId':           'traces:read',
  'GET /api/traceql/:ds/tags':                     'traces:read',
  'GET /api/traceql/:ds/tag-values':               'traces:read',

  'POST /api/layer/:key/logs':                     'logs:read',
  'POST /api/layer/:key/logs/facets':              'logs:read',
  'GET /api/trace/:traceId/logs':                  'logs:read',
  'POST /api/layer/:key/evaluation-records':       'logs:read',
  'POST /api/layer/:key/evaluation-records/facets':'logs:read',
  'GET /api/log-tags/keys':                        'logs:read',
  'GET /api/log-tags/values':                      'logs:read',
  'GET /api/layer/:key/pod-logs/containers':       'logs:read',
  'POST /api/layer/:key/pod-logs':                 'logs:read',
  'POST /api/layer/:key/pod-logs/follow':          'logs:read',

  'POST /api/layer/:key/browser-errors':           'browser-errors:read',
  'GET /api/browser-errors/source-maps':           'browser-errors:read',
  'POST /api/browser-errors/resolve':              'browser-errors:read',

  'POST /api/events':                              'events:read',

  'POST /api/layer/:key/ai-conversations':         'ai-conversation:read',
  'GET /api/ai-conversation/:conversation/view':   'ai-conversation:read',
  'GET /api/ai-conversation/:conversation/files':  'ai-conversation:read',

  'POST /api/explore/query':                       'inspect:read',

  'GET /api/layer/:key/topology':                  'topology:read',
  'GET /api/layer/:key/instance-topology':         'topology:read',
  'GET /api/layer/:key/deployment':                'topology:read',
  'GET /api/layer/:key/endpoint-dependency':       'topology:read',
  'GET /api/layer/:key/service-hierarchy':         'topology:read',

  'POST /api/layer/:key/dashboard':                'metrics:read',
  // Running one expression to see what it returns is a metrics read, not a
  // platform-internals action — deliberately NOT `inspect:read`, so a
  // dashboard author can test their own MQE.
  'POST /api/mqe/exec':                            'metrics:read',
  'GET /api/layer/:key/dashboard/config':          'metrics:read',
  'POST /api/layer/:key/landing':                  'metrics:read',
  // The instance and endpoint pickers sit on every layer tab, like the
  // service picker, and narrow the Alarms page too; the grant still decides
  // whose instances they list.
  'GET /api/layer/:key/instances':                 { anyOf: [...LAYER_PICKER_VERBS, 'alarms:read'] },
  'GET /api/layer/:key/endpoints':                 { anyOf: [...LAYER_PICKER_VERBS, 'alarms:read'] },
  // Every layer tab picks a service here, so any verb that opens a layer page
  // may list its services; which services is the caller's grant.
  'GET /api/layer/:key/services':                  { anyOf: LAYER_PICKER_VERBS },
  'GET /api/evaluation-record/caller-services':   'logs:read',

  // Profiling reads — task-creation is operator (profile:enable) below.
  'GET /api/layer/:key/profile/tasks':             'profile:read',
  'GET /api/profile/tasks/:taskId/segments':       'profile:read',
  'GET /api/profile/tasks/:taskId/logs':           'profile:read',
  'POST /api/layer/:key/profile/tasks/:taskId/analyze':                     'profile:read',
  'GET /api/layer/:key/async/tasks':               'profile:read',
  'GET /api/async/tasks/:taskId/progress':         'profile:read',
  'POST /api/async/analyze':                       'profile:read',
  'GET /api/layer/:key/pprof/tasks':               'profile:read',
  'GET /api/pprof/tasks/:taskId/progress':         'profile:read',
  'POST /api/pprof/analyze':                       'profile:read',
  'GET /api/layer/:key/ebpf/tasks':                'profile:read',
  'GET /api/layer/:key/ebpf/tasks/:taskId/schedules': 'profile:read',
  'POST /api/layer/:key/ebpf/tasks/:taskId/analyze':                        'profile:read',
  'GET /api/layer/:key/ebpf/network/tasks':        'profile:read',
  'GET /api/ebpf/network/tasks':                   'profile:read',
  'GET /api/ebpf/network/topology':                'profile:read',
  'GET /api/ebpf/network/processes':               'profile:read',
  'POST /api/layer/:key/ebpf/network/process-relation-metrics': 'profile:read',
  // Continuous-profiling policies are profiling CONFIG: reading which rules are
  // armed is a profiling read; arming them creates tasks (automatically, later),
  // so the write sits with task creation on `profile:enable` below.
  'GET /api/continuous-profiling/policies':        'profile:read',
  'GET /api/continuous-profiling/instances':       'profile:read',
  'GET /api/continuous-profiling/policy-summary': 'profile:read',

  'GET /api/overview/dashboards':                  'overview:read',
  'GET /api/overview/dashboards/:id':              'overview:read',
  // Serves rows of EVERY kind, so one verb cannot gate it: policy is 'auth'
  // and the handler filters the reply to the kinds the caller can read.
  'GET /api/admin/templates/sync-status':          'auth',
  'GET /api/admin/templates/:name/i18n/:locale':   'translation:read',

  'GET /api/infra-3d/config':                      'infra-3d:read',
  'POST /api/infra-3d/metrics':                    'infra-3d:read',

  // AI assistant. The config probe is readable by any signed-in user so the
  // launcher shows for everyone (discoverable) and the panel reflects whether a
  // model is configured; `ai:read` is enforced on the CHAT request itself — a
  // user without it still sees the launcher, but their send is rejected (403).
  // Each of the agent's data tools ALSO checks its own read verb, so the agent
  // inherits the caller's scopes.
  'GET /api/ai/config':                            'auth',
  'POST /api/ai/chat':                             'ai:read',

  // MCP. One verb on the endpoint, then the SAME per-tool read verbs the chat
  // agent goes through — an external agent is a client of this user's account,
  // not a new principal, so it can never read what its operator cannot.
  'POST /api/mcp':                                 'mcp:read',
  // The session-bearing transport's two other methods. Answered 405 with a
  // fixed JSON-RPC error and no lookup of any kind, so they are 'public': the
  // reply is the same for every caller, and demanding a credential before
  // saying "wrong method" would only make a misconfigured client report an auth
  // failure instead of the method mismatch it actually has.
  'GET /api/mcp':                                  'public',
  'DELETE /api/mcp':                               'public',

  // ── Maintainer — platform-monitoring reads ──
  'GET /api/cluster/state':                        'cluster:read',
  'GET /api/inspect/metrics':                      'inspect:read',
  'GET /api/inspect/catalog':                      'inspect:read',
  'GET /api/inspect/server-time':                  'inspect:read',
  'POST /api/inspect/exec':                        'inspect:read',
  'GET /api/inspect/entities':                     'inspect:read',
  'POST /api/inspect/values':                      'inspect:read',
  'GET /api/oap/ttl':                              'ttl:read',
  'GET /api/oap/config':                           'config:read',

  // ── Operator — config / dashboard / rule / diagnostics writes ──

  'GET /api/admin/layer-templates':                'layer-template:read',

  // Overview-template editor + OAP UI-template sync.
  'GET /api/admin/overview-templates':             'overview-template:read',
  'GET /api/admin/overview-templates/:id':         'overview-template:read',
  'POST /api/admin/templates/save-translation':    'translation:write',
  'POST /api/admin/templates/delete-translation':  'translation:write',
  // `resync` re-lists OAP and mutates nothing — a refresh button on all six
  // setup pages. Gated 'auth'; the handler requires SOME template read verb.
  'POST /api/admin/templates/resync':              'auth',
  // The rest address a row (or every row), so the verb follows the row's KIND
  // and is enforced in the handler — see rbac/template-verbs.ts.
  'POST /api/admin/templates/disable':             'auth',
  'POST /api/admin/templates/enable':              'auth',
  'POST /api/admin/templates/:name/push-bundled':  'auth',
  'POST /api/admin/templates/sync-all':            'auth',
  'POST /api/admin/templates/save':                'auth',
  // A dry run of `save` for Import; verb by the row's kind, in the handler.
  'POST /api/admin/templates/validate':            'auth',

  'GET /api/rule':                                 'rule:read',
  'GET /api/rule/status':                          'rule:read',
  'GET /api/oal/files':                            'rule:read',
  'GET /api/oal/files/:name':                      'rule:read',
  'GET /api/oal/rules':                            'rule:read',
  'GET /api/oal/rules/:source':                    'rule:read',
  'GET /api/tal/files':                            'rule:read',
  'GET /api/tal/files/:name':                      'rule:read',
  'GET /api/catalog/list':                         'rule:read',
  'GET /api/catalog/bundled':                      'rule:read',
  'GET /api/admin/audit':                          'audit:read',
  'GET /api/admin/audit/stat':                     'audit:read',
  'GET /api/admin/audit/status':                   'audit:read',
  // Token usage answers the same operator question from the other side, and
  // holds credential identifiers — same verb, and the same wildcard exemption.
  'GET /api/admin/token-usage':                    'audit:read',

  'POST /api/rule':                                'rule:write',
  'POST /api/rule/inactivate':                     'rule:write',
  'POST /api/rule/delete':                         'rule:delete',
  // Exporting rules is a READ — anything stricter here 403s a `rule:read` role
  // from a button the DSL page renders as enabled, since this hook decides
  // before the handler the page and the docs are written against.
  'GET /api/dump':                                 'rule:read',
  'GET /api/dump/:catalog':                        'rule:read',

  // The live debugger is the whole of `live-debug:*`: watching a capture is
  // `live-debug:read`, running one is `live-debug:write`. No rule verb is
  // involved — a capture installs a debug hook, it does not edit a rule.
  'GET /api/debug/session/:id':                    'live-debug:read',
  'GET /api/debug/sessions':                       'live-debug:read',
  'GET /api/debug/status':                         'live-debug:read',
  'POST /api/debug/session':                       'live-debug:write',
  'POST /api/debug/session/:id/stop':              'live-debug:write',
  // OTLP pairing debugging watches a backend task, not a rule's run, and is gated like the live debugger.
  'GET /api/otlp-pairing/pairings':                'live-debug:read',
  'POST /api/otlp-pairing/start':                  'live-debug:write',
  'POST /api/otlp-pairing/stop':                   'live-debug:write',

  'GET /api/admin/alarm-rules':                    'alarm-rule:read',
  'GET /api/admin/alarm-rules/:id':                'alarm-rule:read',
  'GET /api/admin/alarm-rules/:id/context':        'alarm-rule:read',

  'POST /api/layer/:key/profile/tasks':            'profile:enable',
  'POST /api/layer/:key/async/tasks':              'profile:enable',
  'POST /api/layer/:key/pprof/tasks':              'profile:enable',
  'POST /api/layer/:key/ebpf/tasks':               'profile:enable',
  'POST /api/layer/:key/ebpf/network/tasks':       'profile:enable',
  'POST /api/ebpf/network/tasks':                  'profile:enable',
  'POST /api/ebpf/network/tasks/:taskId/keep-alive': 'profile:enable',
  'POST /api/continuous-profiling/policies':        'profile:enable',

  'POST /api/browser-errors/source-maps':          'source-map:write',
  'DELETE /api/browser-errors/source-maps/:id':    'source-map:write',

  // ── Admin — auth + user administration ──
  'GET /api/admin/auth-status':                    'auth:read',
  'POST /api/admin/auth-status/probe':             'auth:read',
  'GET /api/admin/users':                          'user:read',
};

/**
 * Hook to attach to Fastify via `app.addHook('onRoute', ...)`. Inspects
 * each route as it is registered, looks up the policy, and appends the
 * appropriate pre-handler.
 *
 * Existing routes that already declare their own `requireAuth`
 * pre-handler keep it; we only append the verb check on top — the
 * double-auth call is O(1) and the cost is negligible compared with
 * the upstream OAP fetch most handlers perform.
 */
/** The verbs a policy names; empty for 'public' / 'auth'. */
function policyVerbs(p: RoutePolicy): string[] {
  if (p === 'public' || p === 'auth') return [];
  if (typeof p === 'string') return [p];
  if (Array.isArray(p)) return [...p];
  return [...(p as { anyOf: readonly string[] }).anyOf];
}

export interface RouteAuthDeps extends AuthDeps {
  /** Resolves which layers and services a caller may read. Absent only in
   *  unit tests that exercise verb gating alone; then no scope is checked. */
  access?: AccessDeps;
}

export function makeRouteAuthHook(deps: RouteAuthDeps) {
  return function onRoute(route: RouteOptions): void {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    // A route can be registered for multiple methods; if any one needs
    // a different policy than the others, that's a misconfiguration.
    // We honor the first policy found and warn otherwise.
    let chosen: RoutePolicy | null = null;
    let chosenKey: string | null = null;
    for (const m of methods) {
      const M = String(m).toUpperCase();
      const key = `${M} ${route.url}`;
      // Fastify auto-registers HEAD for every GET (RFC-correct: HEAD
      // returns the same data with no body). Same data → same RBAC, so
      // fall back to the GET sibling's policy when HEAD isn't enumerated
      // explicitly. The policy table only carries GET entries.
      const p = ROUTE_POLICY[key] ?? (M === 'HEAD' ? ROUTE_POLICY[`GET ${route.url}`] : undefined);
      if (p === undefined) continue;
      if (chosen !== null && !samePolicy(chosen, p)) {
        logger.warn(
          { url: route.url, methods, conflicting: [chosenKey, key] },
          'rbac: route registered for multiple methods with divergent policies; using the first',
        );
        break;
      }
      chosen = p;
      chosenKey = key;
    }
    if (chosen === null) {
      // Don't gate Fastify's catch-all SPA fallback or any non-API route.
      if (route.url === '*' || route.url.startsWith('/metrics')) return;
      // For `/api/*` routes a missing policy entry is a hard error —
      // silently defaulting to auth-only is how unintended write
      // endpoints (create-task, log-facets, etc.) end up reachable by
      // any logged-in viewer. Fail loudly at registration time so the
      // gap surfaces in CI / first boot, not at exploit time.
      if (route.url.startsWith('/api/')) {
        const msg = `rbac: route ${String(methods)} ${route.url} has no entry in ROUTE_POLICY; add one in apps/bff/src/rbac/route-policy.ts`;
        logger.error({ method: methods, url: route.url }, msg);
        throw new Error(msg);
      }
      // Everything else (SPA static — `/`, `/login`, `/assets/*`, etc.,
      // registered by @fastify/static) is inherently public: the served
      // bundle is harmless, and the protected APIs it calls all have
      // their own ROUTE_POLICY entries enforced above. Gating these
      // routes on 'auth' breaks the login page (the browser can't load
      // /login before the user has a session).
      return;
    }
    if (chosen === 'public') return;

    const existing = Array.isArray(route.preHandler)
      ? [...route.preHandler]
      : route.preHandler
        ? [route.preHandler]
        : [];

    // Only prepend auth if no requireAuth-style pre-handler is already
    // there. We detect by name; the function is named `authPreHandler`.
    const hasAuth = existing.some((h) =>
      typeof h === 'function' && h.name === 'authPreHandler',
    );

    const verbs = policyVerbs(chosen);
    const scopeKey = chosenKey ?? '';
    const scope = ROUTE_SCOPE[scopeKey] ?? ROUTE_SCOPE[scopeKey.replace(/^HEAD /, 'GET ')];
    if (!scope && route.url.startsWith('/api/') && verbs.some((v) => LAYER_SCOPED_VERBS.has(v))) {
      const msg = `rbac: route ${String(methods)} ${route.url} reads per-service data but has no entry in ROUTE_SCOPE; add one in apps/bff/src/rbac/route-scope.ts`;
      logger.error({ method: methods, url: route.url }, msg);
      throw new Error(msg);
    }

    const newHandlers = [];
    if (!hasAuth) newHandlers.push(requireAuth(deps));
    if (chosen !== 'auth') {
      if (typeof chosen === 'object' && !Array.isArray(chosen) && 'anyOf' in chosen) {
        newHandlers.push(checkAnyVerb(deps, chosen.anyOf, scope !== undefined));
      } else {
        newHandlers.push(checkVerb(deps, chosen as string | readonly string[], scope !== undefined));
      }
    }
    if (scope) newHandlers.push(scopeGate(deps.config, deps.access, scope, verbs));
    // readonly-mode backstop on the config-template write routes.
    if (methods.some((m) => isTemplateWriteRoute(String(m).toUpperCase(), route.url))) {
      newHandlers.push(denyTemplateWriteWhenReadOnly);
    }

    route.preHandler = [...existing, ...newHandlers];
  };
}
