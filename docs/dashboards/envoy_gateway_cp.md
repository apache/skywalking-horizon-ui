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
# Envoy Gateway Control Plane

The **ENVOY_GATEWAY_CP** layer monitors the `envoy-gateway` controller deployment that watches Kubernetes Gateway API and extension CRDs, runs staged `watchable` queues, reconciles managed infrastructure resources, updates CRD status conditions, and serves xDS snapshots to managed Envoy proxy fleets.

In Horizon's sidebar this layer appears under **Gateways**. Its services are listed as **Control Planes** (parsed from `<service>.<namespace>`) and its instances as **Controllers**. It enables the **Service** and **Instance** dashboards; managed proxy fleets live under [Envoy Gateway](envoy_gateway.md).

This page is the **operator reference** for the bundled ENVOY_GATEWAY_CP template. If an administrator has published a customized template to OAP, the live dashboard reflects that copy instead; see [Layer Dashboard Templates](../customization/layer-templates.md).

## Service list

Before opening a control plane, the layer landing page lists every Control Plane with four sortable columns, sorted by **xDS Updates/s** by default:

- **xDS Updates/s** — xDS snapshot updates per second (`meter_envoy_gw_cp_sv_xds_snapshot_update_rate`, summed across controller pods).

- **Status Updates/s** — Gateway API CRD status updates per second (`meter_envoy_gw_cp_sv_status_update_rate`, summed across controller pods).

- **Watchable/s** — `watchable` queue items processed per second (`meter_envoy_gw_cp_sv_watchable_subscribe_rate`, summed across controller pods).

- **Workqueue Depth** — total backlog depth across controller-runtime workqueues (`meter_envoy_gw_cp_sv_workqueue_depth`, summed across controller pods and queues).

## Service dashboard

The primary drill-down for one selected **Control Plane**, using the `meter_envoy_gw_cp_sv_*` family. Multi-pod counters and gauges are aggregated at query time, keeping bounded operational dimensions (`status`, `runner`, `kind`, `path`, `typeURL`, `reason`, `hit`, `name`). Per-pod metrics that retain `service_instance_id` must be wrapped in `aggregate_labels(<metric>, sum)` when writing custom cross-pod MQE queries.

**xDS snapshots and watchable queues**

- **xDS Snapshot Creates/s** — xDS snapshot cache creations per second by `status` (`meter_envoy_gw_cp_sv_xds_snapshot_create_rate`).

- **xDS Snapshot Updates/s** — xDS snapshot cache updates per second by `status` (`meter_envoy_gw_cp_sv_xds_snapshot_update_rate`).

- **Watchable Subscribe Rate** — items processed per second by `runner` (`meter_envoy_gw_cp_sv_watchable_subscribe_rate`).

- **Watchable Publish Rate** — updates published per second by `runner` (`meter_envoy_gw_cp_sv_watchable_publish_rate`).

- **Watchable Subscribe Latency Percentile** — p50 / p75 / p90 / p95 / p99 queue handling latency in ms (`meter_envoy_gw_cp_sv_watchable_subscribe_latency_percentile`).

**CRD status and managed Kubernetes resources**

- **CRD Status Updates/s** — Gateway API CRD status updates per second by `kind` (`meter_envoy_gw_cp_sv_status_update_rate`).

- **CRD Status Update Latency Percentile** — p50 / p75 / p90 / p95 / p99 status update latency in ms (`meter_envoy_gw_cp_sv_status_update_latency_percentile`).

- **Managed K8s Resource Applies/s** — managed Kubernetes resource applies per second by `kind` (`meter_envoy_gw_cp_sv_resource_apply_rate`).

- **Managed K8s Resource Apply Latency Percentile** — p50 / p75 / p90 / p95 / p99 apply latency in ms (`meter_envoy_gw_cp_sv_resource_apply_latency_percentile`).

**Controller runtime and Kubernetes client**

- **Controller CPU Usage** — total controller CPU usage percentage summed across controller pods (`meter_envoy_gw_cp_sv_cpu_usage`, using `aggregate_labels(..., sum)` so idle leader-election standby replicas do not dilute the active leader's CPU).

- **Controller Memory** — resident memory (**RSS**) and **Go Heap Inuse** in MB (`meter_envoy_gw_cp_sv_resident_memory`, `meter_envoy_gw_cp_sv_go_heap_inuse`).

- **Goroutines** — active goroutines across controller pods (`meter_envoy_gw_cp_sv_go_goroutines`).

- **Workqueue Depth** — controller-runtime workqueue depth by `name` (`meter_envoy_gw_cp_sv_workqueue_depth`).

- **K8s API Client Avg Latency** — average Kubernetes API client request latency in ms (`meter_envoy_gw_cp_sv_k8s_client_latency_avg`).

**Version-specific and feature-specific widgets** — these stay hidden unless the controller reports them. The three `xds_*` metrics backed by `xds_snapshot_publications_total`, `xds_endpoint_refresh_duration_seconds`, and `xds_endpoint_refresh_skipped_total` require an Envoy Gateway release after `v1.10.1` (`> v1.10.1`):

- **xDS Publications/s** — xDS snapshot publications per second by `path` (`meter_envoy_gw_cp_sv_xds_snapshot_publish_rate`).

- **Proxy xDS NACKs/min** — proxy xDS rejections per minute by resource `typeURL` (`meter_envoy_gw_cp_sv_xds_nack_rate`).

- **Fast-Path Endpoint Refresh Latency Percentile** — p50 / p75 / p90 / p95 / p99 fast-path endpoint refresh latency in ms (`meter_envoy_gw_cp_sv_xds_endpoint_refresh_latency_percentile`).

- **Fast-Path Endpoint Refresh Skips/min** — fast-path endpoint refresh skips per minute by `reason` (`meter_envoy_gw_cp_sv_xds_endpoint_refresh_skipped_rate`).

- **Watchable Recovered Panics/min** — recovered panics per minute in `watchable` runners (`meter_envoy_gw_cp_sv_watchable_panics_rate`).

- **Managed K8s Resource Deletes/s** — managed Kubernetes resource deletes per second by `kind` (`meter_envoy_gw_cp_sv_resource_delete_rate`).

- **Reconcile Debounce Pending Batch** and **Reconcile Debounce Delay Percentile** — merged enqueue requests per flushed debounce batch and debounce hold delay percentiles in ms (`meter_envoy_gw_cp_sv_reconcile_debounce_pending`, `meter_envoy_gw_cp_sv_reconcile_debounce_delay_percentile`).

- **Wasm Cache Entries**, **Wasm Remote Fetches/min**, and **Wasm Cache Lookups/min** — cached remote Wasm modules, fetches per minute by `status`, and lookups per minute by `hit` (`meter_envoy_gw_cp_sv_wasm_cache_entries`, `meter_envoy_gw_cp_sv_wasm_remote_fetch_rate`, `meter_envoy_gw_cp_sv_wasm_cache_lookup_rate`).

## Instance dashboard

For one selected **Controller** pod, using the `meter_envoy_gw_cp_ins_*` family. It mirrors the full set of service widgets scoped to a single controller pod, including the same conditional visibility rules for version-specific and feature-specific metrics.

Dual-label controller metrics (**Watchable Subscribe Rate**, **CRD Status Updates/s**, **Managed K8s Resource Applies/s**, **xDS Publications/s**, **Fast-Path Endpoint Refresh Skips/min**, and **Managed K8s Resource Deletes/s**) aggregate away the secondary `status` or `path` label so each chart displays its primary dimension (`runner`, `kind`, `path`, or `reason`) consistently with the service dashboard.

## Requirements

- **SkyWalking OAP 11.2 or later** — registers the `ENVOY_GATEWAY_CP` layer and ships the `meter_envoy_gw_cp_{sv,ins}_*` meter rules.

- **Metrics collection** — scrape `envoy-gateway` on `:19001/metrics` with the OpenTelemetry Collector and export via OTLP to OAP with `job_name=envoy-gateway-controlplane`, mapping the controller service and namespace to `service_name` (`<service>.<namespace>`) and the pod name to `service_instance_id`. Scraping `:19001/metrics` provides both the Envoy Gateway controller metrics and the Go runtime, process, workqueue, and Kubernetes client metrics in one pipeline.

For the full OAP and Collector setup guide, see the SkyWalking [Envoy Gateway monitoring](https://skywalking.apache.org/docs/main/next/en/setup/backend/backend-envoy-gateway-monitoring/) documentation.
