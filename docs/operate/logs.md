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

# Logs

Horizon surfaces logs through two distinct tabs, each backed by a different OAP source.

The **Logs** tab queries the logs SkyWalking has *collected and stored* — application and service log records, indexed and filterable, correlated with traces. The **Pod Logs** tab does something different: it live-tails a Kubernetes pod's container logs *on demand*, pulled straight from the Kubernetes API through OAP and never persisted. They appear as separate tabs because they answer different questions — "what did this service log over the last half hour?" versus "what is this pod printing to stdout right now?".

Which tabs a layer shows depends on the layer template. The **Logs** tab appears on layers whose template enables it (for example `GENERAL`, `MESH`, `MESH_DP`, `NGINX`, `ENVOY_AI_GATEWAY`, the mini-program and mobile layers). The **Pod Logs** tab appears only on the Kubernetes-aware layers `K8S_SERVICE`, `MESH`, and `MESH_DP`.

For browser JavaScript errors reported by the browser agent — a separate stream with its own source-map de-obfuscation — see [Browser Logs & Source Maps](browser-source-maps.md). That is not the same as the collected service logs described here.

For cross-layer digs — querying any service's stored logs by name (or all services at once), browser errors, or a pod tail without entering a layer — see [Log Inspect](log-inspect.md).

## Stored logs

Open a layer that has a **Logs** tab and pick a service in the header. The stored log stream loads for that service over the page's own time range, newest first.

### Scoping and filtering

The conditions bar narrows the stream. Every filter is optional; together they are AND-joined.

- **Instance** — restrict to one service instance. The default is **All**. On a sidecar layer this picker is labelled **Sidecar**.

- **Endpoint** — restrict to one endpoint. Type to search the endpoint list, then click a result to pin it; the **×** clears it back to **All**.

- **Trace ID** — paste a trace id to show only the log lines correlated with that trace. Copy the id from a trace's span detail and paste it here; there is no one-click jump from a trace to its logs.

- **Content** — words the log line must contain, space-separated for AND (`timeout db` matches only lines carrying both). **This field appears only when your storage backend can search log content** — ElasticSearch can, BanyanDB and the others cannot, and Horizon asks the connected OAP which it is. On a backend that cannot, the field is absent rather than present-and-ignored, because OAP accepts the condition there and returns the unfiltered stream — which reads as "everything matched".

- **Tags** — a single `key=value` field with autocomplete. Start typing a key to see suggested keys; type `=` to switch the suggestions to known values for that key; press **Enter** to commit the tag. Committed tags show as removable chips under the bar and ride along on the query as additional filters. The suggestions are the tags of the layer's log type — OTLP logs or every other log — which the layer template sets, see [Layer templates](../customization/layer-templates.md#log). An OAP before SkyWalking 11.2 keeps one tag list for every log, so there the field suggests the tags of all logs, and a yellow note at the top of the tab says so.

- **Level** — the **Levels** strip above the stream doubles as a filter. Click `error`, `warn`, `info`, or `debug` to show only that level; click again to clear. The level filter is sent to OAP as a `level` tag, so pagination and counts reflect the filtered set. The `other` chip (lines whose level tag is missing or unrecognized) is informational only — it has no server-side value to filter on, so it is not clickable.

The stream queries on demand, not on every keystroke. Editing a condition stages it; nothing is fetched until you press **Run query**, which runs the query and resets to the first page. A freshly opened tab shows a *Pick your conditions, then click Run query* prompt rather than auto-loading, and switching service resets to that prompt — clearing the level and tag filters — so the previous service's logs never linger under the new one. Paging and the page-size picker fetch immediately once you have run a query.

### Time range

The **Logs** tab owns its own time range — the global topbar time picker is paused while you are here, so auto-refresh won't shift the window mid-investigation. Pick a rolling preset (**Last 15 min** through **Last 24 hours**, default **Last 30 min**) or choose **Custom…** to pin an absolute start/end with two date-time inputs.

Log queries use **second-precision** time windows. Logs are record-style data anchored at second granularity, so the window is not rounded to the minute — the most recent (and usually most interesting) lines are never chopped off. The window is capped at **7 days**. A custom range longer than that is refused on the page, with the reason under the control, rather than being quietly shortened — a query made directly against the API is trimmed to the most recent week instead, so it still answers with the part that matters.

### Reading the stream

A **density histogram** sits above the stream: time on the x-axis, log count on the y-axis, each bar stacked by level (error / warn / info / debug / other) with the same colour as the legend. Hover a bar to see that bucket's time range and per-level counts. The histogram is built from the **currently loaded page**, so it shows the shape of what is on screen, not the whole window.

The **Levels** strip carries a count per level next to each chip. Those counts come from a window-scoped sample (a few hundred of the most recent rows in the window, larger than one page), so they reflect the window's level distribution rather than only the visible page. The strip notes the sample size it used, and says when the window held more rows than the sample counted — narrow the window if you need the counts to cover all of it.

Each row shows the timestamp, the level, the service (with any group prefix decoded), an **↗ trace** link when the line is trace-correlated, a format chip (`JSON` / `YAML` / `TEXT`), and a one-line preview of the content. Rows are colour-keyed by level.

Horizon renders the payload according to its content. OAP labels payloads as JSON or plain text; on top of that, Horizon sniffs for JSON and YAML structure so an unlabelled-but-structured body still gets the right treatment. JSON is compacted to a single line in the preview and indented when the log is opened; YAML keeps its keys; plain text is whitespace-collapsed in the preview and shown verbatim when opened.

The **Inline** / **Pop out** switch at the right of the **Levels** strip sets what a click on a row does. The choice is remembered in your browser and applies to every log stream — this tab, [Log Inspect](log-inspect.md), and the logs shown in the AI assistant.

**Inline** (the default) expands the clicked row in place. The expanded row shows the service / instance / endpoint / trace context, a line with every tag as a `key=value` chip, and the whole content; a very long payload scrolls inside its own box. Several rows can be open at once, so entries can be read side by side. One click anywhere on an open row — its own line or the expanded part — folds it again. Dragging across a row to select and copy its text does not fold or expand it. Running a new query, moving to another page, or switching to **Pop out** closes every open row.

**Pop out** opens the clicked log in a popout instead, as does the **Pop out** button on an expanded row. The popout shows the full payload: format-aware pretty-printing, a **Copy** button, the service / instance / endpoint / trace context, and a table of all tags on the line. If the line is trace-correlated, an **↗ trace** button there (and the **↗ trace** link on the row) opens the related [trace's](traces.md) waterfall in an overlay without leaving the log stream — the row's timestamp is passed along so the trace is found even when it sits in a colder storage tier. The trace is read from the layer's own trace store: the SkyWalking one when the layer has it, otherwise the one it does have — Zipkin on a Zipkin layer, OTLP (through TraceQL) on a layer whose traces are OTLP. When the SkyWalking store holds no spans for the id, the overlay offers to query it from the **zipkin** or **traceql-otlp** store instead, since a log line carries only the trace id, not which store holds the trace. Press **Escape** or click the backdrop to close.

The other way round, a trace's detail lists the logs that carry its trace id — see [A trace's logs](traces.md#a-traces-logs).

The pager at the foot shows the current page and the row count on it; **Prev** / **Next** walk the pages, and the page size (**20**, **50**, or **100**) is set on the conditions bar. There is no "N of M" total, because the log query does not report one — **Next** is offered only when there really is another page with rows on it, so a full last page ends the walk instead of stepping onto an empty screen. Changing the page size restarts at page 1.

### Troubleshooting stored logs

- **No rows returned.** Confirm the service actually ships logs to OAP, that the storage backend has the logs module enabled, and that the time range covers when the logs were produced. Narrow filters (a tag, a level, an endpoint) can also empty the result — clear them and widen the window.

- **A filter empties the stream.** Tag and level filters are exact-match on indexed dimensions. A `level` value or tag value that doesn't exist in the stored data returns nothing; check the value against what the **Levels** counts and the tag autocomplete actually offer.

- **Run query is greyed out.** The tab does not yet know which service to read, and says which case it is: *Resolving service…* while the picked service is being looked up, or a note that the selected service is not in this layer (it aged out of OAP, was renamed, or the link points elsewhere) — pick another one. The stream is always read for one service, so the tab waits instead of querying the whole layer.

## Pod logs

The **Pod Logs** tab tails a Kubernetes pod's container logs live. There is no stored history to page through — the lines come straight from the Kubernetes API through OAP, and nothing is persisted.

### Starting a tail

1. Pick a service in the header, then pick a **Pod** (a service instance) — the page is pinned to one pod at a time.
2. Pick a **Container**. Horizon lists the pod's containers and auto-selects the first; switch if the pod runs more than one.
3. Choose the look-back **Window** (**Last 30s**, **1m**, **5m**, **15m**, or **30m**) — how far back the tail starts.
4. Press **Start**. The lines of the window appear in a read-only viewer, and every new line follows as the container writes it, until you press **Pause** or the container stops. The header shows a live indicator, the line count, and how long ago the last line arrived.

Changing the container, window, or filters while tailing restarts the tail with the new settings. The viewer keeps the newest line in view; scroll up to read, and it stays where you are while new lines arrive below. It holds the newest 10,000 lines of a followed log, and the header says how many older ones were not kept.

### Followed or polled

Against SkyWalking 11.2 or later, the log is **followed**: Horizon opens one request to OAP's streaming query API, `/query/stream/pod-logs`, and each line reaches the screen as the container writes it. Horizon opens the request anew about every minute and goes on from the last line, so a sign-out, an expired API token or a change to a role's permissions takes effect within about a minute. A browser tab left in the background for 30 seconds lets go of its request, and picks up the lines it missed when you return to it. After more than 30 minutes away, or with the computer asleep that long, it starts again from the window, because Horizon reads a Pod log no further back than that. Kubernetes keeps only the current log file of a container: when the file was rotated in between, the lines before the rotation are missing.

Otherwise the log is **polled**, as every earlier release did: the whole window is read again and replaced on an **Interval** (**2s**, **5s**, **10s**, or **30s**), a control that appears beside **Window** only then. That is the case with an OAP before 11.2, with a gateway in front of OAP that lets only `/graphql` through, and while OAP already follows as many logs as it may (`SW_QUERY_STREAM_MAX_FOLLOW_STREAMS`, 50 by default). There is nothing to configure in Horizon; press **Pause** and **Start** to let it try to follow again. An OAP found not to offer the stream is asked again after five minutes. Read over GraphQL, a window holds the first 10,000 lines at most and nothing says when there were more, so pick a shorter **Window** for a container that writes a lot.

When lines come seconds late and many at once, a proxy between the browser and Horizon may be holding them back — see [Server](../setup/server.md#behind-a-buffering-proxy).

### Include and exclude filters

Two filter rows narrow what the tail shows. **Include** keeps only lines that match; **Exclude** drops lines that match. Type an expression and press **Enter** to add it as a chip; the **×** on a chip removes it. Both are evaluated by OAP as **full-line regular expressions** (for example `.*error.*`), so they match against the whole log line, not a substring. Multiple expressions in a row stack as additional conditions.

### Time precision

Pod-log windows are **second-precision** — this is a live tail, anchored at the current second. The longest window is **Last 30m**.

### Troubleshooting pod logs

On-demand pod logs are **disabled by default on OAP** because container logs can leak secrets. When the feature is off, or when the pod can't be resolved, OAP returns a reason instead of data and Horizon shows it in a banner rather than an empty pane. The common cases:

- **"Logs unavailable" with a reason.** If the reason indicates the feature is off, enable on-demand pod logs on the OAP side by setting `SW_ENABLE_ON_DEMAND_POD_LOG=true`. If it indicates the pod wasn't found, the instance you picked points at a pod that no longer exists (a finished rollout or a scaled-down replica) — pick a currently-running pod.

- **A mesh Pod is listed twice, and one of the two shows "Logs unavailable".** OAP holds the Pod under two names. Its `k8s-mesh` access log analysis names it `<pod>.<namespace>`. The Envoy metrics and [SkyWalking Rover](https://github.com/apache/skywalking-rover) name it `<pod>`, and do not tell OAP which Pod to read the logs from. Pick the entry that ends with the namespace. To get one entry for each Pod, let OAP use `mx-mesh` instead, which works only when Istio's metadata exchange is enabled: replace `k8s-mesh` with `mx-mesh` in `SW_ENVOY_METRIC_ALS_HTTP_ANALYSIS` and `SW_ENVOY_METRIC_ALS_TCP_ANALYSIS`, leave other entries such as `persistence` in place, and keep Rover's default names. The Pods then go on under the plain name, and their earlier access log metrics stay under the old one. See [Envoy access log analysis](https://skywalking.apache.org/docs/main/next/en/setup/envoy/als_setting/).

- **"The container stopped."** The container ended while it was followed — a rollout, a scale-down or a crash. Its last lines stay on screen. Press **Start** to tail the container again if it was restarted, or pick a running pod.

- **"OAP stopped before the end, so lines may be missing."** A read of the window broke off, for the reason given. The lines that had arrived are shown; the next poll, or **Refresh** on Log inspect, reads the window again.

- **The tail stops with another message.** The connection broke soon after the tail started, or a poll failed. The lines read before a broken connection stay on screen. Press **Start** to try again.

## Permissions

Both tabs — stored log queries, tag autocomplete, the container list, and the on-demand tail — require the `logs:read` permission. See [Roles and Permissions](../access-control/rbac.md).
