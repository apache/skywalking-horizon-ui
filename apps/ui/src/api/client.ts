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
 * BFF client façade. `BffClient` owns the fetch/error plumbing
 * (`request`, `BffApiError`, 401 hook) and exposes one sub-client per
 * API scope. Call sites use the dot-namespaced shape:
 *
 *   bff.session.login(...)
 *   bff.menu.get()
 *   bff.layer.dashboard(layerKey, body)
 *   bff.dsl.getRule({ catalog, name })
 *   bff.alarms.list(query)
 *
 * Sub-clients live in `./scopes/*` and share this instance via
 * constructor injection. Add a new scope by creating a class in
 * `scopes/`, instantiating it in the property block below, and
 * re-exporting its public types from here so callers don't need to
 * reach into `scopes/*` for type imports.
 */

import type {
  DashboardWidget,
  DslDebuggingStatus,
  EndpointDependencyConfig,
  LocalState,
  MetricRow,
  ProcessTopologyConfig,
  RuleStatus,
  DeploymentConfig,
  TopologyConfig,
  TracesConfig,
  LogConfig,
  Catalog,
  InstanceAttributePredicate,
} from '@skywalking-horizon-ui/api-client';

import { pushEvent } from '@/controls/eventLog';
import { COLD_STAGE_HEADER, readColdStageHeader } from '@/controls/coldStage';
import { currentLocale } from '@/i18n';
import { describeRefusal, permissionDeniedOf, permissionDeniedText } from './permissionDenied';
import { SessionApi } from './scopes/session';
import { OAuthApi } from './scopes/oauth';
import { OidcApi } from './scopes/oidc';

/** Header the BFF reads to localize template responses. UI sends this
 *  on every request; the BFF falls back to Accept-Language only when
 *  it's absent (pre-bootstrap / non-SPA callers). */
const LOCALE_HEADER = 'X-Horizon-Locale';

/** Deploy-base prefix for every API call. Pulled from Vite's
 *  `BASE_URL` so the same build artifact works whether served at
 *  `/` (default), `/horizon/` (behind a gateway), or any other
 *  sub-path. Mirrors the router's `createWebHistory(BASE_URL)`
 *  behavior — both must use the same prefix or the SPA navigates
 *  to working URLs but its data calls 404. */
/** Exported because a full-page navigation cannot go through this client — the
 *  SSO start URL is an href the browser follows, not a fetch. */
export const API_BASE = import.meta.env.BASE_URL.replace(/\/$/, '');
/** Prepend the deploy base to a path that starts with `/`. Exported
 *  so the direct-fetch paths (configs.bundle's 304 detection, dsl's
 *  text/plain responses) can apply the same prefix as the central
 *  `BffClient.request` path. */
export function withBase(path: string): string {
  return API_BASE + path;
}
import { MenuApi } from './scopes/menu';
import { OverviewApi } from './scopes/overview';
import { LayerApi } from './scopes/layer';
import { TraceApi } from './scopes/trace';
import { ZipkinApi } from './scopes/zipkin';
import { TraceQLApi } from './scopes/traceql';
import { LogApi } from './scopes/log';
import { EvaluationRecordApi } from './scopes/evaluation-record';
import { BrowserErrorsApi } from './scopes/browser-errors';
import { AiConversationApi } from './scopes/ai-conversation';
import { EventsApi } from './scopes/events';
import { ProfileApi } from './scopes/profile';
import { EbpfApi } from './scopes/ebpf';
import { NetworkProfileApi } from './scopes/network-profile';
import { ContinuousProfilingApi } from './scopes/continuous-profiling';
import { AsyncProfileApi } from './scopes/async-profile';
import { PprofApi } from './scopes/pprof';
import { DslApi } from './scopes/dsl';
import { LiveDebugApi } from './scopes/live-debug';
import { OtlpPairingApi } from './scopes/otlp-pairing';
import { InspectApi } from './scopes/inspect';
import { MqeApi } from './scopes/mqe';
import { ExploreApi } from './scopes/explore';
import { OapOpsApi } from './scopes/oap-ops';
import { AlarmsApi } from './scopes/alarms';
import { Infra3dApi } from './scopes/infra-3d';
import { LayerTemplatesApi } from './scopes/layer-template';
import { ConfigsApi } from './scopes/configs';
import { AdminAuditApi } from './scopes/admin-audit';
import { AdminAuthApi } from './scopes/admin-auth';
import { AdminUsersApi } from './scopes/admin-users';
import { TemplateSyncApi } from './scopes/template-sync';
import { AiApi } from './scopes/ai';
import type { AlarmOwner } from '@skywalking-horizon-ui/api-client';
export type { AiConfigResponse } from './scopes/ai';
export type {
  AiConversationRow,
  AiConversationsQueryRequest,
  AiConversationsResponse,
} from '@skywalking-horizon-ui/api-client';
export type { ConsentRequest } from './scopes/oauth';
export type { SsoProvider } from './scopes/oidc';

// ── Wire types re-exported from @skywalking-horizon-ui/api-client ────
// Re-exported so consumers can import everything from this module.
export type {
  MenuResponse,
  LayerDef,
  InstanceListConfig,
  LayerCaps,
  LayerSlots,
  OapInfo,
  RecordsTTL,
  MetricsTTL,
  OapTtlResponse,
  OapConfigEntry,
  OapConfigResponse,
  LayerConfig,
  LandingConfig,
  LandingColumn,
  LandingResponse,
  LandingServiceRow,
  DashboardConfig,
  DashboardResponse,
  DashboardWidget,
  DashboardWidgetResult,
  TopologyMetricDef,
  TopologyConfig,
  InstanceTopologyConfig,
  EndpointDependencyConfig,
  TopologyNode,
  TopologyCall,
  TopologyResponse,
  InstanceTopologyNode,
  InstanceTopologyCall,
  InstanceTopologyResponse,
  DeploymentMetricDef,
  ClusterByRule,
  NodeRoleConfig,
  RolePairMetrics,
  DeploymentConfig,
  DeploymentNode,
  DeploymentCall,
  DeploymentResponse,
  EndpointDependencyNode,
  EndpointDependencyCall,
  EndpointDependencyResponse,
  TraceSource,
  TracesConfig,
  TraceKeyValue,
  TraceLogEntry,
  TraceAttachedEvent,
  TraceRef,
  NativeSpan,
  TraceListRow,
  NativeTraceListRow,
  NativeTraceListResponse,
  NativeTraceDetailResponse,
  TraceQueryOrder,
  TraceQueryState,
  ZipkinEndpoint,
  ZipkinAnnotation,
  ZipkinKind,
  ZipkinSpan,
  ZipkinTraceListRow,
  ZipkinTraceListResponse,
  ZipkinTraceDetailResponse,
  TraceListResponse,
  TraceDetailResponse,
  LogKeyValue,
  LogRow,
  LogTagFilter,
  LogQueryRequest,
  LogsResponse,
  LogFacetsResponse,
  EvaluationRecordFacetsResponse,
  EvaluationRecordRow,
  EvaluationRecordsResponse,
  BrowserErrorCategory,
  BrowserErrorRow,
  BrowserErrorsQueryRequest,
  BrowserErrorsResponse,
  SourceMapDescriptor,
  SourceMapUsage,
  SourceMapListResponse,
  SourceMapUploadResponse,
  ResolveRequest,
  ResolvedFrame,
  ResolveResponse,
  EventType,
  EventOrder,
  EventSource,
  EventRow,
  EventsQueryRequest,
  EventsResponse,
  ProfileTask,
  ProfileTaskLog,
  ProfileTaskListResponse,
  ProfileTaskLogsResponse,
  ProfileSpan,
  ProfileSpanRef,
  ProfileSpanTag,
  ProfileSpanLog,
  ProfileSpanLogData,
  ProfileSegment,
  ProfileSegmentsResponse,
  ProfileAnalyzationElement,
  ProfileAnalyzationTree,
  ProfileAnalyzationResponse,
  ProfileTimeRange,
  ProfileAnalyzeQuery,
  ProfileTaskCreationRequest,
  ProfileTaskCreationResponse,
  EBPFTargetType,
  EBPFTriggerType,
  EBPFAggregateType,
  EBPFTask,
  EBPFProcess,
  EBPFSchedule,
  EBPFStackElement,
  EBPFAnalysisTree,
  EBPFTaskCreationRequest,
  EBPFTaskCreationResult,
  EBPFTaskListResponse,
  EBPFSchedulesResponse,
  EBPFAnalyzeRequest,
  EBPFAnalyzeResponse,
  EBPFTaskCreationResponse,
  ProcessNode,
  ProcessCall,
  ProcessTopologyResponse,
  ProcessRelationEndpointRef,
  ProcessRelationMetric,
  ProcessRelationMetricsResponse,
  NetworkProcess,
  NetworkProcessesResponse,
  NetworkProfilingSampling,
  NetworkProfilingCreateRequest,
  NetworkProfilingCreateResponse,
  NetworkProfilingKeepAliveResponse,
  AsyncProfilingEvent,
  AsyncJFREventType,
  AsyncProfilingTask,
  AsyncProfilingProgressLog,
  AsyncProfilingProgress,
  AsyncProfilingStackElement,
  AsyncProfilingTree,
  AsyncProfilingTaskCreationRequest,
  AsyncProfilingTaskListResponse,
  AsyncProfilingProgressResponse,
  AsyncProfilingAnalyzeResponse,
  AsyncProfilingTaskCreationResponse,
  PprofTask,
  PprofProgress,
  PprofStackElement,
  PprofTree,
  PprofTaskCreationRequest,
  PprofTaskListResponse,
  PprofProgressResponse,
  PprofAnalyzeResponse,
  PprofTaskCreationResponse,
  ExploreKind,
  ExploreTraceSource,
  ExploreLogSource,
  ExploreEntity,
  ExploreWindow,
  ExploreRequest,
  ExploreResolved,
  ExploreResponse,
} from '@skywalking-horizon-ui/api-client';

/** Query shape for `/api/zipkin/traces`. Mirrors the Zipkin v2 REST
 *  params; all optional, `endTs` defaults to now and `lookback` to 30
 *  min (ms) server-side. */
export interface ZipkinTraceQuery {
  serviceName?: string;
  remoteServiceName?: string;
  spanName?: string;
  annotationQuery?: string;
  /** microseconds */
  minDuration?: number;
  /** microseconds */
  maxDuration?: number;
  /** ms since epoch */
  endTs?: number;
  /** ms */
  lookback?: number;
  limit?: number;
  /** A lookup by trace id. The other conditions are ignored; `endTs` and
   *  `lookback` bound it only when both are sent, with no server default. */
  traceIds?: string[];
}

export interface MeResponse {
  username: string;
  /** What the directory or identity provider calls this person. Display only —
   *  `username` remains the identity every permission check and audit entry
   *  uses, and is what the tooltip still shows. */
  displayName?: string;
  /** How this person signed in. Reported to them on the account page; never a
   *  permission input, which comes from `roles` alone. */
  authSource?: 'local' | 'ldap' | 'break-glass' | 'sso' | 'api-token' | 'oauth-token';
  /** The SSO provider id, and its configured display name, when authSource is
   *  'sso'. Both absent otherwise. */
  provider?: string;
  providerName?: string;
  roles: string[];
  /** Resolved grants. A grant may be limited to a layer and its OAP service
   *  groups — `metrics:read@GENERAL[payments]` — and then never answers a
   *  plain check; see `state/verbGrammar.ts`. */
  verbs: string[];
  /** An OAuth credential's scope: plain verbs every check is intersected
   *  with. Absent for a browser session or an API token. */
  verbCap?: string[];
  /** Server-suggested landing route based on the user's role. The
   *  router uses this on fresh login when no `?redirect=` is set. */
  landingRoute?: string;
}

/** Wire shape returned by GET /api/admin/layer-templates. */
/** One operator-authored extension page. `id` is the route segment and the
 *  translation-overlay key, unique within its component. */
/** The entity narrowing a page applies. Shared by extension pages and by
 *  each component's default page. */
export interface AdminEntityFilter {
  /** Narrows the service list. Legal under any entity scope. */
  serviceFilter?: string;
  /** Instance scope only — the same, for the instance list. */
  instanceFilter?: string;
  instanceAttributes?: InstanceAttributePredicate[];
}

export interface AdminExtPage extends AdminEntityFilter {
  id: string;
  name: string;
  /** What this page calls the entity it lists. */
  alias?: string;
  widgets: DashboardWidget[];
}

export interface AdminLayerTemplate {
  key: string;
  alias?: string;
  /** When true, the sidebar splits this layer into one entry per OAP
   *  `Service.group`. Edited via the toggle after Alias. Default off. */
  splitByServiceGroup?: boolean;
  color?: string;
  documentLink?: string;
  /** `public` (default) surfaces in the Layers section; `operate`
   *  surfaces in the Self-Observability block under Manage. */
  visibility?: 'public' | 'operate';
  slots: { services?: string; instances?: string; endpoints?: string; endpointDependency?: string; topology?: string; instanceTopology?: string; deployment?: string };
  components: {
    service?: boolean;
    instances?: boolean;
    endpoints?: boolean;
    endpointDependency?: boolean;
    topology?: boolean;
    deployment?: boolean;
    traces?: boolean;
    logs?: boolean;
    evaluationRecord?: boolean;
    browserErrors?: boolean;
    podLogs?: boolean;
    profiling?: boolean;
    traceProfiling?: boolean;
    ebpfProfiling?: boolean;
    asyncProfiling?: boolean;
    /** Auto-trigger (continuous) profiling policies. Same eBPF agent and same
     *  three targets as `ebpfProfiling`, so it belongs on the layers that
     *  carry it — there is no continuous trace / async / pprof profiling. */
    continuousProfiling?: boolean;
    // These three are in the stored template and drive a sidebar row, and
    // were missing here — so the editor had no checkbox for them and a layer
    // carrying one showed a row the operator could neither explain nor turn
    // off. `mesh` and `k8s_service` carry networkProfiling, `general` pprof,
    // `ai_agent` conversations.
    networkProfiling?: boolean;
    pprofProfiling?: boolean;
    aiConversations?: boolean;
  };
  metrics: {
    orderBy?: string;
    columns?: Array<{
      metric: string;
      label: string;
      unit?: string;
      mqe?: string;
      aggregation?: 'sum' | 'avg';
      scale?: number;
      precision?: number;
    }>;
  };
  widgets: DashboardWidget[];
  /** Per-scope widget sets (keyed by AdminScope); `widgets` is the legacy
   *  service-scope fallback. */
  dashboards?: Record<string, DashboardWidget[]>;
  /** Additional pages for the three entity components, beyond the default
   *  grid each keeps in `dashboards`. A sibling block, so adding pages
   *  leaves every existing widget and translation path untouched. */
  dashboardExtPages?: Partial<Record<'service' | 'instance' | 'endpoint', AdminExtPage[]>>;
  /** The same narrowing for each component's default page, which has no
   *  page object of its own to carry it. */
  dashboardDefaultFilters?: Partial<Record<'service' | 'instance' | 'endpoint', AdminEntityFilter>>;
  /** Operator-defined sidebar row order. Row paths, never display names.
   *  Absent means the built-in default order. */
  menuOrder?: string[];
  topology?: TopologyConfig;
  deployment?: DeploymentConfig;
  endpointDependency?: EndpointDependencyConfig;
  processTopology?: ProcessTopologyConfig;
  traces?: TracesConfig;
  log?: LogConfig;
  naming?: {
    pattern: string;
    flags?: string;
    displayGroup?: string;
    valueGroup?: string;
    alias: string;
  };
}

export class BffApiError extends Error {
  readonly status: number;
  readonly body: unknown;
  /** The request that failed. Carried so a failure can be SHOWN as one —
   *  a message without its request cannot be acted on. Redact the path
   *  before displaying it; it may carry query parameters. */
  readonly method?: string;
  readonly path?: string;
  /** WE stopped this request — a capped round, a navigation. Not a failure to
   *  reach anything, and nothing reports it as one. */
  readonly cancelled?: boolean;
  constructor(
    status: number,
    message: string,
    body: unknown,
    method?: string,
    path?: string,
    cancelled?: boolean,
  ) {
    super(message);
    this.name = 'BffApiError';
    this.status = status;
    this.body = body;
    this.method = method;
    this.path = path;
    this.cancelled = cancelled;
  }
}

/** Reduce an unknown thrown value to a short user-facing string. Knows
 *  both the {@link BffApiError} envelope AND the upstream
 *  `{ status: 'error', code, message }` shape that surfaces through it. */
export function describeApiError(err: unknown): string {
  const refusal = permissionDeniedText(err);
  if (refusal) return refusal;
  if (
    err instanceof BffApiError ||
    (typeof err === 'object' && err !== null && 'status' in err && 'body' in err)
  ) {
    const e = err as { status: number; body: unknown };
    if (typeof e.body === 'object' && e.body !== null) {
      const o = e.body as Record<string, unknown>;
      if (typeof o.code === 'string' && typeof o.message === 'string') {
        return `${e.status} (${o.code}): ${o.message}`;
      }
      if (typeof o.message === 'string') {
        return `${e.status}: ${o.message}`;
      }
      if (typeof o.applyStatus === 'string') {
        return `${e.status} (${o.applyStatus})`;
      }
      // OAP's inspect/admin envelope is `{ error: "<human text>" }` (no
      // `message`), and BFF validation envelopes carry a code in `error` plus
      // the human reason in `detail` (`{ error: 'invalid_foreign_metric',
      // detail: 'valueColumn is invalid …' }`). Surface both rather than
      // collapsing to a bare "HTTP <status>" or a lone code — for a foreign
      // metric this is where OAP's / the BFF's "valueColumn is invalid …",
      // "metric is defined locally …" reasons reach the operator.
      if (typeof o.error === 'string' && o.error.length > 0) {
        return typeof o.detail === 'string' && o.detail.length > 0
          ? `${e.status} (${o.error}): ${o.detail}`
          : `${e.status}: ${o.error}`;
      }
    }
    if (typeof e.body === 'string' && e.body.length > 0) {
      return `${e.status}: ${e.body}`;
    }
    return `HTTP ${e.status}`;
  }
  if (err instanceof Error) return err.message;
  return String(err);
}

// ── BFF-only response shapes ──────────────────────────────────────────
// Kept here (not in @skywalking-horizon-ui/api-client) because they're
// BFF-computed (rule attribution, per-node fan-out matrices, server-time
// fallbacks), not raw OAP wire types.

/** Per-cluster fan-out of `/dsl-debugging/status`. */
export interface ClusterDebugStatus {
  generatedAt: number;
  nodes: { url: string; ok: boolean; status?: DslDebuggingStatus; error?: string }[];
}

/** Per-rule × per-node convergence cell. */
export interface ClusterRulePerNode {
  status: RuleStatus | null;
  localState: LocalState | null;
  contentHash: string | null;
  lastApplyError: string;
}

export interface ClusterRule {
  catalog: Catalog;
  name: string;
  converged: boolean;
  perNode: Record<string, ClusterRulePerNode>;
}

export interface ClusterStateResponse {
  generatedAt: number;
  nodes: { url: string; ok: boolean; error?: string }[];
  rules: ClusterRule[];
}

/** OAP server-time discovery — `getTimeInfo`, falling back to the
 *  BFF's local clock when OAP is unreachable. */
export interface InspectServerTimeResponse {
  offsetMinutes: number;
  currentTimestampMillis: number;
  source: 'oap' | 'fallback';
  mqeBaseUrl?: string;
  error?: string;
}

/** Inspect catalog row joined with the rule-file each metric was
 *  declared in. */
export interface InspectCatalogEntry extends MetricRow {
  attribution: {
    source: 'OAL' | 'MAL·OTEL' | 'MAL·Telegraf' | 'MAL·Meter' | 'LAL→MAL' | 'unknown';
    file: string | null;
    candidates?: string[];
  };
}

export interface InspectCatalogResponse {
  metrics: InspectCatalogEntry[];
  summary: Record<string, number>;
  attributionFingerprint: string;
}

// ── Alarms wire types (BFF-only) ──────────────────────────────────────
// Kept inline because every shape is BFF-shaped — getAlarm gets layer-
// tagged per row, traffic is BFF-aggregated, the config is a BFF file.

export type AlarmScope =
  | 'All'
  | 'Service'
  | 'ServiceInstance'
  | 'Endpoint'
  | 'Process'
  | 'ServiceRelation'
  | 'ServiceInstanceRelation'
  | 'EndpointRelation'
  | 'ProcessRelation'
  | null;

export interface AlarmMqeKeyValue { key: string; value: string }
export interface AlarmMqeValueRow {
  id?: string | null;
  value: string | null;
  traceID?: string | null;
}
export interface AlarmMqeValuesGroup {
  metric?: { labels?: AlarmMqeKeyValue[] } | null;
  values: AlarmMqeValueRow[];
}
export interface AlarmMqeMetric {
  name: string;
  results: AlarmMqeValuesGroup[];
}
export interface AlarmSnapshot {
  expression: string;
  metrics: AlarmMqeMetric[];
}
export interface AlarmMessage {
  id: string;
  startTime: number;
  recoveryTime: number | null;
  scope: AlarmScope;
  name: string;
  message: string;
  tags: AlarmMqeKeyValue[];
  /** Omitted from the list query because some OAP storage backends
   *  throw `fail to query stream` when streaming events alongside an
   *  alarm page. Available on dedicated per-alarm fetches if those
   *  land later. */
  events?: Array<Record<string, unknown>>;
  snapshot: AlarmSnapshot;
  /** Every layer of the services the alarm belongs to — its entity's owner,
   *  and for a relation both ends. Empty when none is a known service. */
  layerKeys: string[];
  /** The layer and service group of each of those same services, the group
   *  `''` for a service with none. A page pin with groups matches on these; a
   *  whole-layer pin on `layerKeys`. */
  owners: AlarmOwner[];
  /** The first of `layerKeys`. */
  layerKey: string | null;
}
export interface AlarmsResponse {
  /** Rows on this page — NOT a cross-page total, which OAP does not expose. */
  returned: number;
  pageNum: number;
  pageSize: number;
  /** OAP held more rows than the fetch allowed. The page warns the operator
   *  to tighten the window; it does not say how many more. */
  truncated: boolean;
  generatedAt: number;
  msgs: AlarmMessage[];
  /** On a named page, the pins these rows were read by. */
  pinnedLayers?: string[];
}
export interface AlarmsQuery {
  startTime: number;
  endTime: number;
  /** Legacy mode only — Service / Endpoint / etc. Ignored in new-API
   *  mode in favor of the `layer` + entity-cascade fields. */
  scope?: string;
  keyword?: string;
  pageNum?: number;
  pageSize?: number;
  /** New-API mode only — narrows to alarms in this OAP layer. */
  layer?: string;
  /** The picked service's NAME — the half OAP's alarm entity filter takes; its
   *  query has no id form. Travels with `normal`, never alone. */
  service?: string;
  /** `normal` flag of `service` — false for a conjectural (virtual)
   *  service. Part of the OAP entity id, so the wrong flag filters to
   *  no rows and a guessed one is worse than none: the BFF refuses a
   *  `service` that arrives without it. */
  normal?: boolean;
  instance?: string;
  endpoint?: string;
  /** A named alarm page's id: the BFF keeps only the alarms that page's pins
   *  cover, as the page is served to this reader, and answers 404
   *  `alarm_page_not_found` for a page it does not serve them. Absent on the
   *  default page, which lists every alarm the reader may read. */
  page?: string;
}
export interface AlarmsCountResponse {
  /** Total individual events returned (capped). */
  total: number;
  /** Events where `recoveryTime === null`. */
  firing: number;
  /** Distinct (entity, rule) incidents. */
  incidents: number;
  /** Incidents whose latest event is firing. Topbar badge reads
   *  this — fully-recovered incidents count as "no alarm". */
  activeIncidents: number;
  truncated: boolean;
  startTime: number;
  endTime: number;
  generatedAt: number;
}
/** Mirror of `AlarmRuleDetail` on the BFF (which mirrors OAP's
 *  `AlarmRuleDetail` Java type). Used by the alarms detail panel +
 *  the Operate › Alerting Rules page. */
export interface AlarmRuleDetail {
  ruleId: string;
  expression: string;
  period: number;
  silencePeriod: number;
  recoveryObservationPeriod: number;
  additionalPeriod: number;
  includeEntityNames: string[];
  excludeEntityNames: string[];
  includeEntityNamesRegex?: string;
  excludeEntityNamesRegex?: string;
  runningEntities: Array<{ scope: string; name: string; formattedMessage: string }>;
  tags: Array<{ key: string; value: string }>;
  hooks: string[];
  includeMetrics: string[];
}
export interface AlertingRuleNode {
  address: string;
  ok: boolean;
  error?: string;
  loaded: boolean;
}
export interface AlertingRuleSummary {
  ruleId: string;
  detail: AlarmRuleDetail | null;
  nodes: AlertingRuleNode[];
  loadedOn: number;
  totalNodes: number;
}
export interface AlertingRulesListResponse {
  generatedAt: number;
  reachable: boolean;
  error?: string;
  rules: AlertingRuleSummary[];
  nodes: Array<{ address: string; ok: boolean; error?: string }>;
}
export interface AlertingRuleDetailResponse {
  ruleId: string;
  generatedAt: number;
  reachable: boolean;
  error?: string;
  detail: AlarmRuleDetail | null;
  nodes: Array<{ address: string; ok: boolean; error?: string; detail: AlarmRuleDetail | null }>;
}
/** Per-entity running window from `/status/alarm/{ruleId}/{entityName}`.
 *  Only the node evaluating the entity returns a populated body; other
 *  nodes return a stub and omit the evaluation-only fields. Mirrors the
 *  BFF's `AlarmRunningContext`. */
export interface AlarmRunningContext {
  ruleId: string;
  expression: string;
  endTime?: string;
  additionalPeriod: number;
  size: number;
  silencePeriod?: number;
  recoveryObservationPeriod?: number;
  silenceCountdown: number;
  recoveryObservationCountdown: number;
  currentState?: string;
  entityName?: string;
  windowValues: Array<{ index: number; metrics: Array<{ name: string; timeBucket: number; value: string }> }>;
  /** Metric name → JSON-encoded MQE series array. */
  mqeMetricsSnapshot?: Record<string, string>;
  lastAlarmTime: number | string;
  lastAlarmMessage?: string;
  lastAlarmMqeMetricsSnapshot?: Record<string, string>;
}
/** One series inside a parsed `mqeMetricsSnapshot` value. */
export interface AlarmMqeSnapshotSeries {
  metric: { labels: Array<{ key: string; value: string }> };
  values: Array<{ id: string; doubleValue: number; isEmptyValue: boolean }>;
}
export interface AlertingRuleContextResponse {
  ruleId: string;
  entityName: string;
  generatedAt: number;
  reachable: boolean;
  error?: string;
  nodes: Array<{ address: string; ok: boolean; error?: string; context: AlarmRunningContext | null }>;
}
// The default alarm page's config + parse/validate helper live in a leaf module
// (no cycle with the alarms scope, which reads it from OAP). Re-exported here so
// `@/api/client` stays the single import site for consumers.
export {
  ALARMS_WINDOW_OPTIONS,
  OVERVIEW_ALARMS_LIMIT_MIN,
  OVERVIEW_ALARMS_LIMIT_MAX,
  OVERVIEW_ALARMS_LIMIT_DEFAULT,
  DEFAULT_ALARMS_CONFIG,
  normalizeAlarmsConfig,
} from './alarmsConfig';
export type { AlarmsConfig, AlarmsWindowMs } from './alarmsConfig';

// ── 3D Infrastructure Map admin config ───────────────────────────────
// Mirrors `apps/bff/src/logic/infra-3d/types.ts`. Kept structurally
// identical (no API smoothing) so the Monaco YAML editor renders the
// exact shape persisted on disk — easier to debug field-by-field.

/** MQE entry — used for topology server/client pairs AND for the
 *  single load metric on non-topology layers. */
export interface InfraMqe {
  mqe: string;
  label: string;
  unit: string;
}

export interface InfraLayerSpec {
  color: string;
  /** Single traffic metric for the cube ring — canonical shape. */
  metric?: InfraMqe;
  /** @deprecated folded into `metric`; accepted for back-compat. */
  topology?: { server?: InfraMqe; client?: InfraMqe };
  /** @deprecated folded into `metric`; accepted for back-compat. */
  load?: InfraMqe;
}

export interface InfraLevelSpec {
  id: string;
  order: number;
  label: string;
  layers: string[];
}

export interface InfraGroupSpec {
  id: string;
  label: string;
  level: string;
  color: string;
  icon: string;
  layers: string[];
}

export interface InfraEdgeStyle {
  color: string;
  style: 'solid' | 'dashed';
  arrow: boolean;
}

export interface InfraPipelineLimits {
  metricChunkSize: number;
  /** Max concurrent metric-chunk requests in flight (default 4). Optional
   *  for back-compat with older saved configs. */
  metricConcurrency?: number;
  topologyConcurrency: number;
  templateConcurrency: number;
}

export interface Infra3dConfig {
  filter: { layer: string };
  edges: {
    hierarchy: InfraEdgeStyle;
    crossLevelCall: InfraEdgeStyle;
    intraCall: InfraEdgeStyle;
  };
  pipeline: InfraPipelineLimits;
  unknownLayer: { level: string; badge: string };
  levels: InfraLevelSpec[];
  groups?: InfraGroupSpec[];
  layers: Record<string, InfraLayerSpec>;
}

type On401 = () => void;

export class BffClient {
  private on401: On401 | null = null;

  setOn401(fn: On401): void {
    this.on401 = fn;
  }

  /** Invoked by sub-clients (`scopes/dsl.ts`, `scopes/live-debug.ts`)
   *  that bypass `request()` to read response headers directly. */
  handleUnauthorized(): void {
    this.on401?.();
  }

  /** Internal — used by sub-clients in `./scopes/*` to dispatch a JSON
   *  request and unwrap the typed body. 401 hits the {@link setOn401}
   *  hook before rejecting with {@link BffApiError}; other non-2xx
   *  responses also throw. 204s resolve to `undefined`.
   *
   *  Every failure path (network throw, 401, other non-2xx) emits a
   *  `pushEvent('api', 'err', …)` into the debug event log so the
   *  ticker / DebugEventPanel surfaces backend trouble without each
   *  caller having to wire its own logging. Successful responses are
   *  intentionally NOT logged — the volume would drown the ticker. */
  async request<T>(
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
    /**
     * Cancels the request in flight.
     *
     * The refresh round caps how long it will hold the scheduler; without a
     * signal reaching `fetch`, hitting that cap released the TIMER while the
     * requests carried on and could still land afterwards. Passing one makes
     * the cap a cancellation rather than a shrug.
     */
    signal?: AbortSignal,
  ): Promise<T> {
    const res = await this.response(method, path, body, headers, signal);
    if (res.status === 204) return undefined as T;
    const ct = res.headers.get('content-type') ?? '';
    if (ct.includes('application/json')) return (await res.json()) as T;
    return (await res.text()) as unknown as T;
  }

  /** {@link request} up to its body: every header, hook and failure is the
   *  same, and the caller reads the response. For a body that is read while the
   *  BFF still writes it. */
  async response(
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<Response> {
    // Cold-stage flag is per-request not per-call-site, so the
    // interceptor reads the persisted toggle here rather than every
    // sub-client having to forward it. OAP ignores it for non-BanyanDB.
    const init: RequestInit = {
      method,
      credentials: 'include',
      ...(signal ? { signal } : {}),
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(readColdStageHeader() ? { [COLD_STAGE_HEADER]: '1' } : {}),
        // Stamp every request with the active UI locale. The BFF uses
        // this to localize template responses (layer dashboards,
        // overviews, sidebar menu); endpoints with no localized
        // content ignore the header at zero cost.
        [LOCALE_HEADER]: currentLocale(),
        ...headers,
      },
    };
    if (body !== undefined) init.body = JSON.stringify(body);
    // A split layer's entry key, `general/payments` (utils/layerRoute.ts),
    // reaches here percent-encoded as one segment of `/api/layer/<key>/…`;
    // its layer takes the segment and its group becomes `?group=`, so no
    // endpoint parses it. The group comes out encoded once, as a query value.
    const splitGroupKeyPath = (p: string): string => {
      const m = /^(\/api\/layer\/)([^/?]+)(.*)$/.exec(p);
      if (!m) return p;
      const i = m[2].toUpperCase().indexOf('%2F');
      if (i < 0) return p;
      const sep = m[3].includes('?') ? '&' : '?';
      return `${m[1]}${m[2].slice(0, i)}${m[3]}${sep}group=${decodeURIComponent(m[2].slice(i + 3))}`;
    };
    const url = withBase(splitGroupKeyPath(path));
    let res: Response;
    try {
      res = await fetch(url, init);
    } catch (err) {
      // Network-level failure: DNS, CORS, aborted, BFF down, etc.
      // fetch() doesn't throw on HTTP-level errors (4xx/5xx) — only on
      // these. They're the "blocked" symptom operators see when the
      // BFF or its upstream is unreachable.
      // A cancellation is not a failure to reach anything: the round hit its
      // cap, or the operator navigated away, and WE stopped the request. Logging
      // it as "the BFF is unreachable" put an outage in the diagnostics for
      // something the app did deliberately.
      if (err instanceof Error && err.name === 'AbortError') {
        pushEvent('api', 'info', `${method} ${path} · cancelled`);
        throw new BffApiError(0, 'request cancelled', null, method, path, true);
      }
      const detail = err instanceof Error ? err.message : String(err);
      pushEvent('api', 'err', `${method} ${path} · network ${detail}`);
      // Wrap into a clear, actionable message — the raw "Failed to fetch" /
      // "Load failed" reads as a mystery to operators. status 0 = no HTTP
      // response reached us at all (BFF down / unreachable).
      throw new BffApiError(
        0,
        `Cannot reach the server — the BFF is unreachable (${detail}).`,
        null,
        method,
        path,
      );
    }
    if (res.status === 401) {
      // 401 is normal-ish (session expired) — log at 'info' rather
      // than 'err' so it doesn't read as a failure when it's just the
      // re-auth dance. Logged AFTER the hook, not before: the hook ends the
      // session, which empties the event log — and this is the one line that
      // explains why everything else in the ticker just vanished.
      this.on401?.();
      pushEvent('api', 'info', `${method} ${path} · 401 (re-auth)`);
      throw new BffApiError(401, 'unauthenticated', null, method, path);
    }
    if (!res.ok) {
      // Read the body ONCE as text, then try to parse it as JSON. Calling
      // res.json() then res.text() in a fallback double-reads the stream
      // ("body stream already read") and masks the real error — which is
      // exactly what happens when a non-JSON error (e.g. a Vite proxy 502
      // page when the BFF is down) comes back.
      const raw = await res.text().catch(() => '');
      let parsed: unknown = raw;
      if (raw) {
        try {
          parsed = JSON.parse(raw);
        } catch {
          parsed = raw;
        }
      }
      // Surface the BFF's `code` / `message` envelope when present so
      // the operator gets the actionable reason instead of just "500".
      let extra = '';
      if (parsed && typeof parsed === 'object') {
        const env = parsed as { code?: unknown; message?: unknown };
        if (typeof env.code === 'string' || typeof env.message === 'string') {
          extra = ` · ${env.code ?? ''}${env.code && env.message ? ' — ' : ''}${env.message ?? ''}`;
        }
      } else if (typeof parsed === 'string' && parsed.length > 0 && parsed.length < 200) {
        extra = ` · ${parsed}`;
      }
      pushEvent('api', 'err', `${method} ${path} · ${res.status}${extra}`);
      // A refusal with a reason becomes the message itself, so every page that
      // prints `err.message` says why rather than "failed (403)".
      const denied = permissionDeniedOf(res.status, parsed);
      const refusal = denied ? describeRefusal(denied) : null;
      throw new BffApiError(res.status, refusal ?? `${method} ${path} failed (${res.status})`, parsed, method, path);
    }
    return res;
  }

  /** Multipart variant of {@link request} for file uploads (source-map
   *  `.map` files). Sends a FormData body WITHOUT a content-type header so
   *  the browser sets the multipart boundary; otherwise mirrors request()'s
   *  401 hook + error envelope. */
  async requestForm<T>(method: string, path: string, form: FormData): Promise<T> {
    const init: RequestInit = {
      method,
      credentials: 'include',
      headers: {
        ...(readColdStageHeader() ? { [COLD_STAGE_HEADER]: '1' } : {}),
        [LOCALE_HEADER]: currentLocale(),
      },
      body: form,
    };
    const url = withBase(path);
    let res: Response;
    try {
      res = await fetch(url, init);
    } catch (err) {
      // A cancellation is not a failure to reach anything: the round hit its
      // cap, or the operator navigated away, and WE stopped the request. Logging
      // it as "the BFF is unreachable" put an outage in the diagnostics for
      // something the app did deliberately.
      if (err instanceof Error && err.name === 'AbortError') {
        pushEvent('api', 'info', `${method} ${path} · cancelled`);
        throw new BffApiError(0, 'request cancelled', null, method, path, true);
      }
      const detail = err instanceof Error ? err.message : String(err);
      pushEvent('api', 'err', `${method} ${path} · network ${detail}`);
      throw new BffApiError(0, `Cannot reach the server — the BFF is unreachable (${detail}).`, null);
    }
    if (res.status === 401) {
      // Hook first, then log — see request(): the hook clears the event log.
      this.on401?.();
      pushEvent('api', 'info', `${method} ${path} · 401 (re-auth)`);
      throw new BffApiError(401, 'unauthenticated', null, method, path);
    }
    if (!res.ok) {
      const raw = await res.text().catch(() => '');
      let parsed: unknown = raw;
      if (raw) {
        try {
          parsed = JSON.parse(raw);
        } catch {
          parsed = raw;
        }
      }
      pushEvent('api', 'err', `${method} ${path} · ${res.status}`);
      throw new BffApiError(res.status, `${method} ${path} failed (${res.status})`, parsed, method, path);
    }
    if (res.status === 204) return undefined as T;
    const ct = res.headers.get('content-type') ?? '';
    if (ct.includes('application/json')) return (await res.json()) as T;
    return (await res.text()) as unknown as T;
  }

  // ── Sub-clients (one per scope) ───────────────────────────────────
  readonly session = new SessionApi(this);
  readonly oauth = new OAuthApi(this);
  readonly oidc = new OidcApi(this);
  readonly menu = new MenuApi(this);
  readonly overview = new OverviewApi(this);
  readonly layer = new LayerApi(this);
  readonly trace = new TraceApi(this);
  readonly zipkin = new ZipkinApi(this);
  readonly traceql = new TraceQLApi(this);
  readonly log = new LogApi(this);
  readonly evaluationRecord = new EvaluationRecordApi(this);
  readonly browserErrors = new BrowserErrorsApi(this);
  readonly aiConversation = new AiConversationApi(this);
  readonly events = new EventsApi(this);
  readonly profile = new ProfileApi(this);
  readonly continuousProfiling = new ContinuousProfilingApi(this);
  readonly ebpf = new EbpfApi(this);
  readonly networkProfile = new NetworkProfileApi(this);
  readonly asyncProfile = new AsyncProfileApi(this);
  readonly pprof = new PprofApi(this);
  readonly dsl = new DslApi(this);
  readonly liveDebug = new LiveDebugApi(this);
  readonly otlpPairing = new OtlpPairingApi(this);
  readonly inspect = new InspectApi(this);
  readonly mqe = new MqeApi(this);
  readonly explore = new ExploreApi(this);
  readonly oapOps = new OapOpsApi(this);
  readonly alarms = new AlarmsApi(this);
  readonly infra3d = new Infra3dApi(this);
  readonly layerTemplates = new LayerTemplatesApi(this);
  readonly configs = new ConfigsApi(this);
  readonly adminAudit = new AdminAuditApi(this);
  readonly adminAuth = new AdminAuthApi(this);
  readonly adminUsers = new AdminUsersApi(this);
  readonly templateSync = new TemplateSyncApi(this);
  readonly ai = new AiApi(this);
}

export const bffClient = new BffClient();

/** Vantage-compatible alias — imported as `bff` by ported views. */
export const bff = bffClient;
