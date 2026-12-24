# Server Listener

HTTP listener for the Horizon BFF. It also serves the built UI: the container image and the binary tarball carry the UI beside the server and serve it without you pointing at it, and `staticDir` is the override for a layout that differs.

```yaml
server:
  host: 127.0.0.1
  port: 8081
  staticDir: /opt/horizon/ui/dist     # optional override
```

## Fields

| Field | Type | Default | Required | Notes |
|---|---|---|---|---|
| `host` | string | `127.0.0.1` | no | Interface to bind. Set `0.0.0.0` to listen on all interfaces (production behind TLS terminator). |
| `port` | number | `8081` | no | TCP port. Must be a positive integer. |
| `staticDir` | string | — | no | Override: filesystem path to a directory of pre-built UI assets. Leave it unset for the published image and tarball — they carry the UI next to the server and it is found automatically. Set it only when your own layout puts the built UI somewhere else. Either way the UI is served with SPA-style fallback: any 404 outside `/api/*` returns `index.html` so client-side routing works. When no UI is found, the BFF serves API routes only — which is what a source checkout running the Vite dev server separately wants. |

## Common shapes

### Dev (UI and BFF separate)

```yaml
server:
  host: 127.0.0.1
  port: 8081
```

Run `pnpm --filter ui dev` separately. The Vite dev server listens on port 9091 and proxies `/api/*` to the BFF.

### Production (single port)

```yaml
server:
  host: 0.0.0.0
  port: 8081
session:
  cookieSecure: true
```

Browser hits a TLS terminator → BFF on port 8081. The BFF serves UI bundles and API routes from the same origin (no CORS gymnastics, no extra reverse proxy). Nothing points at the UI here: the packaged layouts carry it. Add `staticDir` only if you assembled your own layout and moved the built UI elsewhere.

### Behind a path prefix

Horizon can be served under a path prefix such as `/horizon/`, but the prefix is **baked into the UI at build time** — it is not a `horizon.yaml` field and cannot be changed on a running server. Two things have to agree: the artifact is built for the prefix, and the reverse proxy strips the prefix before forwarding. Horizon itself always answers at the root.

The published container image and binary tarball are built for `/`, so a prefixed deployment means producing the artifact yourself. Set `HORIZON_UI_BASE` on the [source build](overview.md#source-build):

```sh
HORIZON_UI_BASE=/horizon/ pnpm package
```

Every page URL, static asset, and API call in that build then resolves under `/horizon/`. The variable is read by the source build only — `docker build` does not pass it into its build stage, so the prefixed artifact is the `pnpm package` output, run directly or copied into an image of your own.

Then strip the prefix at the proxy — with nginx, the trailing slash on `proxy_pass` is what does it:

```nginx
location /horizon/ {
    proxy_pass http://127.0.0.1:8081/;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

Getting one half without the other shows up as a blank page in both directions:

- **Built for the prefix, but the proxy forwards it unchanged** — Horizon serves from the root, so `/horizon/assets/…` matches no file and comes back as the SPA fallback `index.html` instead of the asset.

- **Proxy strips it, but the build is the default root one** — the page loads, then asks for its assets and API at `/…`, which is outside the `/horizon/` location and never reaches Horizon.

### Behind a buffering proxy

Two pages read a response while Horizon is still writing it: the [AI Assistant](../operate/ai-assistant.md) and a followed [Pod log](../operate/logs.md#followed-or-polled). A proxy that collects a response before passing it on holds their lines back. Horizon asks for no buffering with the header `X-Accel-Buffering: no`, which nginx obeys by default; other proxies may need their own setting.

A followed Pod log stays open for up to 30 minutes, and Horizon writes to it at least every 10 seconds unless OAP is configured otherwise, so an idle timeout of a minute at the proxy is enough. A proxy that limits how long a whole response may take cuts the log at that limit, and Horizon opens it again from the last line.

Each followed log holds one connection for as long as its page is visible. A browser opens about six connections to one address over HTTP/1.1, so serve Horizon over HTTP/2 at the TLS terminator if operators keep several tails side by side.
