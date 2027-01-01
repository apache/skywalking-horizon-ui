<!--
Licensed to the Apache Software Foundation (ASF) under one or more
contributor license agreements.  See the NOTICE file distributed with
this work for additional information regarding copyright ownership.
The ASF licenses this file to You under the Apache License, Version 2.0
(the "License"); you may not use this file except in compliance with
the License.  You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
-->
# Envoy Gateway

The **ENVOY_GATEWAY** layer monitors [Envoy Gateway](https://gateway.envoyproxy.io/) data-plane proxy fleets managed by the Envoy Gateway controller. It covers downstream HTTP and TCP traffic, latency, connections, bandwidth, upstream cluster health and resilience, rate limiting, xDS connection state and rejections, TLS certificate expiry, OTLP access logs, and OTLP traces.

In Horizon's sidebar this layer appears under **Gateways**. Its services are listed as **Gateways** (parsed from `<gateway>.<namespace>`), its instances as **Proxies**, and its endpoints as **Clusters**. It enables the **Service**, **Instance**, **Endpoint**, **Logs**, and **OTLP Traces** tabs; the companion controller layer lives under [Envoy Gateway Control Plane](envoy_gateway_cp.md).

This page is the **operator reference** for the bundled ENVOY_GATEWAY template. If an administrator has published a customized template to OAP, the live dashboard reflects that copy instead; see [Layer Dashboard Templates](../customization/layer-templates.md).

## Service list

Before opening a gateway, the layer landing page lists every Gateway with four sortable columns, sorted by **RPS** by default:

- **RPS** — downstream HTTP requests per second (`meter_envoy_gw_sv_downstream_http_rps`, summed across proxy pods).

- **Avg Latency** — average downstream HTTP request latency in ms (`meter_envoy_gw_sv_downstream_http_latency_avg`).

- **5xx/s** — downstream HTTP 5xx responses per second (`meter_envoy_gw_sv_downstream_http_status_rps{envoy_response_code_class='5'}`, summed across proxy pods).

- **xDS State** — minimum xDS connection state across the gateway's proxy pods (`meter_envoy_gw_sv_xds_connected_state`, where `1` means connected and `0` means disconnected).

## Service dashboard

The primary drill-down for one selected **Gateway**. Multi-pod counters and gauges are summed across proxy pods at query time. Per-pod metrics that retain `service_instance_id` must be wrapped in `aggregate_labels(<metric>, sum)` when writing custom cross-pod MQE queries.

**Overview cards**

- **Live Proxies** — number of reporting Envoy proxy pods whose `server_live` gauge is `1` (`meter_envoy_gw_sv_server_live`).

- **xDS Connected** — colored status chip indicating whether all proxy pods maintain an active xDS stream to the control plane (`meter_envoy_gw_sv_xds_connected_state`, `1` = **Connected**, `0` = **Disconnected**).

- **Warming Clusters** — clusters currently warming and not yet ready to serve traffic (`meter_envoy_gw_sv_warming_clusters`).

- **TLS Min Cert Expiry** — days remaining until the earliest Envoy TLS certificate expires (`meter_envoy_gw_sv_tls_cert_expire_remaining_days`). Shown only when reported.

**Downstream traffic and latency**

- **Downstream HTTP RPS** — downstream HTTP/gRPC requests per second (`meter_envoy_gw_sv_downstream_http_rps`).

- **Downstream Status RPS** — downstream HTTP responses per second split by response code class `2`, `3`, `4`, and `5` (`meter_envoy_gw_sv_downstream_http_status_rps`).

- **Downstream Latency Avg** — average downstream HTTP request latency in ms (`meter_envoy_gw_sv_downstream_http_latency_avg`).

- **Downstream Latency Percentile** — p50 / p75 / p90 / p95 / p99 downstream HTTP request latency in ms (`meter_envoy_gw_sv_downstream_http_latency_percentile`).

- **Active Downstream Connections** — active downstream HTTP connections (`meter_envoy_gw_sv_downstream_http_cx_active`) and total listener connections (`meter_envoy_gw_sv_downstream_cx_active`).

- **Downstream HTTP Bandwidth** — downstream HTTP ingress (**RX**) and egress (**TX**) throughput in KB/s (`meter_envoy_gw_sv_downstream_http_rx_bytes_rate`, `meter_envoy_gw_sv_downstream_http_tx_bytes_rate`).

**Upstream traffic and resilience**

- **Upstream RPS** — upstream requests per second across user clusters (`meter_envoy_gw_sv_upstream_rq_rps`).

- **Upstream Status RPS** — upstream responses per second split by response code class (`meter_envoy_gw_sv_upstream_rq_status_rps`).

- **Upstream Latency Percentile** — p50 / p75 / p90 / p95 / p99 upstream latency in ms (`meter_envoy_gw_sv_upstream_latency_percentile`).

- **Active Upstream Connections** — active upstream connections across user clusters (`meter_envoy_gw_sv_upstream_cx_active`).

- **Upstream Retries / Timeouts / Connect Failures** — retries, request timeouts, and connection failures per minute (`meter_envoy_gw_sv_upstream_rq_retry_rate`, `meter_envoy_gw_sv_upstream_rq_timeout_rate`, `meter_envoy_gw_sv_upstream_cx_connect_fail_rate`).

**Conditional policy, xDS rejection, and TCP widgets** — these stay hidden unless the gateway emits data for them:

- **Rate-Limited Requests** — requests rate-limited per minute by local or global rate limits (`meter_envoy_gw_sv_ratelimit_limited_rate`).

- **xDS Rejected Updates** — CDS and LDS updates rejected by Envoy proxies per minute (`meter_envoy_gw_sv_xds_update_rejected_rate`).

- **Downstream TCP Connections/s** — new downstream TCP connections per second (`meter_envoy_gw_sv_downstream_tcp_cx_rate`).

- **Downstream TCP Bandwidth** — downstream TCP ingress (**RX**) and egress (**TX**) throughput in KB/s (`meter_envoy_gw_sv_downstream_tcp_rx_bytes_rate`, `meter_envoy_gw_sv_downstream_tcp_tx_bytes_rate`).

## Instance dashboard

For one selected **Proxy** pod, using the `meter_envoy_gw_ins_*` family.

**Overview cards**

- **Server Live** — colored status chip for the Envoy process live state (`meter_envoy_gw_ins_server_live`, `1` = **Live**, `0` = **Down**).

- **xDS Connected** — colored status chip for the pod's xDS stream state (`meter_envoy_gw_ins_xds_connected_state`, `1` = **Connected**, `0` = **Disconnected**).

- **Uptime** — Envoy process uptime formatted with `elapsed` (for example `6d 23h`, `1m 30s`, or `45s`, without an ` ago` suffix; `meter_envoy_gw_ins_server_uptime`).

- **Worker Threads** — configured Envoy worker concurrency (`meter_envoy_gw_ins_worker_threads`).

- **Warming Clusters** — clusters currently warming on this pod (`meter_envoy_gw_ins_warming_clusters`).

- **TLS Min Cert Expiry** — days remaining until the earliest TLS certificate on this pod expires (`meter_envoy_gw_ins_tls_cert_expire_remaining_days`). Shown only when reported.

**Traffic, latency, resilience, and memory**

- **Downstream HTTP RPS**, **Downstream Status RPS**, **Downstream Latency Avg**, **Downstream Latency Percentile**, **Active Downstream Connections**, and **Downstream HTTP Bandwidth** — the same downstream signals scoped to this proxy pod.

- **Upstream RPS**, **Upstream Latency Percentile**, and **Upstream Retries / Timeouts / Connect Failures** — the same upstream signals scoped to this proxy pod.

- **Envoy Memory** — allocated memory and heap size in MB (`meter_envoy_gw_ins_memory_allocated`, `meter_envoy_gw_ins_memory_heap_size`).

## Endpoint dashboard

For one selected xDS upstream **Cluster** (such as `httproute/default/my-route/rule/0`, `tcproute/<namespace>/<name>/rule/-1`, or a merged `<namespace>/<backend>` cluster), using the `meter_envoy_gw_ep_*` family. Per-pod metrics that retain `service_instance_id` must be wrapped in `aggregate_labels(<metric>, sum)` when writing custom cross-pod MQE queries.

**Endpoint health cards**

- **Total Endpoints** (`meter_envoy_gw_ep_membership_total`), **Healthy Endpoints** (`meter_envoy_gw_ep_membership_healthy`, aggregated with `min` across proxy pods), **Degraded Endpoints** (`meter_envoy_gw_ep_membership_degraded`, aggregated with `max` across proxy pods), and **Active Outlier Ejections** (`meter_envoy_gw_ep_outlier_ejections_active`, aggregated with `max` across proxy pods).

**Cluster traffic and resilience**

- **Cluster RPS** (`meter_envoy_gw_ep_upstream_rq_rps`), **Cluster Status RPS** split by response code class (`meter_envoy_gw_ep_upstream_rq_status_rps`), **Cluster Latency Avg** (`meter_envoy_gw_ep_upstream_latency_avg`), and **Cluster Latency Percentile** (`meter_envoy_gw_ep_upstream_latency_percentile`).

- **Active Connections** (`meter_envoy_gw_ep_upstream_cx_active`) and **Cluster Bandwidth** (**RX** and **TX** in KB/s; `meter_envoy_gw_ep_upstream_rx_bytes_rate`, `meter_envoy_gw_ep_upstream_tx_bytes_rate`).

- **Retries & Timeouts** (`meter_envoy_gw_ep_upstream_rq_retry_rate`, `meter_envoy_gw_ep_upstream_rq_timeout_rate`) and **Circuit-Breaker Overflows** per minute (`meter_envoy_gw_ep_circuit_breaker_overflow_rate`).

## Logs and Traces

- **Logs** (`type: "otlp"`, service scope) — lists OTLP access logs stored under layer `ENVOY_GATEWAY` (abnormal status codes, Envoy response flags, transport failures, and slow requests sampled by OAP). Healthy `TCPRoute`/`TLSRoute` connection logs (`response_code=0`, `protocol="-"`, no response flag, and no failure reason) are dropped at ingest by default; only TCP logs with failure flags or reasons and abnormal or slow HTTP logs are kept. Abnormal and slow access logs are stored and displayed out of the box; because OAP does not include `http.status_code` and `response.flag` in the global default `otlpLogSearchableTags`, set `SW_OTEL_LOG_SEARCHABLE_TAG_KEYS=level,severity,ai_route_type,http.status_code,response.flag` on OAP if you want tag autocomplete and exact tag filtering for those keys in the **Logs** tab.

- **OTLP Traces** (`traceql-otlp`, `serviceLayer: "OTLP_GENERAL"`) — lists distributed traces exported by Envoy proxies with `service.layer: "OTLP_GENERAL"`. Setting `serviceLayer: "OTLP_GENERAL"` narrows the **OTLP Traces** tab's service picker to all `OTLP_GENERAL` services in the cluster. Because OAP stores `ENVOY_GATEWAY` services with the `envoy-gateway::` prefix (for example `envoy-gateway::eg.default`, displayed as `eg` with namespace `default`) while Envoy Gateway exports OTLP traces without that prefix, select the matching unprefixed `<gateway>.<namespace>` service (or `<gatewayclass>` when `mergeGateways: true`) in the **OTLP Traces** **Service** picker to filter traces for that gateway, or click `↗ trace` on a request log in the **Logs** tab to open its trace directly by `traceId`. Only a log that carries a trace id has this link, and the trace opens only when Envoy exported it. When viewing the call topology in **OTLP Service (`OTLP_GENERAL`)**'s **Topology** tab, you can also jump straight into the **Envoy Gateway** dashboard from the **Service Hierarchy** overlay on the `<gateway>.<namespace>` node.

## Requirements

- **SkyWalking OAP 11.2 or later** — registers the `ENVOY_GATEWAY` layer, ships the `meter_envoy_gw_{sv,ins,ep}_*` meter rules, and stores OTLP access logs separately from native logs.

- **Metrics collection** — scrape managed Envoy proxy pods on `:19001/stats/prometheus` with the OpenTelemetry Collector and export via OTLP to OAP with `job_name=envoy-gateway-proxy`, mapping the gateway name and namespace to `service_name` (`<gateway>.<namespace>`, stored in OAP as `envoy-gateway::<gateway>.<namespace>`) and the pod name to `service_instance_id`. The local zone-aware routing cluster (`<namespace>/<gateway>` in default mode or `<gatewayclass>` when `mergeGateways: true`) and internal listeners on ports `19001` and `19003` are excluded on the metrics side.

- **Known limitations and matching rules** — Under `GatewayNamespace` deploy mode (`provider.kubernetes.deploy.type: GatewayNamespace`), the data-plane proxy Kubernetes `Service` is created in the gateway namespace with the exact name `<gateway>` (`<gateway>.<namespace>`), so `ENVOY_GATEWAY -> K8S_SERVICE` matches automatically by `short-name`. Under the default `ControllerNamespace` deploy mode, the proxy Kubernetes `Service` is created in the controller namespace as `envoy-<namespace>-<gateway>-<hash>`, so it does not match by default; it matches only when the `Gateway` also lives in the controller namespace and sets `EnvoyProxy.spec.provider.kubernetes.envoyService.name: <gateway>`. Route names containing a dot (`.`) cause upstream cluster metrics to be missing.

- **Access logs and traces (`Envoy Gateway >= v1.7.0`)** — configure native OTLP access log export with `service.layer: "ENVOY_GATEWAY"` and native OTLP tracing export with `service.layer: "OTLP_GENERAL"` pointing to OAP's OTLP gRPC port (`:11800`). Attach the `EnvoyProxy` resource per `Gateway` via `Gateway.spec.infrastructure.parametersRef` by default (attach it to `GatewayClass` only when `mergeGateways: true`), and omit `tracing.provider.serviceName` so Envoy Gateway keeps its default per-gateway `<gateway>.<namespace>` service name.

- **Optional searchable log tags** — abnormal and slow access logs appear out of the box. To enable tag autocomplete and exact tag filtering for `http.status_code` and `response.flag` in the **Logs** tab without adding index overhead to non-gateway OTLP logs by default, set `SW_OTEL_LOG_SEARCHABLE_TAG_KEYS=level,severity,ai_route_type,http.status_code,response.flag` on OAP.

- **OTLP Traces tab** — requires OAP's TraceQL module with the OTLP datasource enabled (`SW_TRACEQL=default` and `SW_TRACEQL_ENABLE_DATASOURCE_OTLP=true`) and Horizon configured with `oap.traceql`.

For the full OAP and Collector setup guide, see the SkyWalking [Envoy Gateway monitoring](https://skywalking.apache.org/docs/main/next/en/setup/backend/backend-envoy-gateway-monitoring/) documentation.
