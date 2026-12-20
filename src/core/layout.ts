// How the form is arranged. The schema decides *what* can be edited; this file only decides
// where it appears. Fields a layout does not mention are still shown (see `groupsFor`), so a
// field added to the schema can never become unreachable.

export interface Section {
  id: string;
  title: string;
  blurb: string;
  /** Top-level config keys shown in this section. */
  fields: string[];
}

export const sections: Section[] = [
  { id: "general", title: "General", blurb: "Gateway name and logging.", fields: ["version", "name", "logging"] },
  {
    id: "server",
    title: "Server",
    blurb: "Listeners, timeouts, TLS, compression, and connection pools.",
    fields: ["server"],
  },
  {
    id: "endpoints",
    title: "Endpoints",
    blurb: "Routes and the backends they call.",
    fields: ["endpoints", "default_backend"],
  },
  { id: "auth", title: "Authentication", blurb: "Default authentication for every endpoint.", fields: ["auth"] },
  { id: "rate_limit", title: "Rate limit", blurb: "Default rate limit for every endpoint.", fields: ["rate_limit"] },
  { id: "cors", title: "CORS", blurb: "Default CORS policy for every endpoint.", fields: ["cors"] },
  {
    id: "headers",
    title: "Headers & forwarding",
    blurb: "What is forwarded to backends and returned to clients by default.",
    fields: [
      "input_headers",
      "input_query_strings",
      "request_headers",
      "remove_request_headers",
      "response_headers",
      "set_response_headers",
      "remove_response_headers",
    ],
  },
  {
    id: "observability",
    title: "Observability",
    blurb: "Metrics buckets and tracing.",
    fields: ["metrics", "tracing"],
  },
  { id: "cluster", title: "Cluster", blurb: "Share state between replicas through Redis.", fields: ["cluster"] },
  { id: "l4", title: "Layer 4 proxy", blurb: "Raw TCP and UDP listeners.", fields: ["l4"] },
];

export interface Group {
  title: string;
  fields: string[];
  /** Start collapsed. */
  collapsed?: boolean;
}

/** Field groups for the larger structs, keyed by `$defs` name. */
export const layouts: Record<string, Group[]> = {
  ServerConfig: [
    {
      title: "Listeners",
      fields: [
        "listen",
        "http_listen",
        "admin_listen",
        "max_connections",
        "trusted_proxies",
        "proxy_protocol",
        "proxy_protocol_trusted_proxies",
      ],
    },
    {
      title: "Timeouts",
      fields: [
        "timeout",
        "connect_timeout",
        "header_read_timeout",
        "idle_timeout",
        "write_timeout",
        "shutdown_timeout",
        "tls_handshake_timeout",
      ],
    },
    {
      title: "Requests",
      fields: ["max_body_bytes", "access_log", "request_id_header", "metrics_enabled", "health_enabled", "tcp_nodelay"],
    },
    { title: "TLS", fields: ["tls", "https_redirect"] },
    { title: "Compression", fields: ["compression"] },
    {
      title: "Response cache",
      fields: ["cache_max_bytes", "cache_total_max_bytes", "cache_stale_while_revalidate"],
      collapsed: true,
    },
    {
      title: "Upstream connections",
      fields: [
        "pool_max_idle_per_host",
        "pool_idle_timeout",
        "upstream_tcp_keepalive",
        "upstream_http2_keep_alive_interval",
        "upstream_http2_keep_alive_timeout",
      ],
      collapsed: true,
    },
    { title: "HTTP/2 keep-alive", fields: ["http2_keep_alive_interval", "http2_keep_alive_timeout"], collapsed: true },
    {
      title: "HTTP/3",
      fields: [
        "http3",
        "http3_advertised_port",
        "http3_alt_svc_max_age",
        "http3_max_concurrent_bidi_streams",
        "http3_max_concurrent_uni_streams",
        "http3_max_field_section_size",
        "http3_receive_window",
        "http3_stream_receive_window",
        "http3_keep_alive_interval",
      ],
      collapsed: true,
    },
  ],
  EndpointConfig: [
    {
      title: "Route",
      fields: ["path", "path_type", "method", "hosts", "listener_protocol", "match_headers", "match_query_params"],
    },
    { title: "Backends", fields: ["output_encoding", "backends"] },
    {
      title: "Respond without a backend",
      fields: ["redirect", "static_status", "static_files"],
      collapsed: true,
    },
    { title: "Security", fields: ["auth", "authorization", "rate_limit", "cors"], collapsed: true },
    {
      title: "Request forwarding",
      fields: [
        "input_headers",
        "input_query_strings",
        "request_headers",
        "add_request_headers",
        "remove_request_headers",
      ],
      collapsed: true,
    },
    {
      title: "Response",
      fields: ["response_headers", "set_response_headers", "remove_response_headers", "compression"],
      collapsed: true,
    },
    { title: "Caching", fields: ["cache_ttl", "cache_max_bytes", "cache_stale_while_revalidate"], collapsed: true },
    { title: "Limits & logging", fields: ["timeout", "max_body_bytes", "access_log"], collapsed: true },
    { title: "Traffic mirror", fields: ["mirror"], collapsed: true },
  ],
  BackendConfig: [
    {
      title: "Upstream",
      fields: [
        "hosts",
        "discovery",
        "lb_strategy",
        "url_pattern",
        "strip_prefix",
        "add_prefix",
        "method",
        "host_header",
        "preserve_host",
      ],
    },
    {
      title: "JSON response shaping",
      fields: ["group", "target", "is_collection", "allow", "deny", "mapping", "on_error", "fallback"],
      collapsed: true,
    },
    { title: "Request headers", fields: ["extra_headers", "remove_request_headers"], collapsed: true },
    {
      title: "Timeouts & retries",
      fields: [
        "timeout",
        "connect_timeout",
        "retries",
        "retry_backoff",
        "retry_non_idempotent",
        "retry_on_status",
        "retry_budget",
      ],
      collapsed: true,
    },
    {
      title: "Health & failure handling",
      fields: ["circuit_breaker", "health_check", "outlier_detection"],
      collapsed: true,
    },
    {
      title: "Connection",
      fields: [
        "http2_only",
        "http1_only",
        "pool_max_idle_per_host",
        "pool_idle_timeout",
        "http2_keep_alive_interval",
        "http2_keep_alive_timeout",
        "tls",
      ],
      collapsed: true,
    },
  ],
};

/**
 * The groups to render for a struct. Structs without a layout get one untitled group; fields
 * a layout forgot are appended in an "Other" group.
 */
export function groupsFor(defName: string | undefined, properties: string[]): Group[] {
  const layout = defName ? layouts[defName] : undefined;
  if (!layout) return [{ title: "", fields: properties }];
  const placed = new Set(layout.flatMap(group => group.fields));
  const rest = properties.filter(name => !placed.has(name));
  return rest.length ? [...layout, { title: "Other", fields: rest }] : layout;
}
