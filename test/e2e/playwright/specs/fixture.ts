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
 * Facts about the fixture that specs assert against. Kept in one place so a
 * compose change (a renamed demo service, a different account) lands in a
 * single file rather than across every spec.
 *
 * The credentials mirror `test/e2e/env` — the compose stack is the source of
 * truth, these are the defaults it ships with.
 */

export const E2E_USER = process.env.HORIZON_E2E_USER ?? 'e2e';
export const E2E_PASSWORD = process.env.HORIZON_E2E_PASSWORD ?? 'e2e-passw0rd';

/**
 * The API token the core case mounts (`script/docker-compose/e2e-tokens.json`).
 *
 * A throwaway secret in a throwaway stack, committed on purpose so the spec
 * and the fixture cannot drift — token usage is reported per token id, and the
 * assertion needs to know which id to look for.
 */
export const E2E_TOKEN_ID = 'e2etok';
/**
 * The token's identity, and NOT `E2E_USER`.
 *
 * Presenting a token is not a sign-in, and the audit case proves that by
 * asserting this name never reaches the Login tab. Sharing the sign-in account
 * made that assertion unfalsifiable: a token wrongly recorded as a sign-in
 * would land under `E2E_USER`, which already has a real row from the session
 * every case opens with, so the check passed either way.
 */
export const E2E_TOKEN_USER = process.env.HORIZON_E2E_TOKEN_USER ?? 'e2e-token-bot';
export const E2E_TOKEN = `hzn_${E2E_TOKEN_ID}_e2e-token-secret-do-not-reuse`;

/** Service names the instrumented demo app reports to OAP. */
export const PROVIDER_SERVICE = 'e2e-service-provider';
export const CONSUMER_SERVICE = 'e2e-service-consumer';

/**
 * Endpoints the demo app serves. `/users` is the consumer -> provider call the
 * `trigger` block drives continuously (it is what produces the topology);
 * `/logs/trigger` is the log-emitting endpoint seeded once at setup.
 *
 * Assertions match against this SET rather than one member: which endpoint
 * owns the newest page of traces depends on traffic mix, so pinning one makes
 * a correct build fail on timing.
 */
export const DEMO_ENDPOINTS = ['/users', '/logs/trigger'];
/** {@link DEMO_ENDPOINTS} as one pattern, for a locator's `hasText`. */
export const DEMO_ENDPOINT_PATTERN = new RegExp(
  DEMO_ENDPOINTS.map((e) => e.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'),
);

/**
 * The layer the Java agent's services land in. Everything the core fixture
 * produces is GENERAL — a case that needs MESH or K8S_SERVICE needs a
 * different fixture, not a different assertion here.
 */
export const LAYER = 'general';

/**
 * A disposable layer that exists ONLY in the browser, for the authoring
 * tests that do not need a live service roster.
 *
 * Horizon has no control that creates a layer: the admin's picker is the
 * shipped templates, the templates stored on OAP, and the layers OAP
 * reports services for. So this one is seeded into the operator's own
 * local-draft store and viewed through preview mode, which injects a
 * previewed layer the live menu does not list. Nothing about it reaches
 * OAP, and it dies with the browser context.
 */
export const EXT_LAYER = 'e2e_ext';

/** The localStorage key the local-draft store reads. */
export const LOCAL_EDITS_KEY = 'horizon:localTemplateEdits:v1';

/** Seed content for {@link EXT_LAYER}. It declares all three entity
 *  components so pages can be authored under each, and carries one widget
 *  so its default grid is distinguishable from an empty page. */
export const EXT_LAYER_DRAFT = {
  key: EXT_LAYER.toUpperCase(),
  alias: 'E2E ext pages',
  color: '#f97316',
  slots: {},
  metrics: {},
  components: { service: true, instances: true, endpoints: true },
  dashboards: {
    service: [
      { id: 'e2e-svc-load', type: 'line', title: 'Load', expressions: ['service_cpm'], span: 6, rowSpan: 2 },
    ],
  },
};

/**
 * Widest window the suite ever asks for. The fixture is minutes old, so a
 * longer window buys nothing and a shorter one races the metrics boundary.
 */
export const WINDOW_MINUTES = 30;

/**
 * The istio fixture. bookinfo's services reach OAP as MESH entities analysed
 * from Envoy access logs — no agent is involved, which is what the `istio`
 * case exists to cover.
 *
 * `mesh_dp` is a separate layer holding the Envoy data-plane dashboards; its
 * instance scope is the only bundled template the suite reaches that declares
 * `card` widgets.
 */
export const MESH_LAYER = 'mesh';

/**
 * EVERY service this fixture's mesh produces: all four bookinfo workloads
 * plus the ingress gateway bookinfo is reached through, which ALS reports
 * like any other mesh workload. The mesh is fully known, so the mesh spec
 * asserts the roster against this whole and the topology must draw every one;
 * the istio readiness check waits until Horizon lists all of them.
 */
export const MESH_SERVICES = ['productpage', 'reviews', 'details', 'ratings', 'istio-ingressgateway'];

/**
 * The services the MESH layer header may open on: MESH_SERVICES plus OAP's
 * `UNKNOWN`. Which one it picks follows OAP's ordering, so it is matched as a
 * set. OAP reads the Kubernetes metadata of a new pod address in the
 * background rather than waiting for it (apache/skywalking#14135), so
 * bookinfo's first calls count under `UNKNOWN`, and in the first minute of
 * traffic that burst can rank above every workload.
 *
 * Only for the header's pick. `UNKNOWN` is the one service outside
 * MESH_SERVICES the roster may hold, and a roster missing any workload still
 * fails the mesh spec.
 */
export const MESH_HEADER_SERVICES = [...MESH_SERVICES, 'UNKNOWN'];

/**
 * The SAME workload in the MESH_DP layer, which names services
 * `<workload>.<namespace>`. ALS produces both sets, and they are not
 * interchangeable: the request metrics hang off the MESH service, Envoy's own
 * stats off this one — and those are instance-scoped, one Envoy per pod.
 */
export const MESH_DP_LAYER = 'mesh_dp';
/**
 * The workload whose Pod log the mesh case follows. `details` writes a line for
 * every request; `productpage` and `reviews` write nothing after they started,
 * which would look like a tail that shows no new line.
 */
export const POD_LOG_SERVICE = 'details';
/**
 * MESH_DP names services `<workload>.<namespace>`, and OAP's Kubernetes lookup
 * names Pods `<pod>.<namespace>`; bookinfo runs in default.
 */
export const MESH_DP_SUFFIX = '\\.default';

/** The MESH service whose processes the istio case waits for rover to report. */
export const ROVER_SERVICE = 'productpage';

/**
 * The deployment fixture: BanyanDB running as a CLUSTER, reporting its own
 * observability through FODC.
 *
 * The service name is the `cluster` label the OTel collector injects — OAP's
 * banyandb rules build the BANYANDB service from it, so it is fixture
 * configuration rather than anything BanyanDB chooses.
 *
 * The roles come from the `node_role` attribute on those samples. A clustered
 * install has more than one; a standalone node would have nothing to group.
 */
export const BANYANDB_LAYER = 'banyandb';
export const BANYANDB_CLUSTER = 'e2e-banyandb';
export const BANYANDB_ROLES = ['liaison', 'data'];

/**
 * The genai fixture: one mock OpenAI provider, called by a Java app on the
 * SkyWalking agent and by a Python app on OpenTelemetry, with OAP's
 * LLM-as-Judge scoring every call. The two callers are how a spec picks a
 * record by TRACE SOURCE — the rows do not print it, but they print who
 * called, and each caller reports through exactly one receiver.
 */
export const GENAI_LAYER = 'virtual_genai';
export const GENAI_PROVIDER = 'openai';
export const GENAI_MODEL = 'gpt-4.1-mini-2025-04-14';
export const NATIVE_GENAI_CALLER = 'e2e-spring-ai';
export const OTLP_GENAI_CALLER = 'e2e-otel-python';
/** The layer the OTLP caller declares, see `OTEL_RESOURCE_ATTRIBUTES` in the
 *  genai case. */
export const OTLP_LAYER = 'otlp_general';
export const ZIPKIN_GENAI_CALLER = 'e2e-zipkin-python';
/** The judge's tasks, from cases/genai/ai-evaluation.yml. */
export const GENAI_TASKS = ['Faithfulness', 'TaskCompletion'];

/**
 * AI agent conversations, from the Sessionizer scenarios the `ai-agent` case pushes.
 *
 * The conversation named here is the one that carries everything the page draws: talks with input and
 * a reply, a shell command, and the provider bodies behind its model calls. Its title is the
 * scenario's own, rendered verbatim in every locale, so it is matched literally.
 */
export const AI_AGENT_LAYER = 'ai_agent';
export const AI_AGENT_SERVICE = 'e2e-ai-agent';
export const AI_AGENT_SENDER = 'e2e-sender';
/** The scenario whose calls carry provider bodies, and which runs one shell command. */
export const AI_CONVERSATION_TITLE = 'provider bodies beside the calls';
export const AI_CONVERSATION_BASH_RUNS = 1;
/** Its one shell command, run by the child agent it started, and what came back. */
export const AI_CONVERSATION_BASH_STEP = 'tool/searcher-s1-tool';
export const AI_CONVERSATION_BASH_COMMAND = 'grep -rn timeout .';
export const AI_CONVERSATION_BASH_RESULT = 'server.go:3: var timeout = 30';
export const AI_CONVERSATION_LLM_CALLS = 7;
/** The scenario whose calls reach MCP servers, each observed by the Claude Code plugin. */
export const AI_MCP_CONVERSATION_TITLE = 'calls to MCP servers';
/** Its first call: the status server's lookup tool, asked about checkout, which returned in 380 ms. */
export const AI_MCP_STEP = 'tool/s2-tool';
export const AI_MCP_INPUT = '{"service":"checkout"}';
export const AI_MCP_RESULT = 'checkout: 3 of 3 ready';
