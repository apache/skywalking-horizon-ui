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

import { describe, it, expect, vi, beforeEach } from 'vitest';

// vi.mock is hoisted above const declarations, so the factories must be
// self-contained; the mocked fns are pulled back in via import + cast below.
vi.mock('../../../../logic/dashboard/run.js', () => ({ runWidgets: vi.fn() }));
vi.mock('../../../../logic/oap/hierarchy.js', () => ({ getServiceHierarchy: vi.fn() }));
// The map tools now call the shared logic/oap builders (the same fan-out the
// layer routes use) and attach the response as spec.replayData.
vi.mock('../../../../logic/oap/service-topology.js', () => ({ buildServiceTopology: vi.fn() }));
vi.mock('../../../../logic/oap/instance-topology.js', () => ({ buildInstanceTopology: vi.fn() }));
vi.mock('../../../../logic/oap/deployment.js', () => ({ buildDeployment: vi.fn() }));
vi.mock('../../../../logic/oap/endpoint-dependency.js', () => ({ buildEndpointDependency: vi.fn() }));
vi.mock('../../../../logic/layers/effective.js', () => ({ resolveEffectiveLayer: vi.fn() }));
// Only the map CONFIG resolvers are stubbed. The widget resolvers stay
// REAL so `show_widget`'s lookup runs the same whole-scope enumeration
// production does — stubbing it would prove the stub, not the resolution.
vi.mock('../../../../logic/layers/loader.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../logic/layers/loader.js')>()),
  topologyConfigFor: vi.fn(() => ({ nodeMetrics: [], linkServerMetrics: [], linkClientMetrics: [] })),
  deploymentConfigFor: vi.fn(() => null),
  instanceTopologyConfigFor: vi.fn(() => ({ nodeMetrics: [], linkServerMetrics: [], linkClientMetrics: [] })),
  endpointDependencyConfigFor: vi.fn(() => ({ nodeMetrics: [], linkMetrics: [] })),
}));
// Catalog resolves the service row (id + normal) used to build the entity.
vi.mock('../../../../logic/services/service-layer-catalog.js', () => ({
  serviceLayerCatalog: () => ({
    get: () =>
      Promise.resolve({
        byLayer: new Map([
          [
            'GENERAL',
            [
              { name: 'agent::songs', id: 'svc-1', normal: true },
              { name: 'agent::gateway', id: 'svc-2', normal: true },
            ],
          ],
        ]),
      }),
  }),
}));

import { visualizationTools } from './tools.js';
import { forgetStreamAvailability } from '../../../../client/stream-query.js';
import { runWidgets } from '../../../../logic/dashboard/run.js';
import { getServiceHierarchy } from '../../../../logic/oap/hierarchy.js';
import { buildServiceTopology } from '../../../../logic/oap/service-topology.js';
import { buildInstanceTopology } from '../../../../logic/oap/instance-topology.js';
import { resolveEffectiveLayer } from '../../../../logic/layers/effective.js';
import type { ToolContext } from '../../tool-context.js';
import type { StructuredToolInterface } from '@langchain/core/tools';
import { RequestAccess } from '../../../../rbac/request-access.js';
import { SessionAccess } from '../../../../rbac/layer-access.js';
import { ServiceLookupUnavailable, type ServiceIdentityResolver } from '../../../../logic/services/service-identity.js';

const runWidgetsMock = runWidgets as unknown as ReturnType<typeof vi.fn>;
const getHierarchy = getServiceHierarchy as unknown as ReturnType<typeof vi.fn>;
const buildTopo = buildServiceTopology as unknown as ReturnType<typeof vi.fn>;
const buildInstTopo = buildInstanceTopology as unknown as ReturnType<typeof vi.fn>;
const resolveEff = resolveEffectiveLayer as unknown as ReturnType<typeof vi.fn>;

function mockCtx(hasVerb = true) {
  const emitFigure = vi.fn();
  const emitHierarchy = vi.fn();
  const emitTopology = vi.fn();
  const emitInstanceTopology = vi.fn();
  const emitDeployment = vi.fn();
  const emitEndpointDependency = vi.fn();
  const ctx = {
    hasVerb: () => hasVerb,
    emitFigure,
    emitHierarchy,
    emitTopology,
    emitInstanceTopology,
    emitDeployment,
    emitEndpointDependency,
    opts: {},
    config: { current: { performance: {} } },
    uiTemplateClient: () => ({}),
    fetch: undefined,
    window: {},
    range: { startMs: 0, endMs: 600_000, step: 'MINUTE' },
    bulkSize: 5,
  } as unknown as ToolContext;
  return { ctx, emitFigure, emitHierarchy, emitTopology, emitInstanceTopology, emitDeployment, emitEndpointDependency };
}
function byName(ctx: ToolContext): Record<string, StructuredToolInterface> {
  const map: Record<string, StructuredToolInterface> = {};
  for (const tl of visualizationTools(ctx)) map[tl.name] = tl;
  return map;
}
const base = { title: 'T', layer: 'GENERAL', service: 'agent::songs' };

/** A widget an operator added on an EXTENSION page only — absent from
 *  `dashboards.service`, so it is reachable solely through the whole-scope
 *  enumeration `show_widget` performs. */
const extPageTemplate = {
  key: 'GENERAL',
  dashboards: { service: [{ id: 'service_load', type: 'line', title: 'Load', expressions: ['service_cpm'] }] },
  dashboardExtPages: {
    service: [
      {
        id: 'runtime',
        name: 'Runtime',
        widgets: [
          {
            id: 'jvm_heap',
            type: 'line',
            title: 'JVM heap',
            expressions: ['instance_jvm_memory_heap'],
            unit: 'MB',
            tip: 'Heap after the last GC',
          },
        ],
      },
    ],
  },
};

beforeEach(() => {
  runWidgetsMock.mockReset();
  getHierarchy.mockReset();
  buildTopo.mockReset();
  buildInstTopo.mockReset();
  resolveEff.mockReset();
  // Default: template store reachable, layer resolves to an (empty) template.
  resolveEff.mockResolvedValue({ blocked: false, template: {} });
});

describe('visualization render tools', () => {
  it('denies without metrics:read and never runs a widget', async () => {
    const out = String(await byName(mockCtx(false).ctx).show_figure.invoke({ ...base, type: 'line', expressions: ['x'] }));
    expect(out).toMatch(/permission|metrics:read/i);
    expect(runWidgetsMock).not.toHaveBeenCalled();
  });

  it('rejects the impossible instance×endpoint scope before touching OAP', async () => {
    const out = String(
      await byName(mockCtx().ctx).show_figure.invoke({ ...base, type: 'line', expressions: ['x'], instance: 'i', endpoint: 'e' }),
    );
    expect(out).toMatch(/invalid scope/i);
    expect(runWidgetsMock).not.toHaveBeenCalled();
  });

  it('summarizes a card as a scalar and a line as a series', async () => {
    const tools = byName(mockCtx().ctx);
    runWidgetsMock.mockResolvedValueOnce({ widgets: [{ id: 'ai_fig', value: 42 }] });
    expect(String(await tools.show_figure.invoke({ ...base, type: 'card', expressions: ['latest(x)'] }))).toContain('value ≈ 42');
    runWidgetsMock.mockResolvedValueOnce({ widgets: [{ id: 'ai_fig', series: [{ data: [1, 2, 3] }] }] });
    const lineOut = String(await tools.show_figure.invoke({ ...base, type: 'line', expressions: ['x'] }));
    expect(lineOut).toContain('1 series');
    expect(lineOut).toContain('3 points');
    expect(lineOut).toContain('last ≈ 3');
  });

  /**
   * A status-code widget sends five series and the first one — 1xx — is usually
   * all nulls. Summarising series[0] alone announced "last ≈ n/a" for a widget
   * carrying real traffic on the other four, and that sentence is what an agent
   * reads before it opens the payload.
   */
  it('summarizes a multi-series line across every series, not just the first', async () => {
    const tools = byName(mockCtx().ctx);
    runWidgetsMock.mockResolvedValueOnce({
      widgets: [{ id: 'ai_fig', series: [{ data: [null, null, null] }, { data: [7, 8, 9] }] }],
    });
    const out = String(await tools.show_figure.invoke({ ...base, type: 'line', expressions: ['a', 'b'] }));
    expect(out).toContain('2 series');
    expect(out).toContain('1 with values');
    expect(out).toContain('3 points');
    expect(out).toContain('last ≈ 9');
    expect(out).not.toContain('n/a');
  });

  it('show_hierarchy orders layers request-near first (level DESC) and keeps the focus', async () => {
    getHierarchy.mockResolvedValue({
      reachable: true,
      error: null,
      levels: [
        { layer: 'GENERAL', level: 5 },
        { layer: 'K8S_SERVICE', level: 1 },
      ],
      // Returned infra-first; the tool must re-order to request-near first.
      peers: [
        { layer: 'K8S_SERVICE', services: [{ id: 'k1', name: 'songs.default', normal: true, role: 'upper' }] },
        { layer: 'GENERAL', services: [{ id: 'svc-1', name: 'agent::songs', normal: true, role: 'self' }] },
      ],
    });
    const { ctx, emitHierarchy } = mockCtx();
    await byName(ctx).show_hierarchy.invoke({ layer: 'GENERAL', service: 'agent::songs' });
    expect(getHierarchy).toHaveBeenCalledWith(expect.anything(), 'svc-1', 'GENERAL', undefined);
    const spec = emitHierarchy.mock.calls[0][0] as {
      groups: Array<{ layer: string; peers: Array<{ role: string }> }>;
      replayData?: unknown;
    };
    expect(spec.groups.map((g) => g.layer)).toEqual(['GENERAL', 'K8S_SERVICE']);
    expect(spec.groups[0].peers[0].role).toBe('self');
    // Reachable ⇒ the raw hierarchy rides along as the seed for static replay.
    expect(spec.replayData).toBeDefined();
  });

  it('show_topology emits the ego graph + snapshot', async () => {
    buildTopo.mockResolvedValue({
      layer: 'GENERAL',
      service: 'svc-1',
      depth: 1,
      reachable: true,
      generatedAt: 0,
      config: {
        nodeMetrics: [{ id: 'sla', label: 'SLA', unit: '%' }],
        linkServerMetrics: [{ id: 'cpm', label: 'Load', unit: 'rpm' }],
        linkClientMetrics: [],
      },
      nodes: [
        { id: 'svc-1', name: 'agent::songs', type: null, isReal: true, layers: ['GENERAL'], metrics: { sla: 100 } },
        { id: 'gw', name: 'agent::gateway', type: 'Tomcat', isReal: true, layers: ['GENERAL'], metrics: { sla: 99 } },
        { id: 'db', name: 'localhost:3306', type: 'mysql', isReal: false, layers: ['VIRTUAL_DATABASE'], metrics: {} },
      ],
      calls: [
        { id: 'c1', source: 'gw', target: 'svc-1', serverMetrics: { cpm: 5 }, clientMetrics: {}, serverMetricSeries: {}, clientMetricSeries: {} },
        { id: 'c2', source: 'svc-1', target: 'db', serverMetrics: { cpm: 2 }, clientMetrics: {}, serverMetricSeries: {}, clientMetricSeries: {} },
      ],
    });
    const { ctx, emitTopology } = mockCtx();
    const out = String(await byName(ctx).show_topology.invoke({ layer: 'GENERAL', service: 'agent::songs' }));
    expect(buildTopo).toHaveBeenCalledWith(expect.objectContaining({ layerKey: 'GENERAL', serviceArg: 'svc-1' }));
    const spec = emitTopology.mock.calls[0][0] as {
      upstream: Array<{ name: string }>;
      downstream: Array<{ name: string; isReal: boolean }>;
      replayData?: unknown;
    };
    // call target === focus ⇒ its source is upstream; call source === focus ⇒ downstream.
    expect(spec.upstream[0].name).toBe('agent::gateway');
    expect(spec.downstream[0].isReal).toBe(false);
    expect(spec.replayData).toBeDefined();
    expect(out).toMatch(/upstream caller/i);
  });

  /**
   * TWO hops for a named subset, ONE for the whole layer.
   *
   * Naming services already tells you who they are; one hop only adds who they
   * touch, which is the answer you started with. The second hop is where the
   * rest of the path shows up. The layer map needs no second hop — every
   * service is already a seed, so another hop can only pull in inferred peers.
   */
  it('walks two hops for a named subset, and one for the whole layer', async () => {
    const graph = {
      layer: 'GENERAL', service: 'svc-1', depth: 1, reachable: true, generatedAt: 0,
      config: { nodeMetrics: [], linkServerMetrics: [], linkClientMetrics: [] },
      nodes: [], calls: [],
    };
    buildTopo.mockResolvedValue(graph);
    const { ctx } = mockCtx();
    await byName(ctx).show_topology.invoke({ layer: 'GENERAL', service: 'agent::songs' });
    expect(buildTopo).toHaveBeenLastCalledWith(expect.objectContaining({ depth: 2 }));

    await byName(ctx).show_layer_topology.invoke({ layer: 'GENERAL' });
    expect(buildTopo).toHaveBeenLastCalledWith(expect.objectContaining({ depth: 1, serviceArg: '' }));
  });

  it('honours an explicit depth, and refuses one past the bound', async () => {
    buildTopo.mockResolvedValue({
      layer: 'GENERAL', service: 'svc-1', depth: 1, reachable: true, generatedAt: 0,
      config: { nodeMetrics: [], linkServerMetrics: [], linkClientMetrics: [] },
      nodes: [], calls: [],
    });
    const { ctx } = mockCtx();
    await byName(ctx).show_topology.invoke({ layer: 'GENERAL', service: 'agent::songs', depth: 3 });
    expect(buildTopo).toHaveBeenLastCalledWith(expect.objectContaining({ depth: 3 }));
    // The schema is the guard, so a value past the bound never reaches the
    // handler — the advertised range and the enforced one are the same range.
    await expect(
      byName(ctx).show_topology.invoke({ layer: 'GENERAL', service: 'agent::songs', depth: 99 }),
    ).rejects.toThrow(/expected number to be <=3/);
  });

  // Several seeds go to the builder comma-joined, which is how it takes more
  // than one — two services that call each other belong in ONE graph.
  it('seeds several services into one graph', async () => {
    buildTopo.mockResolvedValue({
      layer: 'GENERAL', service: 'svc-1', depth: 1, reachable: true, generatedAt: 0,
      config: { nodeMetrics: [], linkServerMetrics: [], linkClientMetrics: [] },
      nodes: [], calls: [],
    });
    const { ctx } = mockCtx();
    await byName(ctx).show_topology.invoke({ layer: 'GENERAL', services: ['agent::songs', 'agent::gateway'] });
    expect(buildTopo).toHaveBeenLastCalledWith(expect.objectContaining({ serviceArg: 'svc-1,svc-2' }));
  });

  it('show_topology still carries the snapshot on an unreachable read (frozen replay of the no-value state)', async () => {
    buildTopo.mockResolvedValue({
      layer: 'GENERAL', service: 'svc-1', depth: 1, reachable: false, generatedAt: 0,
      config: { nodeMetrics: [], linkServerMetrics: [], linkClientMetrics: [] },
      nodes: [], calls: [], error: 'oap down',
    });
    const { ctx, emitTopology } = mockCtx();
    const out = String(await byName(ctx).show_topology.invoke({ layer: 'GENERAL', service: 'agent::songs' }));
    const spec = emitTopology.mock.calls[0][0] as { replayData?: { reachable?: boolean } };
    // Always frozen — the block replays the captured (unreachable) state, never re-queries.
    expect(spec.replayData).toBeDefined();
    expect(spec.replayData?.reachable).toBe(false);
    expect(out).toMatch(/unreachable/i);
  });

  it('show_instance_topology resolves BOTH services and emits client=source, server=dest with a snapshot', async () => {
    buildInstTopo.mockResolvedValue({
      reachable: true,
      nodes: [{ id: 'i1', name: 'gw-1', serviceId: 'svc-2', serviceName: 'agent::gateway', isReal: true, metrics: {} }],
      calls: [],
      config: { nodeMetrics: [], linkServerMetrics: [], linkClientMetrics: [] },
      clientServiceName: 'agent::gateway',
      serverServiceName: 'agent::songs',
    });
    const { ctx, emitInstanceTopology } = mockCtx();
    const out = String(
      await byName(ctx).show_instance_topology.invoke({
        layer: 'GENERAL',
        sourceService: 'agent::gateway',
        destService: 'agent::songs',
      }),
    );
    const spec = emitInstanceTopology.mock.calls[0][0] as {
      clientService: string;
      clientServiceId: string;
      serverService: string;
      serverServiceId: string;
      windowMinutes?: number;
      replayData?: unknown;
    };
    // source → client, dest → server (must NOT be swapped).
    expect(spec.clientService).toBe('agent::gateway');
    expect(spec.clientServiceId).toBe('svc-2');
    expect(spec.serverService).toBe('agent::songs');
    expect(spec.serverServiceId).toBe('svc-1');
    expect(spec.windowMinutes).toBe(10); // (endMs 600_000 - 0) / 60_000
    expect(spec.replayData).toBeDefined();
    expect(out).toContain('agent::gateway');
  });

  it('show_instance_topology fails cleanly on an unknown source or dest and never emits', async () => {
    const { ctx, emitInstanceTopology } = mockCtx();
    const tools = byName(ctx);
    const badSrc = String(
      await tools.show_instance_topology.invoke({ layer: 'GENERAL', sourceService: 'nope', destService: 'agent::songs' }),
    );
    expect(badSrc).toMatch(/unknown source/i);
    const badDst = String(
      await tools.show_instance_topology.invoke({ layer: 'GENERAL', sourceService: 'agent::songs', destService: 'nope' }),
    );
    expect(badDst).toMatch(/unknown dest/i);
    expect(emitInstanceTopology).not.toHaveBeenCalled();
  });

  it('show_instance_topology denies without topology:read', async () => {
    const { ctx, emitInstanceTopology } = mockCtx(false);
    const out = String(
      await byName(ctx).show_instance_topology.invoke({
        layer: 'GENERAL',
        sourceService: 'agent::gateway',
        destService: 'agent::songs',
      }),
    );
    expect(out).toMatch(/permission|topology:read/i);
    expect(emitInstanceTopology).not.toHaveBeenCalled();
  });

  it('show_widget renders a widget that lives ONLY on an extension page', async () => {
    resolveEff.mockResolvedValue({ blocked: false, template: extPageTemplate });
    runWidgetsMock.mockResolvedValueOnce({ widgets: [{ id: 'jvm_heap', series: [{ data: [1, 2] }] }] });
    const { ctx, emitFigure } = mockCtx();
    const out = String(
      await byName(ctx).show_widget.invoke({ layer: 'GENERAL', service: 'agent::songs', widgetId: 'jvm_heap' }),
    );
    // The default grid holds only `service_load`, so finding this one is
    // what proves the lookup enumerates the extension pages — and it
    // arrives with the template's own config rather than a rebuilt spec.
    expect(runWidgetsMock).toHaveBeenCalledWith(
      [expect.objectContaining({ id: 'jvm_heap', unit: 'MB', tip: 'Heap after the last GC' })],
      expect.objectContaining({ service: 'agent::songs', serviceId: 'svc-1', scope: 'service' }),
      expect.anything(),
      expect.anything(),
    );
    const fig = emitFigure.mock.calls[0]![0] as { title: string; figures: Array<{ spec: { unit?: string } }> };
    expect(fig.title).toBe('JVM heap');
    expect(fig.figures[0]!.spec.unit).toBe('MB');
    expect(out).toContain('Heap after the last GC');
  });

  it('show_widget reports an unknown widget id without running anything', async () => {
    resolveEff.mockResolvedValue({ blocked: false, template: extPageTemplate });
    const { ctx, emitFigure } = mockCtx();
    const out = String(
      await byName(ctx).show_widget.invoke({ layer: 'GENERAL', service: 'agent::songs', widgetId: 'nope' }),
    );
    expect(out).toMatch(/no widget "nope"/i);
    expect(runWidgetsMock).not.toHaveBeenCalled();
    expect(emitFigure).not.toHaveBeenCalled();
  });
});

describe('show_traces', () => {
  const span = { traceId: 't1', segmentId: 's1', spanId: 0, parentSpanId: -1, refs: [], startTime: 1, endTime: 5, endpointName: '/a', isError: false };

  const callee = { ...span, segmentId: 's2', refs: [{ traceId: 't1' }], startTime: 2, endTime: 4, endpointName: '/b', isError: true };

  /** Draws the traces of an OAP whose stream answers with `lines`. */
  async function draw(byId: unknown[], ...lines: unknown[]) {
    forgetStreamAvailability();
    const readById = vi.fn();
    const emitTraces = vi.fn();
    const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      if (String(url).endsWith('/query/stream/traces')) {
        return new Response(lines.map((l) => `${JSON.stringify(l)}\n`).join(''), { headers: { 'content-type': 'application/x-ndjson' } });
      }
      readById((JSON.parse(String(init?.body)) as { variables: unknown }).variables);
      return Response.json({ data: { trace: { spans: byId } } });
    };
    const { ctx } = mockCtx();
    Object.assign(ctx, {
      emitTraces,
      opts: { queryUrl: 'http://oap.test', timeoutMs: 1_000, fetch },
      config: { current: { oap: { queryUrl: 'http://oap.test', timeoutMs: 1_000 }, performance: { limits: { maxPageSize: { traces: 10 } } } } },
      fetch: () => Promise.reject(new Error('no time info')),
    });
    const said = String(await byName(ctx).show_traces.invoke({ layer: 'GENERAL', service: 'agent::songs' }));
    const [spec] = emitTraces.mock.calls[0] as [{ replayData: { native: { traces: Array<{ spans?: unknown[]; endpointNames: string[]; duration: number; isError: boolean }> } } }];
    return { said, readById, traces: spec.replayData.native.traces };
  }

  it('captures the spans the list brought, and says when the list is not complete', async () => {
    const whole = { header: { idsMayRepeat: false } };
    const cut = await draw([], whole, { trace: { traceId: 't1', spans: [span] } }, { error: { status: 500, detail: 'storage is gone' } });
    expect(cut.traces.map((t) => t.spans?.length)).toEqual([1]);
    expect(cut.readById).not.toHaveBeenCalled();
    expect(cut.said).toContain('The list is incomplete: OAP stopped before the end (storage is gone).');
  });

  it('reads a trace that may lie in two storage stages, and sums up its row from all of it', async () => {
    const twoStages = { header: { idsMayRepeat: true } };
    const drawn = await draw([span, callee], twoStages, { trace: { traceId: 't1', spans: [callee] } }, { trailer: { rows: 1, completion: 'LIMIT_REACHED' } });
    expect(drawn.readById).toHaveBeenCalledTimes(1);
    expect(drawn.traces).toMatchObject([{ endpointNames: ['/a'], duration: 4, isError: true, spans: [span, callee] }]);
    expect(drawn.said).not.toContain('incomplete');
  });

  it('leaves a trace it could not read without spans, rather than with none', async () => {
    const drawn = await draw([], { header: { idsMayRepeat: true } }, { trace: { traceId: 't1', spans: [callee] } }, { trailer: { rows: 1, completion: 'LIMIT_REACHED' } });
    expect(drawn.readById).toHaveBeenCalledTimes(1);
    expect(drawn.traces[0]).not.toHaveProperty('spans');
  });
});

describe('a tool never claims the call drew something', () => {
  /**
   * "Rendered X" is true in the chat panel, where calling the tool streams a
   * block, and FALSE over MCP, where nothing is drawn until the client fetches
   * the renderer and runs it. An agent asked for a chart read that word off the
   * tool's own reply and told its operator "Rendered above" over a terminal
   * that showed no chart — the one thing the presentation prompt forbids, said
   * because the tool said it first.
   *
   * Tool text is shared by both surfaces, so it may only state what is true on
   * both: what was CAPTURED.
   */
  it('says captured, not rendered, in every tool reply', async () => {
    const { readFileSync } = await import('node:fs');
    const { readdirSync } = await import('node:fs');
    const dir = new URL('../', import.meta.url);
    const offenders: string[] = [];
    for (const skill of readdirSync(dir)) {
      let src: string;
      try {
        src = readFileSync(new URL(`${skill}/tools.ts`, dir), 'utf8');
      } catch {
        continue;
      }
      for (const m of src.matchAll(/`[^`]*\bRendered\b[^`]*`/g)) offenders.push(`${skill}: ${m[0].slice(0, 60)}`);
    }
    expect(offenders).toEqual([]);
  });
});

describe('a layer-limited caller draws only services it may read', () => {
  const songs = { id: 'svc-1', name: 'agent::songs', normal: true, group: 'agent', layers: ['GENERAL'] };
  const resolver = {
    byId: async (id: string) => (id === songs.id ? songs : null),
    byName: async (name: string) => (name === songs.name ? [songs] : null),
  } as unknown as ServiceIdentityResolver;
  const facts = { isOperate: () => false, canonical: (l: string) => l.toUpperCase() };
  const limitedCtx = (grants: string[]) => {
    const m = mockCtx(false);
    (m.ctx as { access?: RequestAccess }).access = new RequestAccess(new SessionAccess(grants, undefined, facts), resolver);
    return m;
  };

  it('draws a service of its own group', async () => {
    runWidgetsMock.mockResolvedValue({ widgets: [{ id: 'ai_fig', value: 1 }] });
    const m = limitedCtx(['metrics:read@GENERAL[agent]']);
    await byName(m.ctx).show_figure.invoke({ ...base, type: 'card', expressions: ['x'] });
    expect(m.emitFigure).toHaveBeenCalledOnce();
  });

  it('refuses an empty or padded service name before reading anything', async () => {
    const m = limitedCtx(['metrics:read@GENERAL[agent]']);
    for (const service of ['', ' agent::songs', '\u0000', 'agent::songs\uDC00']) {
      const out = String(await byName(m.ctx).show_figure.invoke({ ...base, service, type: 'card', expressions: ['x'] }));
      expect(out).toMatch(/exactly as list_services returns it/);
    }
    expect(runWidgetsMock).not.toHaveBeenCalled();
  });

  it('refuses another group before reading or emitting anything', async () => {
    const m = limitedCtx(['metrics:read@GENERAL[payments]']);
    const out = String(await byName(m.ctx).show_figure.invoke({ ...base, type: 'card', expressions: ['x'] }));
    expect(out).toMatch(/^Permission denied:/);
    expect(runWidgetsMock).not.toHaveBeenCalled();
    expect(m.emitFigure).not.toHaveBeenCalled();
  });

  it('reads a widget that shows only on a baseline through every service the name can mean', async () => {
    const virtual = { ...songs, id: 'svc-1-conjectured', normal: false, layers: ['VIRTUAL_DATABASE'] };
    const namesakes = {
      byId: async (id: string) => (id === songs.id ? songs : null),
      byName: async (name: string) => (name === songs.name ? [songs, virtual] : null),
    } as unknown as ServiceIdentityResolver;
    const m = mockCtx(false);
    const grants = ['metrics:read@GENERAL[agent]'];
    (m.ctx as { access?: RequestAccess }).access = new RequestAccess(new SessionAccess(grants, undefined, facts), namesakes);
    const widget = (visibleWhen?: object) => ({
      key: 'GENERAL',
      dashboards: { service: [{ id: 'load', type: 'line', title: 'Load', expressions: ['service_cpm'], visibleWhen }] },
    });
    runWidgetsMock.mockResolvedValue({ widgets: [{ id: 'load', series: [{ data: [1, 2] }] }] });
    const show = () => byName(m.ctx).show_widget.invoke({ layer: 'GENERAL', service: songs.name, widgetId: 'load' });

    resolveEff.mockResolvedValue({ blocked: false, template: widget() });
    expect(String(await show())).not.toMatch(/^Permission denied:/);
    resolveEff.mockResolvedValue({
      blocked: false,
      template: widget({ kind: 'mqe', expression: 'baseline(service_cpm,value)', op: 'exists' }),
    });
    expect(String(await show())).toMatch(/^Permission denied:/);
    expect(runWidgetsMock).toHaveBeenCalledOnce();
  });

  it('says OAP could not be asked, rather than that the caller lacks the permission', async () => {
    const down = {
      byId: async () => {
        throw new ServiceLookupUnavailable(new Error('ETIMEDOUT'));
      },
      byName: async () => {
        throw new ServiceLookupUnavailable(new Error('ETIMEDOUT'));
      },
    } as unknown as ServiceIdentityResolver;
    const m = mockCtx(false);
    const grants = ['metrics:read@GENERAL[agent]'];
    (m.ctx as { access?: RequestAccess }).access = new RequestAccess(new SessionAccess(grants, undefined, facts), down);
    const out = String(await byName(m.ctx).show_figure.invoke({ ...base, type: 'card', expressions: ['x'] }));
    expect(out).toMatch(/not a permission problem/);
    expect(runWidgetsMock).not.toHaveBeenCalled();
  });

  it('tells a plain role a name is unknown, as it always did', async () => {
    const m = mockCtx(false);
    (m.ctx as { access?: RequestAccess }).access = new RequestAccess(new SessionAccess(['logs:read'], undefined, facts), resolver);
    const out = String(await byName(m.ctx).show_logs.invoke({ layer: 'GENERAL', service: 'agent::ghost' }));
    expect(out).toMatch(/^Unknown service "agent::ghost"/);
  });

  it('answers alike for a service that does not exist and one of another group', async () => {
    const gateway = { id: 'svc-2', name: 'agent::gateway', normal: true, group: 'other', layers: ['GENERAL'] };
    const known = {
      byId: async (id: string) => [songs, gateway].find((x) => x.id === id) ?? null,
      byName: async (name: string) => [songs, gateway].filter((x) => x.name === name),
    } as unknown as ServiceIdentityResolver;
    const m = mockCtx(false);
    const grants = ['logs:read@GENERAL[agent]', 'topology:read@GENERAL[agent]'];
    (m.ctx as { access?: RequestAccess }).access = new RequestAccess(new SessionAccess(grants, undefined, facts), known);
    const tools = byName(m.ctx);
    const ghost = String(await tools.show_logs.invoke({ layer: 'GENERAL', service: 'agent::ghost' }));
    const other = String(await tools.show_logs.invoke({ layer: 'GENERAL', service: 'agent::gateway' }));
    expect(ghost).toMatch(/^Permission denied:/);
    expect(ghost.replace('agent::ghost', 'X')).toBe(other.replace('agent::gateway', 'X'));
    const two = String(await tools.show_topology.invoke({ layer: 'GENERAL', services: ['agent::songs', 'agent::ghost'] }));
    const twoOther = String(await tools.show_topology.invoke({ layer: 'GENERAL', services: ['agent::songs', 'agent::gateway'] }));
    expect(two.replace('agent::ghost', 'X')).toBe(twoOther.replace('agent::gateway', 'X'));
  });

  it('refuses a name the catalog does not know rather than querying it by name', async () => {
    const m = limitedCtx(['metrics:read@GENERAL[agent]']);
    const out = String(await byName(m.ctx).show_figure.invoke({ ...base, service: 'ghost', type: 'card', expressions: ['x'] }));
    expect(out).toMatch(/^Permission denied:/);
    expect(runWidgetsMock).not.toHaveBeenCalled();
  });
});
