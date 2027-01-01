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
 * Structural schemas for the templates bundled in this repo
 * (`bundled_templates/layers/*.json`, `bundled_templates/overviews/*.json`).
 *
 * These are BUILD-TIME schemas, not a runtime parse step: the loaders stay
 * tolerant (an operator-stored template must never crash the BFF), so a
 * malformed bundled file used to sail through `JSON.parse` and only fail on
 * screen — a broken landing request, a silently dropped widget. Everything
 * here is `.strict()` so a misspelled key is an error rather than a field
 * that quietly does nothing.
 *
 * The admin routes that PUBLISH a layer to OAP are the runtime user: they run
 * {@link layerTemplatePushSchema} — the same body as the bundled layer schema,
 * built at a lower completeness bar (see {@link buildLayerSchemas}) — and then
 * {@link layerCrossRefIssues}, which the bundled validator also runs, so a
 * published layer is held to the same rules as a shipped one.
 *
 * Two invariants make this worth its weight:
 *   - Widget shape is NOT re-declared: it reuses `widgetSchema`, the exact
 *     schema `POST /api/layer/:key/dashboard` enforces on the widgets the SPA
 *     posts back. A widget that fails here would 400 the whole request batch.
 *     The push bar opens exactly one hole in it — see
 *     {@link BLANK_EXPRESSION_STAND_IN}.
 *   - Header-column shape mirrors `POST /api/layer/:key/landing`'s body schema
 *     (aggregation enum, precision range, ≤10 columns) for the same reason:
 *     the SPA forwards these columns verbatim, so a value the route rejects
 *     blanks the layer's entire service list.
 */

import { z, type ZodType } from 'zod';
import {
  alarmPinKey,
  parseAlarmPin,
  type AlarmPin,
  menuOrderIssues,
  resolveLayerMenuRows,
  walkWidgets,
} from '@skywalking-horizon-ui/api-client';
import type { DashboardWidget, LayerExtPages } from '@skywalking-horizon-ui/api-client';
import {
  CALENDAR_HEATMAP_WINDOW_DAYS_MAX,
  CALENDAR_HEATMAP_WINDOW_DAYS_MIN,
  LANDING_TOP_N_MAX,
  MAX_EXT_PAGE_ID_LENGTH,
  MAX_EXT_PAGE_NAME_LENGTH,
  SERVICE_LAYER_PATTERN,
} from '@skywalking-horizon-ui/api-client';
import { widgetSchema, scopeSchema } from '../dashboard/schema.js';
import { linkSchemeIssue } from '../../util/link-policy.js';
import {
  defaultGridFor,
  ENTITY_DASHBOARD_SCOPES,
  MAX_INSTANCE_ATTRIBUTE_PREDICATES,
  EXT_PAGE_ID_RE,
  MAX_EXT_PAGES_PER_SCOPE,
  type EntityDashboardScope,
  type LayerComponentFlags,
} from '../layers/loader.js';
import { componentsToCaps } from '../layers/caps.js';
import { canonicalLayerKey } from './identity.js';
import { ALERT_DEFAULT_KEY, ALERT_RETIRED_KEY } from './names.js';

/** Cross-side rollup of per-service values into one layer KPI. Mirrors
 *  `AggregationKind` — the landing route rejects anything else. */
const aggregationSchema = z.enum(['sum', 'avg']);

const thresholdsSchema = z
  .object({
    ok: z.number().optional(),
    warn: z.number().optional(),
    danger: z.number().optional(),
    invertHealth: z.boolean().optional(),
    invertBase: z.number().optional(),
  })
  .strict();

/** One service-list column. Field-for-field the landing route's
 *  `columnSchema`, minus `selfAggregate` (an Overview-only flag the SPA
 *  synthesises; layer headers never carry it). `metric` / `label` stay
 *  non-empty in BOTH calibrations — the SPA forwards them verbatim and the
 *  landing route 400s the whole body on either. */
const headerColumnSchema = z
  .object({
    metric: z.string().min(1),
    label: z.string().min(1),
    unit: z.string().optional(),
    mqe: z.string().optional(),
    aggregation: aggregationSchema.optional(),
    scale: z.number().finite().optional(),
    precision: z.number().int().min(0).max(6).optional(),
  })
  .strict();

/** The landing route caps a request body at 10 columns; the SPA forwards
 *  every header column, so an 11th would 400 the whole service list. */
const MAX_HEADER_COLUMNS = 10;

/**
 * `LayerComponentFlags` — a misspelled flag silently leaves its tab off,
 * which is exactly why this is strict.
 *
 * This is also the COMPLETE component list, exported so the menu-row suite
 * can assert every component still resolves to a row: a flag added here
 * without one would ship a feature the sidebar can never reach.
 */
export const componentsSchema = z
  .object({
    service: z.boolean().optional(),
    instances: z.boolean().optional(),
    endpoints: z.boolean().optional(),
    endpointDependency: z.boolean().optional(),
    topology: z.boolean().optional(),
    traces: z.boolean().optional(),
    logs: z.boolean().optional(),
    evaluationRecord: z.boolean().optional(),
    browserErrors: z.boolean().optional(),
    traceProfiling: z.boolean().optional(),
    ebpfProfiling: z.boolean().optional(),
    asyncProfiling: z.boolean().optional(),
    networkProfiling: z.boolean().optional(),
    pprofProfiling: z.boolean().optional(),
    continuousProfiling: z.boolean().optional(),
    podLogs: z.boolean().optional(),
    deployment: z.boolean().optional(),
    aiConversations: z.boolean().optional(),
  })
  .strict();

/**
 * The one thing the push bar accepts that the shared `widgetSchema` cannot:
 * a widget whose MQE is still blank. "Add widget" seeds `expressions: ['']`,
 * and the layer renderer filters blank expressions out of the batch before it
 * posts (a half-authored leaf renders as "no data" instead of being queried),
 * so a blank is work in progress the runtime already tolerates — refusing the
 * publish over it is what leaves an operator unable to push after adding a
 * widget. The dashboard ROUTE must keep rejecting blanks (one would 400 the
 * whole batch), so the relaxation lives here: blanks are swapped for this
 * stand-in index-for-index — every other issue path stays exact — and the
 * substitution never leaves this module. The routes store the operator's own
 * JSON; this parse only decides accept / reject.
 */
const BLANK_EXPRESSION_STAND_IN = '<blank>';

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function fillBlankExpressions(widget: unknown): unknown {
  if (!isRecord(widget)) return widget;
  const out: Record<string, unknown> = { ...widget };
  if (Array.isArray(out.expressions)) {
    out.expressions = out.expressions.map((e) =>
      typeof e === 'string' && e.trim() === '' ? BLANK_EXPRESSION_STAND_IN : e,
    );
  }
  // A `tab` widget's panels hold leaf widgets, seeded blank the same way.
  if (Array.isArray(out.tabs)) {
    out.tabs = out.tabs.map((tab) =>
      isRecord(tab) && Array.isArray(tab.widgets)
        ? { ...tab, widgets: tab.widgets.map(fillBlankExpressions) }
        : tab,
    );
  }
  return out;
}

const pushWidgetSchema = z.preprocess(fillBlankExpressions, widgetSchema);

/** `dashboards.<scope>` — the key set is `DashboardScope`, reused from the
 *  dashboard route so a scope typo (which would render an empty grid) fails
 *  here instead. */
function dashboardsSchemaFor<T extends z.ZodTypeAny>(widget: T) {
  const shape: Record<string, z.ZodOptional<z.ZodArray<T>>> = {};
  for (const scope of scopeSchema.options) shape[scope] = z.array(widget).optional();
  return z.object(shape).strict();
}

/** The entity-narrowing fields. Shared verbatim by an extension page and
 *  by `dashboardDefaultFilters`, so the default page and the pages beside
 *  it cannot drift into two grammars. */
function entityFilterFields() {
  return {
    serviceFilter: z.string().optional(),
    instanceFilter: z.string().optional(),
    instanceAttributes: z
      .array(
        z
          .object({
            attribute: z.string().transform((v) => v.trim()).pipe(z.string().min(1)),
            op: z.enum(['exists', 'eq']),
            value: z.string().optional(),
          })
          .strict()
          // `eq` without a value matches nothing, which reads on screen as
          // a page with no instances rather than a half-written condition.
          .refine((p) => p.op !== 'eq' || (p.value !== undefined && p.value.trim() !== ''), {
            message: 'an "eq" condition needs a value',
            path: ['value'],
          }),
      )
      .max(MAX_INSTANCE_ATTRIBUTE_PREDICATES)
      .optional(),
  };
}

/** `dashboardDefaultFilters.<scope>` — the same narrowing for the page
 *  every component already has. The default page is a bare widget array,
 *  so its filters cannot live beside its widgets the way a page's do. */
function defaultFiltersSchema() {
  const shape: Record<string, z.ZodOptional<z.ZodTypeAny>> = {};
  for (const scope of ENTITY_DASHBOARD_SCOPES) {
    shape[scope] = z.object(entityFilterFields()).strict().optional();
  }
  return z.object(shape).strict();
}

/** `dashboardExtPages.<scope>` — built from the three ENTITY scopes only,
 *  not from `scopeSchema`. The other seven scopes are single-page features
 *  (topology, traces, logs, the profilings); accepting pages under them
 *  would validate config that no route can ever reach. */
function extPagesSchemaFor<T extends z.ZodTypeAny>(widget: T) {
  const pageSchema = z
    .object({
      id: z
        .string()
        .max(MAX_EXT_PAGE_ID_LENGTH, `must be at most ${MAX_EXT_PAGE_ID_LENGTH} characters`)
        // Any name a tab has is fine: a page's URL is `<component>/page/<id>`.
        .regex(EXT_PAGE_ID_RE, 'must be lowercase alphanumeric with hyphens, starting with a letter or digit'),
      // Names may repeat; identity is the id. Blank is rejected at BOTH
      // bars, unlike the work-in-progress holes the push bar tolerates
      // elsewhere: a page's name is its sidebar row, so publishing an
      // empty one ships a row nobody can read or click. The editor always
      // supplies one, so this only catches hand-edited or imported JSON.
      // Trimmed: `" "` clears `.min(1)` but renders an unreadable row.
      name: z
        .string()
        .transform((v) => v.trim())
        .pipe(z.string().min(1).max(MAX_EXT_PAGE_NAME_LENGTH)),
      /** What this page calls the entity it lists. Translatable, and the
       *  layer's own `aliases` name only the DEFAULT page. */
      alias: z.string().optional(),
      ...entityFilterFields(),
      widgets: z.array(widget),
    })
    .strict();
  const shape: Record<string, z.ZodOptional<z.ZodArray<typeof pageSchema>>> = {};
  for (const scope of ENTITY_DASHBOARD_SCOPES) {
    shape[scope] = z.array(pageSchema).max(MAX_EXT_PAGES_PER_SCOPE).optional();
  }
  return z.object(shape).strict();
}

/**
 * The layer schema, built twice from one body at two completeness bars.
 *
 * `complete: true` — a bundled FILE. A metric with no MQE, an empty metric
 * list, a blank alias: shipped config that can never render anything is a
 * defect, so CI fails on it.
 *
 * `complete: false` — content on its way to OAP through an admin PUSH route.
 * The layer editor produces exactly those holes as ordinary work in progress:
 * opening the Topology / API-dependency / network-profiling tab seeds its block
 * with EMPTY metric lists, every "Add metric" seeds `mqe: ""`, "Add widget"
 * seeds `expressions: [""]`, "Add role pair" seeds `metrics: []` and
 * `primary: ""`, switching a grouping rule to name-regex seeds `pattern: ""`
 * (and clearing it drops the key entirely), and every free-text field clears to
 * `""`. None of that breaks the layer — an unparseable expression comes back as
 * a per-alias error from OAP, so only that one metric reads "—", and a blank one
 * is dropped from the batch before it is queried. The push boundary therefore
 * rejects MALFORMED content, not INCOMPLETE content.
 *
 * Both bars keep every shape whose failure takes a whole page down: widgets
 * (the dashboard route 400s the entire batch), header columns (same for the
 * service list), `components` (the sidebar menu is built from it), and unknown
 * keys / wrong types / bad enums anywhere.
 */
function buildLayerSchemas(complete: boolean) {
  const dashboardsSchema = dashboardsSchemaFor(complete ? widgetSchema : pushWidgetSchema);
  /** Free text that means nothing when empty. */
  const text = complete ? z.string().min(1) : z.string();
  /** A list that means nothing when empty. */
  const filled = <T extends z.ZodTypeAny>(item: T) =>
    complete ? z.array(item).min(1) : z.array(item);

  /** `TopologyMetricDef` — service map / instance map / API dependency /
   *  process topology. */
  const topologyMetricSchema = z
    .object({
      id: text,
      label: text,
      mqe: text,
      unit: z.string().optional(),
      format: z.enum(['int', 'decimal', 'compact', 'duration', 'elapsed']).optional(),
      role: z.enum(['center', 'ring', 'secondary', 'lineServer', 'lineClient']).optional(),
      aggregation: aggregationSchema.optional(),
      thresholds: thresholdsSchema.optional(),
    })
    .strict();

  /** `DeploymentMetricDef` — same as the topology def plus the short edge-pill
   *  `alias`. */
  const deploymentMetricSchema = topologyMetricSchema.extend({ alias: z.string().optional() }).strict();

  const instanceTopologySchema = z
    .object({
      nodeMetrics: filled(topologyMetricSchema),
      linkServerMetrics: z.array(topologyMetricSchema).optional(),
      linkClientMetrics: z.array(topologyMetricSchema).optional(),
    })
    .strict();

  const topologySchema = z
    .object({
      nodeMetrics: filled(topologyMetricSchema),
      linkServerMetrics: z.array(topologyMetricSchema).optional(),
      linkClientMetrics: z.array(topologyMetricSchema).optional(),
      showGroup: z.boolean().optional(),
      instanceTopology: instanceTopologySchema.optional(),
    })
    .strict();

  const endpointDependencySchema = z
    .object({
      nodeMetrics: filled(topologyMetricSchema),
      linkMetrics: z.array(topologyMetricSchema).optional(),
      showGroup: z.boolean().optional(),
    })
    .strict();

  // One list, each metric naming its own side — or none, which the HTTP/1.x
  // families need. The two side lists are still READ from stored templates
  // and resolved into it; nothing writes them.
  const processTopologySchema = z
    .object({
      edgeMetrics: filled(
        topologyMetricSchema.extend({ side: z.enum(['client', 'server']).optional() }),
      ).optional(),
      edgeClientMetrics: filled(topologyMetricSchema).optional(),
      edgeServerMetrics: filled(topologyMetricSchema).optional(),
    })
    .strict();

  /** `ClusterByRule` — the three grouping modes of the Deployment tab. */
  const clusterBySchema = z.discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('nameRegex'),
        // Save bar: the pattern input writes `undefined` when cleared and the
        // draft's JSON round-trip then drops the key, so the rule can arrive
        // without one at all.
        pattern: complete ? text : text.optional(),
        flags: z.string().optional(),
        displayGroup: z.string().optional(),
        valueGroup: z.string().optional(),
        alias: text,
      })
      .strict(),
    z
      .object({
        kind: z.literal('attribute'),
        attribute: text,
        alias: z.string().optional(),
      })
      .strict(),
    z
      .object({
        kind: z.literal('attributes'),
        attributes: filled(text),
        separator: z.string().optional(),
        alias: z.string().optional(),
      })
      .strict(),
  ]);

  /** One `from` → `to` role pair of the Deployment tab. `primary` names up to
   *  three of the pair's own metric ids to print on the edge itself. */
  const rolePairSchema = z
    .object({
      from: text,
      to: text,
      primary: z.union([text, z.array(text)]).optional(),
      metrics: filled(deploymentMetricSchema),
    })
    .strict();

  const deploymentSchema = z
    .object({
      nodeMetrics: z.array(deploymentMetricSchema).optional(),
      linkServerMetrics: z.array(deploymentMetricSchema).optional(),
      linkClientMetrics: z.array(deploymentMetricSchema).optional(),
      roleToRole: z.array(rolePairSchema).optional(),
      clusterBy: clusterBySchema.optional(),
      siblingBy: clusterBySchema.optional(),
      roleBy: clusterBySchema.optional(),
      roles: z
        .array(
          z
            .object({
              key: text,
              label: z.string().optional(),
              main: z.boolean().optional(),
              nodeMetrics: z.array(deploymentMetricSchema).optional(),
            })
            .strict(),
        )
        .optional(),
    })
    .strict();

  const headerSchema = z
    .object({
      orderBy: text.optional(),
      columns: z
        .array(headerColumnSchema)
        .max(MAX_HEADER_COLUMNS, `more columns than the landing request accepts (max ${MAX_HEADER_COLUMNS})`)
        .optional(),
    })
    .strict();

  /** Per-entity term overrides (`LayerSlotsConfig`). Authored as `aliases`
   *  in JSON; the loader normalises it to `slots`. */
  const aliasesSchema = z
    .object({
      services: text.optional(),
      instances: text.optional(),
      endpoints: text.optional(),
      endpointDependency: text.optional(),
      topology: text.optional(),
      instanceTopology: text.optional(),
      deployment: text.optional(),
    })
    .strict();

  const layer = z
    .object({
      key: z.string().regex(/^[A-Z0-9_]+$/, 'must be UPPER_SNAKE (matches the OAP layer enum)'),
      alias: text.optional(),
      splitByServiceGroup: z.boolean().optional(),
      group: text.optional(),
      visibility: z.enum(['public', 'operate']).optional(),
      color: text.optional(),
      // Rendered straight into the layer header's `<a href>`, so the scheme
      // is checked HERE rather than at the render site — the store this is
      // read back from (OAP) validates nothing and can be written without
      // going through Horizon. The domain allow-list is applied separately,
      // where the operator's config is in hand.
      documentLink: text
        .refine((v) => linkSchemeIssue(v) === null, {
          error: (issue) => linkSchemeIssue(String(issue.input)) ?? 'invalid link',
        })
        .optional(),
      aliases: aliasesSchema.optional(),
      slots: aliasesSchema.optional(),
      components: componentsSchema,
      'layer-header': headerSchema.optional(),
      // Legacy alias the loader still reads (older / operator-exported files).
      metrics: headerSchema.optional(),
      dashboards: dashboardsSchema.optional(),
      dashboardExtPages: extPagesSchemaFor(complete ? widgetSchema : pushWidgetSchema).optional(),
      dashboardDefaultFilters: defaultFiltersSchema().optional(),
      // Row paths, so `service` and `service/agents` are both legal. The
      // cross-reference pass decides whether each names a row this layer
      // actually resolves.
      menuOrder: z.array(z.string().min(1)).max(64).optional(),
      widgets: z.array(complete ? widgetSchema : pushWidgetSchema).optional(),
      topology: topologySchema.optional(),
      endpointDependency: endpointDependencySchema.optional(),
      processTopology: processTopologySchema.optional(),
      deployment: deploymentSchema.optional(),
      traces: z
        .object({
          // The checklist. Absent or empty means the layer has NO trace rows —
          // there is deliberately no default, because which trace stores exist
          // is a fact about a deployment.
          sources: z.array(z.enum(['native', 'zipkin', 'traceql-native', 'traceql-zipkin', 'traceql-otlp'])).optional(),
          // Per-store settings: the row's sidebar label, and the regex that
          // narrows its service picker — the Tempo API has no notion of a
          // layer, so a layer owning a subset of a store's services has no
          // protocol-level way to say which. The OTLP store can also name an
          // OAP layer, which OAP's own service catalog narrows the picker to.
          stores: z
            .object(
              Object.fromEntries(
                (['native', 'zipkin', 'traceql-native', 'traceql-zipkin', 'traceql-otlp'] as const).map((k) => [
                  k,
                  z
                    .object({
                      name: text.optional(),
                      serviceFilter: z
                        .object({ pattern: text, flags: z.string().max(8).optional() })
                        .strict()
                        .optional(),
                      // Only OAP's OTLP catalog keeps a layer per service.
                      ...(k === 'traceql-otlp' ? { serviceLayer: z.string().regex(SERVICE_LAYER_PATTERN).optional() } : {}),
                    })
                    .strict()
                    .optional(),
                ]),
              ),
            )
            .strict()
            .optional(),
          // Legacy single-source enum: still READ from stored templates, never
          // written. Resolved by `resolveTraceStores`.
          source: z.enum(['native', 'zipkin', 'both']).optional(),
        })
        .strict()
        .optional(),
      log: z
        .object({
          scope: z.enum(['service', 'instance', 'endpoint']).optional(),
          // Absent is `native`.
          type: z.enum(['native', 'otlp']).optional(),
        })
        .strict()
        .optional(),
      naming: z
        .object({
          pattern: text,
          flags: z.string().optional(),
          displayGroup: z.string().optional(),
          valueGroup: z.string().optional(),
          alias: text,
        })
        .strict()
        .optional(),
      instances: z.object({ badge: text.optional() }).strict().optional(),
    })
    .strict();

  return { layer, headerSchema };
}

export const layerTemplateSchema = buildLayerSchemas(true).layer;

const pushSchemas = buildLayerSchemas(false);

/**
 * Layer content as the admin PUSH boundary accepts it — the routes that make a
 * template live for everyone (`POST /api/admin/templates/save`, `…/:name/
 * push-bundled`, `…/sync-all`), so a hand-edited or imported template is
 * rejected per-field instead of being stored and breaking that layer for every
 * user. Nothing earlier is checked: a browser-local draft is expected to be
 * half-authored, and only this step publishes.
 *
 * Same body as {@link layerTemplateSchema} at the push completeness bar (see
 * {@link buildLayerSchemas}), plus the one key a stored row carries that a
 * bundled file never should: `header`, which the layer loader adds to every
 * template it serves (normalising `layer-header` / the legacy `metrics`), so it
 * rides along in every row the editor loads and pushes back.
 */
export const layerTemplatePushSchema = pushSchemas.layer.extend({
  header: pushSchemas.headerSchema.optional(),
});

/** One cross-reference defect, at the same dotted path a zod issue reports. */
export interface LayerCrossRefIssue {
  path: string;
  message: string;
}

type PushLayer = z.infer<typeof layerTemplatePushSchema>;
type PushHeader = NonNullable<PushLayer['header']>;

/** Grouping / naming rules share one regex shape (`ClusterByRule` kind
 *  `nameRegex` and the layer's own `naming`). */
interface RegexRule {
  pattern?: string;
  flags?: string;
  displayGroup?: string;
}

/**
 * The rules a per-field schema cannot express, because they hold only in
 * relation to ANOTHER part of the same template: a name that must resolve to a
 * sibling column / widget / metric / role, and a regex that must compile. Both
 * callers run this over the parsed content — the bundled-file validator and the
 * admin PUSH boundary — so a layer published through the editor cannot be less
 * valid than one shipped on disk.
 *
 * `complete` mirrors {@link buildLayerSchemas}. A reference is dangling only
 * once BOTH ends exist, which is what keeps the push bar on the MALFORMED side
 * of the line: the editor seeds a rule before it is filled in ("Add role pair"
 * writes `primary: ''` with `metrics: []`, switching a grouping rule to
 * name-regex writes `pattern: ''`, every free-text field clears to `''`), and
 * an empty name names nothing rather than naming the wrong thing. At the
 * bundled bar the schema already demands each of those fields, so the empty-name
 * skips are unreachable there; the two rules that read the flag for real are
 * the display capture and the role-pair sides.
 */
export function layerCrossRefIssues(tpl: PushLayer, opts: { complete: boolean }): LayerCrossRefIssue[] {
  const issues: LayerCrossRefIssue[] = [];
  const add = (path: string, message: string): void => {
    issues.push({ path, message });
  };

  // A stored row carries the loader's `header` mirror beside the authored
  // `layer-header` (or its legacy `metrics` alias), so identical copies are
  // checked once — but the editor writes `metrics` alone, so they can also
  // diverge, and then each copy is the one some reader takes its columns from.
  const seenHeaders = new Set<string>();
  for (const key of ['layer-header', 'metrics', 'header'] as const) {
    const header = tpl[key];
    if (!header) continue;
    const fingerprint = JSON.stringify(header);
    if (seenHeaders.has(fingerprint)) continue;
    seenHeaders.add(fingerprint);
    checkHeader(header, key, add);
  }

  for (const [scope, widgets] of Object.entries(tpl.dashboards ?? {})) {
    checkWidgetIds(widgets as DashboardWidget[], `dashboards.${scope}`, add);
  }
  checkWidgetIds(tpl.widgets as DashboardWidget[] | undefined, 'widgets', add);
  checkExtPages(tpl, add);
  checkRecordTraces(tpl, add);
  checkShowValues(tpl, add);
  checkDefaultFilters(tpl, add);
  checkMenuOrder(tpl, add);

  const regexRules: Array<[string, RegexRule]> = tpl.naming ? [['naming', tpl.naming]] : [];
  for (const rule of ['clusterBy', 'siblingBy', 'roleBy'] as const) {
    const r = tpl.deployment?.[rule];
    if (r?.kind === 'nameRegex') regexRules.push([`deployment.${rule}`, r]);
  }
  for (const [path, rule] of regexRules) checkRegexRule(rule, path, opts.complete, add);

  const roleKeys = new Set((tpl.deployment?.roles ?? []).map((r) => r.key.toLowerCase()));
  (tpl.deployment?.roleToRole ?? []).forEach((pair, i) => {
    const ids = new Set(pair.metrics.map((m) => m.id));
    const primary = pair.primary === undefined ? [] : Array.isArray(pair.primary) ? pair.primary : [pair.primary];
    // A pair with no metrics yet has nothing for `primary` to name.
    if (ids.size > 0) {
      for (const p of primary) {
        if (p !== '' && !ids.has(p)) {
          add(
            `deployment.roleToRole.${i}.primary`,
            `"${p}" is not one of this pair's metric ids (${[...ids].join(', ')})`,
          );
        }
      }
    }
    // Bundled bar only: the pairs and the roles they name are authored in two
    // separate cards, so a pair naming a role that does not exist YET is an
    // order-of-work hole rather than a defect. `primary` above is different —
    // it names a metric row of its own card.
    if (opts.complete) {
      for (const side of ['from', 'to'] as const) {
        const role = pair[side];
        if (role !== '*' && roleKeys.size > 0 && !roleKeys.has(role.toLowerCase())) {
          add(
            `deployment.roleToRole.${i}.${side}`,
            `"${role}" is not a configured deployment role (${[...roleKeys].join(', ')})`,
          );
        }
      }
    }
  });

  return issues;
}

/** Dashboard results come back keyed by widget id, so a duplicate makes one of
 *  the two unaddressable. */
/** Which component flag decides whether a scope's pages can be reached. */
const EXT_PAGE_COMPONENT: Record<EntityDashboardScope, 'service' | 'instances' | 'endpoints'> = {
  service: 'service',
  instance: 'instances',
  endpoint: 'endpoints',
};

/**
 * The rules that need the whole template in hand: page-id uniqueness,
 * component gating, `serviceFilter` placement, and widget-id uniqueness
 * across every page of one component.
 *
 * The widget-id rule is stricter than the per-array check applied to
 * legacy templates, and deliberately only applies to a component that
 * declares extension pages. Consumers address a widget as
 * `layer + scope + widgetId` (the AI metric catalog, the visualization
 * resolver), so the same id on two pages of one component is ambiguous —
 * but the same id under Service and under Instance stays fine, and a
 * legacy template is not rejected for a collision this feature invented.
 */
/**
 * The rules an entity filter obeys wherever it sits — on an extension
 * page or on the component's default page.
 *
 * `serviceFilter` is legal under ANY entity scope: all three show the
 * service picker, since an Instance or Endpoint page has you pick a
 * service before the entity it is about. The instance fields are not:
 * placed elsewhere they are not merely useless, they ride all the way to
 * the client and are silently ignored, which reads as a filter that does
 * not work.
 */
function checkEntityFilter(
  scope: string,
  base: string,
  filter: {
    serviceFilter?: string;
    instanceFilter?: string;
    instanceAttributes?: Array<{ attribute: string; op: string; value?: string }>;
  },
  add: (path: string, message: string) => void,
): void {
  if (scope !== 'instance' && filter.instanceFilter !== undefined) {
    add(`${base}.instanceFilter`, 'only an Instance page can filter the instance list');
  }
  if (scope !== 'instance' && filter.instanceAttributes !== undefined) {
    add(`${base}.instanceAttributes`, 'only an Instance page can filter by instance attributes');
  }
  const filterIssue = filterPatternIssue(filter.serviceFilter);
  if (filterIssue) add(`${base}.serviceFilter`, filterIssue);
  const instanceIssue = filterPatternIssue(filter.instanceFilter);
  if (instanceIssue) add(`${base}.instanceFilter`, instanceIssue);
  // Conditions AND, so a repeat can only ever be redundant.
  const seen = new Set<string>();
  (filter.instanceAttributes ?? []).forEach((pred, ai) => {
    const key = `${pred.attribute.trim().toLowerCase()}|${pred.op}|${(pred.value ?? '').toLowerCase()}`;
    if (seen.has(key)) add(`${base}.instanceAttributes.${ai}`, `duplicate condition on "${pred.attribute}"`);
    seen.add(key);
  });
}

/** The default page's filters answer to the same rules, and to the same
 *  component gate: a filter under a component that is off narrows a
 *  picker no route reaches. */
function checkDefaultFilters(tpl: PushLayer, add: (path: string, message: string) => void): void {
  const byScope = tpl.dashboardDefaultFilters;
  if (!byScope) return;
  for (const scope of ENTITY_DASHBOARD_SCOPES) {
    const filter = byScope[scope];
    if (!filter) continue;
    const flag = EXT_PAGE_COMPONENT[scope];
    const enabled = flag === 'service' ? tpl.components?.service !== false : !!tpl.components?.[flag];
    if (!enabled) {
      add(`dashboardDefaultFilters.${scope}`, `the ${scope} component is off — its default page has no picker to narrow`);
      continue;
    }
    checkEntityFilter(scope, `dashboardDefaultFilters.${scope}`, filter, add);
  }
}

function checkExtPages(tpl: PushLayer, add: (path: string, message: string) => void): void {
  const byScope = tpl.dashboardExtPages;
  if (!byScope) return;
  for (const scope of ENTITY_DASHBOARD_SCOPES) {
    const pages = byScope[scope];
    if (!pages || pages.length === 0) continue;

    // `service` defaults to ON when the flag is absent — same rule
    // `componentsToCaps` applies — so only an explicit false disables it.
    const flag = EXT_PAGE_COMPONENT[scope];
    const enabled = flag === 'service' ? tpl.components?.service !== false : !!tpl.components?.[flag];
    if (!enabled) {
      add(
        `dashboardExtPages.${scope}`,
        `${pages.length} page(s) declared but the ${flag} component is disabled — they would have no menu row`,
      );
    }

    const seenIds = new Set<string>();
    // Widget id → the page that already claimed it, so the message can
    // name both sides of a collision.
    const widgetOwner = new Map<string, string>();
    // The EFFECTIVE grid, resolved exactly as the runtime resolves it —
    // a scope with no grid of its own falls back to Service's and then to
    // the legacy flat list. Comparing against the literal
    // `dashboards.<scope>` let an Instance page reuse an id that the
    // Instance page really does render, because it was showing Service's
    // widgets. Shared with the renderer so the two cannot drift.
    const effective = defaultGridFor(
      tpl as { dashboards?: Record<string, DashboardWidget[]>; widgets?: DashboardWidget[] },
      scope,
    );
    const where =
      tpl.dashboards?.[scope] !== undefined
        ? `dashboards.${scope}`
        : tpl.dashboards?.service !== undefined
          ? 'dashboards.service'
          : 'widgets';
    const defaultGrid: Array<[DashboardWidget[] | undefined, string]> = [[effective, where]];
    for (const [list, where] of defaultGrid) {
      for (const w of walkWidgets(list)) {
        // First writer wins, so a duplicate INSIDE the default grid keeps
        // pointing at where it was first seen rather than being silently
        // overwritten by its own repeat.
        if (!widgetOwner.has(w.id)) widgetOwner.set(w.id, where);
      }
    }
    pages.forEach((page, pi) => {
      const base = `dashboardExtPages.${scope}.${pi}`;
      if (seenIds.has(page.id)) {
        add(`${base}.id`, `duplicate page id "${page.id}" within ${scope}`);
      }
      seenIds.add(page.id);

      checkEntityFilter(scope, base, page, add);

      for (const w of walkWidgets(page.widgets as DashboardWidget[])) {
        const owner = widgetOwner.get(w.id);
        if (owner) {
          add(
            `${base}.widgets`,
            `widget id "${w.id}" already exists in ${owner} — ids must be unique across all ${scope} pages`,
          );
        } else {
          widgetOwner.set(w.id, base);
        }
      }
    });
  }
}

/**
 * `menuOrder` must name rows this layer actually has, once each.
 *
 * The runtime is lenient — a stale entry is skipped and an unnamed row
 * keeps its default position — so nothing here is required for the menu to
 * render. It is required for the order to MEAN what the operator saved:
 * an entry naming a row that does not exist is an instruction that
 * silently does nothing, and publishing is the last place to say so.
 */
function checkMenuOrder(tpl: PushLayer, add: (path: string, message: string) => void): void {
  const order = tpl.menuOrder;
  if (!order?.length) return;
  const rows = resolveLayerMenuRows({
    // The ONE caps mapping, shared with the menu route — a private copy
    // here would decide row existence differently from the runtime it is
    // validating against.
    caps: componentsToCaps(tpl.components as LayerComponentFlags),
    slots: tpl.slots ?? tpl.aliases ?? {},
    traces: tpl.traces,
    extPages: extPageRefsOf(tpl),
  });
  for (const { path, issue } of menuOrderIssues(order, rows)) {
    const i = order.indexOf(path);
    add(
      `menuOrder.${i}`,
      issue === 'duplicate'
        ? `"${path}" is listed more than once`
        : `"${path}" is not a row this layer exposes (${rows.map((r) => r.path).join(', ')})`,
    );
  }
}

function extPageRefsOf(tpl: PushLayer): LayerExtPages | undefined {
  const src = tpl.dashboardExtPages;
  if (!src) return undefined;
  const out: LayerExtPages = {};
  for (const scope of ENTITY_DASHBOARD_SCOPES) {
    const pages = src[scope];
    if (!pages?.length) continue;
    out[scope] = pages.map((p) => ({ id: p.id, name: p.name }));
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** A stored entity filter that cannot be applied. Only the `/…/` form is
 *  checked — a bare term is a literal substring and cannot be malformed. */
function filterPatternIssue(filter: string | undefined): string | null {
  if (filter === undefined) return null;
  if (!(filter.length > 2 && filter.startsWith('/') && filter.endsWith('/'))) return null;
  const body = filter.slice(1, -1);
  try {
    new RegExp(body);
    return null;
  } catch (e) {
    return `not a valid regular expression: ${e instanceof Error ? e.message : String(e)}`;
  }
}

/**
 * Widget ids within one grid, INCLUDING inside tab panels.
 *
 * A tab panel's leaves share the id space with the grid that holds them:
 * dashboard results come back keyed by id alone, so a nested repeat is as
 * unaddressable as a top-level one. The render path resolves it
 * last-writer-wins and the AI catalog first-match-wins, which is two
 * consumers disagreeing about which widget an id means.
 *
 * Only the cross-PAGE half of this was enforced. A duplicate with both
 * ends inside one default grid, at least one of them nested, published
 * with no issue at all.
 */
function checkWidgetIds(
  widgets: ReadonlyArray<DashboardWidget> | undefined,
  path: string,
  add: (path: string, message: string) => void,
): void {
  const seen = new Set<string>();
  const check = (id: string, where: string): void => {
    if (seen.has(id)) add(where, `duplicate widget id "${id}"`);
    seen.add(id);
  };
  (widgets ?? []).forEach((w, i) => {
    check(w.id, `${path}.${i}.id`);
    if (w.type !== 'tab') return;
    (w.tabs ?? []).forEach((tab, ti) => {
      tab.widgets.forEach((child, ci) => {
        check(child.id, `${path}.${i}.tabs.${ti}.widgets.${ci}.id`);
      });
    });
  });
}

/**
 * Every widget of a layer template with its dotted path: the scope grids, the
 * legacy flat list, the extension pages, and the children of each tab panel.
 * Takes raw content as well as parsed, so a caller can pair the two by path.
 */
export function widgetEntries(tpl: unknown): Array<{ path: string; w: Record<string, unknown> }> {
  const out: Array<{ path: string; w: Record<string, unknown> }> = [];
  if (!isRecord(tpl)) return out;
  const walk = (list: unknown, path: string): void => {
    if (!Array.isArray(list)) return;
    list.forEach((w, i) => {
      if (!isRecord(w)) return;
      out.push({ path: `${path}.${i}`, w });
      if (!Array.isArray(w.tabs)) return;
      w.tabs.forEach((tab, ti) => {
        if (isRecord(tab)) walk(tab.widgets, `${path}.${i}.tabs.${ti}.widgets`);
      });
    });
  };
  const dashboards = isRecord(tpl.dashboards) ? tpl.dashboards : {};
  for (const [scope, list] of Object.entries(dashboards)) walk(list, `dashboards.${scope}`);
  walk(tpl.widgets, 'widgets');
  const extPages = isRecord(tpl.dashboardExtPages) ? tpl.dashboardExtPages : {};
  for (const [scope, pages] of Object.entries(extPages)) {
    if (!Array.isArray(pages)) continue;
    pages.forEach((page, pi) => {
      if (isRecord(page)) walk(page.widgets, `dashboardExtPages.${scope}.${pi}.widgets`);
    });
  }
  return out;
}

/** Only a `record` widget has trace ids for `recordTrace` to place. */
function checkRecordTraces(tpl: PushLayer, add: (path: string, message: string) => void): void {
  for (const { path, w } of widgetEntries(tpl)) {
    if (w.recordTrace !== undefined && w.type !== 'record') {
      add(`${path}.recordTrace`, '`recordTrace` applies to `record` widgets only');
    }
  }
}

/** `showValue` reduces a line's series; on any other type nothing runs it,
 *  and the editor shows no control to take it off again. */
function checkShowValues(tpl: PushLayer, add: (path: string, message: string) => void): void {
  for (const { path, w } of widgetEntries(tpl)) {
    if (w.showValue !== undefined && w.type !== 'line') {
      add(`${path}.showValue`, '`showValue` applies to `line` widgets only');
    }
  }
}

function checkHeader(
  header: PushHeader,
  path: string,
  add: (path: string, message: string) => void,
): void {
  const metricIds = new Set<string>();
  (header.columns ?? []).forEach((c, i) => {
    if (metricIds.has(c.metric)) {
      add(`${path}.columns.${i}.metric`, `duplicate column metric "${c.metric}"`);
    }
    metricIds.add(c.metric);
  });
  // A dangling sort key drops the service list to alphabetical order and costs
  // the over-cap top-N sampling its ranking pass.
  if (header.orderBy && !metricIds.has(header.orderBy)) {
    add(
      `${path}.orderBy`,
      `"${header.orderBy}" is not one of the header columns (${[...metricIds].join(', ') || 'none'})`,
    );
  }
}

function checkRegexRule(
  rule: RegexRule,
  path: string,
  complete: boolean,
  add: (path: string, message: string) => void,
): void {
  const pattern = rule.pattern ?? '';
  try {
    new RegExp(pattern, rule.flags ?? '');
  } catch (err) {
    add(`${path}.pattern`, `invalid regex: ${err instanceof Error ? err.message : err}`);
    return;
  }
  if (!complete) return;
  // Only the DISPLAY capture is required. resolveServiceIdentity reads both
  // (apps/ui/src/utils/serviceName.ts) but explicitly supports the partial
  // case — "capture had display but not cluster" — so a pattern that names
  // only the display group is a legitimate template, not a defect. Without
  // the display capture the rule can never resolve anything: the identity
  // falls through and the dimension silently does nothing. A half-authored
  // pattern is still on its way to that capture, so this is the bundled bar
  // only.
  const displayGroup = rule.displayGroup ?? 'service';
  if (!pattern.includes(`(?<${displayGroup}>`)) {
    add(
      `${path}.displayGroup`,
      `pattern has no named capture "(?<${displayGroup}>…)" — the rule can never match`,
    );
  }
}

const OVERVIEW_WIDGET_TYPES = [
  'metric',
  'topology',
  'section-break',
  'kpi-tile',
  'alarms',
  'metric-composite',
  'calendar-heatmap',
  'ranking',
] as const;

/** Widgets that resolve without a layer binding; every other type needs
 *  `layer` or the loader drops it. */
const OVERVIEW_LAYERLESS_WIDGETS: ReadonlySet<string> = new Set(['section-break', 'alarms']);

/** The bounds the overview editor's own number inputs enforce. The renderer
 *  clamps anything outside them rather than breaking, so these exist to keep a
 *  hand-edited or imported file inside what the editor can express — and
 *  because the publish boundary has always applied them. */
const MAX_OVERVIEW_SPAN = 12;
const MAX_OVERVIEW_LIMIT = 100;
const MAX_OVERVIEW_WIDGETS = 64;

/**
 * The overview schema, built twice from one body at the two completeness bars
 * {@link buildLayerSchemas} describes — same reasoning, same line between
 * MALFORMED and INCOMPLETE.
 *
 * `complete: true` — a bundled FILE: a KPI with no MQE, a metric widget with
 * nothing to query, a blank title. Shipped config that can never render is a
 * defect, so CI fails on it.
 *
 * `complete: false` — content on its way to OAP through the admin PUSH routes.
 * The overview editor produces exactly those holes as ordinary work in
 * progress: "add row" seeds a KPI with `mqe: ""`, choosing a separate ranking
 * metric seeds `rankBy: { mqe: "" }`, removing the last KPI row leaves
 * `kpis: []`, the layer select clears to "— any —", a new dashboard starts
 * with no widgets at all, and every free-text field clears to `""`.
 */
function buildOverviewSchemas(complete: boolean) {
  /** Free text that means nothing when empty. */
  const text = complete ? z.string().min(1) : z.string();

  /** Overview KPI. `source: 'service-count'` reads the layer's service count
   *  and carries no MQE; every other KPI needs one (the loader DROPS a KPI
   *  that has neither). */
  const kpi = z
    .object({
      label: text,
      mqe: text.optional(),
      unit: z.string().optional(),
      aggregation: aggregationSchema.optional(),
      rangeTotal: z.boolean().optional(),
      style: z.enum(['number', 'progress-bar']).optional(),
      max: z.number().positive().optional(),
      source: z.enum(['mqe', 'service-count']).optional(),
    })
    .strict()
    .superRefine((k, ctx) => {
      // A progress bar with no ceiling has no length to draw. The editor seeds
      // `max` the moment the style is picked, so this holds at BOTH bars.
      if (k.style === 'progress-bar' && k.max === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['max'],
          message: 'a progress-bar KPI requires `max`',
        });
      }
      if (!complete) return;
      if ((k.source ?? 'mqe') === 'mqe' && !k.mqe) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['mqe'],
          message: 'an mqe-source KPI requires a non-empty `mqe`',
        });
      }
    });

  const widget = z
    .object({
      id: z.string().min(1),
      title: text,
      tip: z.string().optional(),
      layer: text.optional(),
      type: z.enum(OVERVIEW_WIDGET_TYPES),
      mqe: text.optional(),
      unit: z.string().optional(),
      aggregation: aggregationSchema.optional(),
      cols: z.number().int().positive().optional(),
      kpis: (complete ? z.array(kpi).min(1) : z.array(kpi)).optional(),
      showCount: z.boolean().optional(),
      aggregateOnPage: z.boolean().optional(),
      limit: z.number().int().positive().max(MAX_OVERVIEW_LIMIT).optional(),
      rankBy: z
        .object({ kpi: z.number().int().min(0).optional(), mqe: text.optional() })
        .strict()
        .optional(),
      windowDays: z
        .number()
        .int()
        .min(CALENDAR_HEATMAP_WINDOW_DAYS_MIN)
        .max(CALENDAR_HEATMAP_WINDOW_DAYS_MAX)
        .optional(),
      resolution: z.enum(['auto', 'hour', 'day']).optional(),
      compareTo: z.boolean().optional(),
      rangeTotal: z.boolean().optional(),
      span: z.number().int().positive().max(MAX_OVERVIEW_SPAN).optional(),
      rowSpan: z.number().int().positive().max(MAX_OVERVIEW_SPAN).optional(),
    })
    .strict()
    .superRefine((w, ctx) => {
      const issue = (path: string, message: string): void => {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });
      };
      // Bundled bar only: what the renderer actually reads per type. A widget
      // missing its payload field fires no query and renders a permanently
      // empty cell — shipped that way it is a defect, half-authored it is the
      // state the editor leaves between two keystrokes.
      if (!complete) return;
      if (!OVERVIEW_LAYERLESS_WIDGETS.has(w.type) && !w.layer) {
        issue('layer', `a "${w.type}" widget requires a \`layer\``);
      }
      if ((w.type === 'metric' || w.type === 'calendar-heatmap' || w.type === 'ranking') && !w.mqe) {
        issue('mqe', `a "${w.type}" widget requires an \`mqe\``);
      }
      if (w.type === 'ranking' && w.limit !== undefined && w.limit > LANDING_TOP_N_MAX) {
        issue('limit', `a "ranking" widget lists at most ${LANDING_TOP_N_MAX} services`);
      }
      if ((w.type === 'kpi-tile' || w.type === 'metric-composite') && !w.kpis) {
        issue('kpis', `a "${w.type}" widget requires \`kpis\``);
      }
      if (OVERVIEW_LAYERLESS_WIDGETS.has(w.type) && w.kpis) {
        issue('kpis', `a "${w.type}" widget renders no kpis`);
      }
    });

  return z
    .object({
      id: z.string().min(1),
      title: text,
      description: z.string().optional(),
      visibility: z.enum(['public', 'operate']).optional(),
      icon: text.optional(),
      order: z.number().optional(),
      layers: z.array(text).optional(),
      widgets: z
        .array(widget)
        .max(MAX_OVERVIEW_WIDGETS, `more widgets than one overview page renders (max ${MAX_OVERVIEW_WIDGETS})`),
    })
    .strict();
}

export const overviewTemplateSchema = buildOverviewSchemas(true);

/**
 * Overview content as the admin PUSH boundary accepts it — the counterpart of
 * {@link layerTemplatePushSchema}, and for the same reason: `POST
 * /api/admin/templates/save` is the step that makes a dashboard everyone's, so
 * a hand-edited or imported one is rejected per-field there instead of being
 * stored and breaking that page for every user.
 *
 * It validates FORMAT, and deliberately NOT completeness. A dashboard with a
 * blank title, a widget with no `layer` or no MQE, a KPI list that is empty or
 * whose rows carry no expression yet — all publish. That is the product
 * decision, not an oversight: the editor is the only way most operators author
 * a dashboard, half-authored is the normal state between two sessions of work,
 * and a boundary that refused it would stop an operator from saving their own
 * work in progress. An incomplete widget renders as an empty cell and can be
 * finished later; a malformed one takes the page down for everyone, which is
 * the only line drawn here.
 *
 * `apps/bff/src/http/admin/template-sync.test.ts` pins that with a payload of
 * exactly those holes. Do not "fix" this into a completeness gate — tightening
 * it is a product change, and the tests will say so.
 */
export const overviewTemplatePushSchema = buildOverviewSchemas(false);

/**
 * The settings templates: the alarm pages, and the two halves of Global
 * Defaults. Unlike dashboards, each is written whole by one admin page, so
 * completeness IS the contract here and a partial object is a malformed one,
 * not work in progress.
 *
 * `.strict()` is the load-bearing part: without it these rows are an
 * unvalidated JSON store that every signed-in user reads back.
 */
/** These bounds are not new: the alarms config route enforced them until the
 *  config moved to OAP, and they were lost in that move. The admin page still
 *  applies them (an 8-pin cap, three fixed window choices, a 10–500 fetch
 *  range), so a stored value outside them is one no operator could author
 *  through the UI — and `pinnedLayers` is the one with no read-side backstop:
 *  each entry renders a KPI tile and a list tab, so blanks and overflow reach
 *  the page. */
export const ALARMS_WINDOW_CHOICES_MS = [20 * 60_000, 2 * 60 * 60_000, 4 * 60 * 60_000] as const;
const MAX_PINNED_LAYERS = 8;
const OVERVIEW_ALARMS_LIMIT_MIN = 10;
const OVERVIEW_ALARMS_LIMIT_MAX = 500;

/** `.min(1)` counts characters, so `"   "` satisfies it. These are REFINEMENTS
 *  rather than `.trim()` transforms on purpose: the publish route stores the
 *  caller's original object, not zod's parsed output, so a transform would
 *  bless a value that is not the one persisted. */
const nonBlank = z.string().refine((v) => v.trim().length > 0, { message: 'must not be blank' });

const alarmsWindowSchema = z
  .number()
  .int()
  .refine((v) => (ALARMS_WINDOW_CHOICES_MS as readonly number[]).includes(v), {
    message: `must be one of the alarm-page windows: ${ALARMS_WINDOW_CHOICES_MS.join(', ')} ms`,
  });

/** One pin, as a grant qualifies a verb. A malformed one is refused rather
 *  than read as its layer alone: that would widen the tile to the whole layer. */
const alarmPinSchema = z.string().refine((v) => parseAlarmPin(v) !== null, {
  message: 'must be a layer key, optionally with service groups: GENERAL, or GENERAL[payments, -]',
});

/** A pin with its layer as Horizon addresses it. Two spellings of one layer
 *  (`general`, `CACHE` for `VIRTUAL_CACHE`) are the same pin. */
export function parseCanonicalAlarmPin(text: string): AlarmPin | null {
  const pin = parseAlarmPin(text);
  return pin ? { ...pin, layer: canonicalLayerKey(pin.layer) } : null;
}

function alarmPinsSchema(min: number) {
  return z
    .array(alarmPinSchema)
    .min(min, 'must pin at least one layer')
    .max(MAX_PINNED_LAYERS)
    .superRefine((pins, ctx) => {
      const seen = new Set<string>();
      pins.forEach((p, i) => {
        const pin = parseCanonicalAlarmPin(p);
        if (pin === null) return;
        const key = alarmPinKey(pin);
        if (seen.has(key)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [i], message: `"${p}" is pinned twice` });
        seen.add(key);
      });
    });
}

/** `horizon.alert.default` — the default alarm page, which also sizes the
 *  sidebar badge's window and the overview alarms widget. */
export const alertDefaultTemplateSchema = z
  .object({
    pinnedLayers: alarmPinsSchema(0),
    defaultWindowMs: alarmsWindowSchema,
    overviewAlarmsLimit: z
      .number()
      .int()
      .min(OVERVIEW_ALARMS_LIMIT_MIN)
      .max(OVERVIEW_ALARMS_LIMIT_MAX),
  })
  .strict();

const ALERT_PAGE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** The default page's key, and the key it had before named pages existed. */
const RESERVED_ALERT_PAGE_IDS: readonly string[] = [ALERT_DEFAULT_KEY, ALERT_RETIRED_KEY];
export const ALERT_PAGE_DEFAULT_ORDER = 1000;

/** `horizon.alert.<id>` — a named alarm page. Its `id` is the row's key. */
export const alertPageTemplateSchema = z
  .object({
    id: z
      .string()
      .regex(ALERT_PAGE_ID_RE, 'must be 1–64 characters of a-z, 0-9, "_" and "-", starting with a letter or digit')
      .refine((v) => !RESERVED_ALERT_PAGE_IDS.includes(v), { message: 'is reserved for the default alarm page' }),
    title: z
      .string()
      .max(64)
      .refine((v) => v.trim().length > 0, { message: 'must not be blank' }),
    order: z.number().int().min(0).max(1_000_000).optional(),
    pinnedLayers: alarmPinsSchema(1),
    defaultWindowMs: alarmsWindowSchema.optional(),
  })
  .strict();

/** The schema an `alert` row is held to, by its key. */
export function alertTemplateSchemaFor(key: string): ZodType {
  return key === ALERT_DEFAULT_KEY ? alertDefaultTemplateSchema : alertPageTemplateSchema;
}

/** The theme id set lives in the UI (`AVAILABLE_THEMES`), which resolves an
 *  unknown id to the default — so the BFF pins the shape and leaves the value
 *  to the one place that owns the list. */
export const themeTemplateSchema = z.object({ themeId: nonBlank }).strict();

/** 31 days, the same ceiling the UI applies to a locally-stored override. */
const MAX_DEFAULT_WINDOW_MINUTES = 60 * 24 * 31;

export const timeDefaultsTemplateSchema = z
  .object({
    defaultWindowMinutes: z.number().int().positive().max(MAX_DEFAULT_WINDOW_MINUTES),
  })
  .strict();
