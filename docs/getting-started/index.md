---
title: Getting Started
description: Quick start guides and basic configuration
---

# Getting Started

Welcome to Model Proxy v3! This section covers the basics to get you up and running quickly.

## Guides

- [Configuration Guide](./configuration-guide.md) — Minimal `proxy_config.toml` walkthrough with model categories, `upstream_mode`, per-model overrides, wildcards, and extended thinking/reasoning notes
- [SSD Spool (opt-in)](./spool-guide.md) — `[spool]` field table, per-path request/response and SSE behavior, §5.9 admission budget, §5.8 external upload, disk lifecycle
- [Example Configuration](./proxy_config.example.toml) — Fully commented config covering every section and option
- [README Details](./README_DETAILS.md) — Additional details from the main README

## Quick Start

1. **Install**: `git clone <repo-url> && cd model_proxy_v3 && npm install`
2. **Configure**: `cp docs/getting-started/proxy_config.example.toml proxy_config.toml` and edit
3. **Run**: `npm run server` — starts on http://localhost:8788
4. **Test**: Send a request to `/v1/messages` with your API key

## Nginx Config Advice (Request / Response Buffering)

Model Proxy v3 automatically sets `X-Accel-Buffering: no` on `text/event-stream` responses (and flushes SSE headers immediately) so Nginx / APISIX / OpenResty do not buffer streaming chunks by default. If your gateway overrides `X-Accel-Buffering` or you also want to disable TCP coalescing, configure Nginx as follows:

```nginx
http {
    # Send small packets immediately without waiting (disables Nagle's algorithm)
    tcp_nodelay on;

    # Optional: disable packet coalescing for headers/files if you want zero delay
    tcp_nopush off;

    # ... your server blocks ...
}

location / {
    proxy_pass http://127.0.0.1:8788;
    proxy_buffering off;
}
```

For full Nginx reverse-proxy auth examples, see [Nginx Configuration](../reference/nginx_conf/).

## Next Steps

- [Model Routing & Aliases](../reference/routing-and-aliases.md) — Full routing reference
- [API Endpoints](../api/api-endpoints.md) — All endpoint details
- [Configuration Reference](../reference/configuration-reference.md) — Complete field-by-field reference
- [Agent Integrations](../guides/agents/) — Per-agent setup guides