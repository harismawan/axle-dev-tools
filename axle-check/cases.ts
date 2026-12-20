// Inputs for the round-trip check in roundtrip.test.ts: each one is a YAML file (and the
// environment it is loaded with). They cover YAML features, number and null spellings,
// placeholders in every quoting style, and the cases where leaving out a default could matter.

export interface Case {
  label: string;
  input: string;
  env: Record<string, string>;
}

const ENV_0: Record<string, string> = {};
const ENV_1: Record<string, string> = {
  A: "5",
  B: "true",
  BS: "a\\b",
  COLON: "k: v",
  EMPTY: "",
  HASH: "a #b",
  LEAD: "*star",
  NL: "x\ny",
  Q: 'say "hi"',
  S: "hello",
  SQ: "it's",
};
const ENV_2: Record<string, string> = { A: "5", B: "true", H1: "http://h:1", H2: "http://h:2", S: "hello" };
const ENV_3: Record<string, string> = { JWT_ISSUER: "https://idp" };

export const cases: Case[] = [
  {
    label: "sample",
    input:
      'version: 1\nname: axle-gateway\n\nserver:\n  listen: "0.0.0.0:8080"\n  # Optional dedicated listener for /__health, /__ready, and /__metrics (recommended in production):\n  # admin_listen: "127.0.0.1:9090"\n  timeout: "3s"\n  max_body_bytes: 4194304 # 4 MiB\n  pool_max_idle_per_host: 128\n  pool_idle_timeout: "90s"\n  tcp_nodelay: true\n  metrics_enabled: true # GET /__metrics (Prometheus format, global + per-endpoint + per-backend)\n  health_enabled: true  # GET /__health & GET /__ready\n  shutdown_timeout: "10s"\n  access_log: false\n  request_id_header: "X-Request-Id"\n  # Trust upstream reverse proxies for real client IP extraction (X-Forwarded-For)\n  trusted_proxies:\n    - "127.0.0.1/32"\n    - "10.0.0.0/8"\n  # Optional response compression for JSON/buffered payloads\n  compression:\n    enabled: true\n    min_bytes: 1024\n    gzip: true\n    brotli: true\n  # Optional TLS termination (HTTPS + HTTP/2 ALPN + optional HTTP/3 QUIC)\n  # tls:\n  #   cert_path: "/etc/axle/tls.crt"\n  #   key_path: "/etc/axle/tls.key"\n  #   http3: true\n  #   min_version: "VersionTLS13"\n\nlogging:\n  level: "info"\n  format: "pretty" # "pretty" | "json"\n\n# Opt-in Redis/Valkey cluster mode for sharing rate limits, L2 caches,\n# circuit breakers, and host health across replicas (disabled by default):\n# cluster:\n#   enabled: true\n#   redis:\n#     url: "${AXLE_REDIS_URL:-redis://127.0.0.1:6379}" # prefer rediss:// in production\n#     username: "${AXLE_REDIS_USER:-}"\n#     password: "${AXLE_REDIS_PASSWORD:-}"\n#     key_prefix: "axle:"\n#     timeout: "50ms"\n#     pool_size: 8\n#   rate_limit:\n#     enabled: true\n#     mode: "exact"          # "exact" (default) | "batched"\n#     max_batch: 16\n#     settle_interval: "50ms"\n#   cache:\n#     enabled: true\n#     max_entry_bytes: 1048576 # 1 MiB\n#   introspection:\n#     enabled: true\n#   circuit_breaker:\n#     enabled: true\n#   health:\n#     enabled: true\n#     max_remote_ejection_percent: 50\n\ncors:\n  allow_origins: ["*"]\n  allow_methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]\n  allow_headers: ["Authorization", "Content-Type", "X-API-Key"]\n  expose_headers: ["X-Axle-Cache", "X-Request-Id"]\n  max_age: "12h"\n\n# Global lock-free GCRA rate limiter\nrate_limit:\n  per_second: 5000\n  burst: 10000\n  strategy: "ip" # "global" | "ip" | "header" | "api_key" | "jwt_claim"\n\nendpoints:\n  # 1. BFF fan-out & response aggregation (parallel backend calls + nested mapping + fallback + retries)\n  - path: "/v1/users/{id}/summary"\n    method: "GET"\n    timeout: "2s"\n    output_encoding: "json"\n    cache_ttl: "10s"\n    input_headers: ["Accept", "X-Request-Id"]\n    input_query_strings: ["lang"]\n    response_headers:\n      X-Gateway: "axle"\n    backends:\n      - hosts:\n          - "${USERS_HOST:-https://jsonplaceholder.typicode.com}"\n        url_pattern: "/users/{id}"\n        group: "user"\n        retries: 2\n        retry_backoff: "50ms"\n        allow: ["id", "name", "username", "email", "address.city"]\n        mapping:\n          email: "contact.email"\n          address.city: "city"\n        circuit_breaker:\n          max_errors: 5\n          timeout: "30s"\n\n      - hosts:\n          - "${POSTS_HOST:-https://jsonplaceholder.typicode.com}"\n        url_pattern: "/posts?userId={id}"\n        group: "posts"\n        is_collection: true\n        # Static fallback JSON if posts service fails\n        fallback:\n          collection: []\n          degraded: true\n\n  # 2. Protected endpoint with JWT + claim propagation (also supports jwks_url)\n  # Required env var: JWT_SECRET (at least 32 bytes for HS256/HS384/HS512)\n  - path: "/v1/private/profile/{id}"\n    method: "GET"\n    output_encoding: "json"\n    auth:\n      jwt:\n        secret: "${JWT_SECRET}"\n        # jwks_url: "https://auth.example.com/.well-known/jwks.json"\n        # jwks_refresh_interval: "5m"\n        algorithm: "HS256"\n        header: "Authorization"\n        propagate_claims:\n          sub: "X-Auth-Subject"\n          role: "X-Auth-Role"\n    rate_limit:\n      per_second: 100\n      burst: 200\n      strategy: "ip"\n    backends:\n      - hosts:\n          - "${USERS_HOST:-https://jsonplaceholder.typicode.com}"\n        url_pattern: "/users/{id}"\n        deny: ["address.geo", "company"]\n\n  # 3. Protected endpoint with API Key\n  # Required env var: INTERNAL_API_KEY (non-empty)\n  - path: "/v1/internal/todos/{id}"\n    method: "GET"\n    output_encoding: "json"\n    auth:\n      api_key:\n        header: "X-API-Key"\n        keys:\n          - "${INTERNAL_API_KEY}"\n    backends:\n      - hosts:\n          - "${USERS_HOST:-https://jsonplaceholder.typicode.com}"\n        url_pattern: "/todos/{id}"\n\n  # 4. Zero-copy streaming No-Op pass-through (supports raw HTTP, SSE, WebSocket & gRPC/H2 trailers)\n  - path: "/v1/proxy/{*rest}"\n    method: "ANY"\n    output_encoding: "no-op"\n    input_headers: ["*"]\n    input_query_strings: ["*"]\n    backends:\n      - hosts:\n          - "${UPSTREAM_HOST:-https://jsonplaceholder.typicode.com}"\n        url_pattern: "/{rest}"\n\n  # 5. Optional built-in static / SPA file server (uncomment to serve a frontend bundle)\n  # - path: "/"\n  #   path_type: "prefix"\n  #   method: "GET"\n  #   static_files:\n  #     root: "/var/www/dist"\n  #     spa_fallback: "index.html"\n  #     precompressed: true\n\n# Optional standalone Layer 4 TCP/UDP proxy listeners:\n# l4:\n#   max_tcp_connections: 4096\n#   max_udp_sessions: 1024\n#   max_udp_sessions_per_port: 512\n#   tcp_drain_timeout: "5s"\n#   tcp:\n#     - listen: "0.0.0.0:5432"\n#       backends: ["127.0.0.1:15432"]\n#       sticky_ip: true\n',
    env: ENV_0,
  },
  {
    label: "global input_headers + endpoint input_headers: []",
    input:
      'input_headers: ["*"]\nendpoints:\n  - path: /a\n    input_headers: []\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "endpoint access_log false vs server true",
    input:
      "server:\n  access_log: true\nendpoints:\n  - path: /a\n    access_log: false\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "upstream_tcp_keepalive null",
    input:
      "server:\n  upstream_tcp_keepalive: null\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "upstream_tcp_keepalive 0s",
    input:
      "server:\n  upstream_tcp_keepalive: 0s\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "upstream_tcp_keepalive 60s",
    input:
      "server:\n  upstream_tcp_keepalive: 60s\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "upstream_tcp_keepalive 1m",
    input:
      "server:\n  upstream_tcp_keepalive: 1m\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "upstream_http2_keep_alive_interval null",
    input:
      "server:\n  upstream_http2_keep_alive_interval: null\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "upstream_http2_keep_alive_interval ~",
    input:
      "server:\n  upstream_http2_keep_alive_interval: ~\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "upstream_http2_keep_alive_interval empty",
    input:
      "server:\n  upstream_http2_keep_alive_interval:\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "cors: {}",
    input: "cors: {}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "cors empty value",
    input: "cors:\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "cors allow_origins []",
    input: "cors:\n  allow_origins: []\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "cors allow_methods [] ",
    input:
      "cors:\n  allow_methods: []\n  allow_headers: []\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "cors allow_origins default reordered methods",
    input:
      "cors:\n  allow_methods: [POST, GET, PUT, PATCH, DELETE, OPTIONS]\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "https_redirect exclude_paths []",
    input:
      "server:\n  listen: 0.0.0.0:8443\n  http_listen: 0.0.0.0:8081\n  tls:\n    cert_path: /x\n    key_path: /y\n  https_redirect:\n    exclude_paths: []\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "endpoint cors {} overriding global",
    input:
      "cors:\n  allow_origins: [https://a.example]\nendpoints:\n  - path: /a\n    cors: {}\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "endpoint compression {}",
    input:
      "server:\n  compression:\n    enabled: false\nendpoints:\n  - path: /a\n    compression: {}\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "endpoint compression enabled true explicit",
    input:
      "server:\n  compression:\n    enabled: false\nendpoints:\n  - path: /a\n    compression:\n      enabled: true\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "endpoint rate_limit disabled",
    input:
      "rate_limit:\n  per_second: 5\nendpoints:\n  - path: /a\n    rate_limit:\n      disabled: true\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "endpoint auth null",
    input:
      "auth:\n  api_key:\n    keys: [abc]\nendpoints:\n  - path: /a\n    auth: null\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "endpoint auth {}",
    input:
      "auth:\n  api_key:\n    keys: [abc]\nendpoints:\n  - path: /a\n    auth: {}\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "endpoint timeout equal server default",
    input:
      "server:\n  timeout: 10s\nendpoints:\n  - path: /a\n    timeout: 3s\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "backend timeout",
    input:
      "endpoints:\n  - path: /a\n    timeout: 9s\n    backends:\n      - hosts: [http://h:1]\n        timeout: 3s\n",
    env: ENV_0,
  },
  {
    label: "cache_stale 0s endpoint",
    input:
      "server:\n  cache_stale_while_revalidate: 30s\nendpoints:\n  - path: /a\n    cache_ttl: 10s\n    cache_stale_while_revalidate: 0s\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "tls block empty-ish",
    input:
      "server:\n  tls:\n    cert_path: /x\n    key_path: /y\n    http3: false\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "server: {} / logging: {}",
    input:
      "server: {}\nlogging: {}\nmetrics: {}\ntracing: {}\nl4: {}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "server null",
    input: "server:\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "server ~",
    input: "server: ~\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  { label: "endpoints null", input: "endpoints: ~\ndefault_backend:\n  hosts: [http://h:1]\n", env: ENV_0 },
  {
    label: "cluster nested defaults",
    input:
      "cluster:\n  enabled: false\n  redis: {}\n  rate_limit:\n    enabled: true\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "cluster enabled",
    input:
      'cluster:\n  enabled: true\n  redis:\n    url: redis://127.0.0.1:6379\n    key_prefix: "axle:"\n    timeout: 50ms\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "jwt audience [] vs null",
    input:
      'auth:\n  jwt:\n    secret: "${JWT_SECRET}"\n    audience: []\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "jwt audience null",
    input:
      'auth:\n  jwt:\n    secret: "${JWT_SECRET}"\n    audience: null\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "duration variants timeout 3000ms",
    input:
      "server:\n  timeout: 3000ms\n  pool_idle_timeout: 1m 30s\n  write_timeout: 1min\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "duration 0.5s",
    input: "server:\n  timeout: 0.5s\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "duration '3 s'",
    input: 'server:\n  timeout: "3 s"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "duration 1h30m",
    input: "server:\n  timeout: 1h30m\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "duration bare number",
    input: "server:\n  timeout: 3\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "duration 3S upper",
    input: "server:\n  timeout: 3S\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "duration 1M month",
    input: "cors:\n  max_age: 1M\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "duration 1µs",
    input: "server:\n  timeout: 1\u00b5s\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "duration '1 day'",
    input: 'cors:\n  max_age: "1 day"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "duration 0s for timeout",
    input: "server:\n  timeout: 0s\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "duration huge",
    input:
      "cors:\n  max_age: 99999999999999999999y\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "duration leading plus / 1.5h",
    input: "cors:\n  max_age: 1.5h\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "duration 12h spaces",
    input: 'cors:\n  max_age: " 12h "\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "discovery required port",
    input:
      "endpoints:\n  - path: /a\n    backends:\n      - discovery:\n          dns: users.internal\n          port: 8080\n          scheme: http\n",
    env: ENV_0,
  },
  {
    label: "mirror",
    input:
      "endpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n    mirror:\n      backend:\n        hosts: [http://m:1]\n      percentage: 100\n      max_body_size: 0\n",
    env: ENV_0,
  },
  {
    label: "static_files",
    input: 'endpoints:\n  - path: /a\n    static_files:\n      root: /var/www\n      index: ""\n',
    env: ENV_0,
  },
  {
    label: "static_files index default",
    input: "endpoints:\n  - path: /a\n    static_files:\n      root: /var/www\n      index: index.html\n",
    env: ENV_0,
  },
  {
    label: "redirect",
    input: "endpoints:\n  - path: /a\n    redirect:\n      status_code: 301\n      hostname: x.example\n",
    env: ENV_0,
  },
  { label: "redirect {}", input: "endpoints:\n  - path: /a\n    redirect: {}\n", env: ENV_0 },
  { label: "static_status", input: "endpoints:\n  - path: /a\n    static_status: 404\n", env: ENV_0 },
  {
    label: "l4",
    input:
      "l4:\n  tcp:\n    - listen: 127.0.0.1:5432\n      backends: [10.0.0.1:5432]\n      proxy_protocol: v2\n      sticky_ip: false\n  udp:\n    - listen: 127.0.0.1:5353\n      backends: [10.0.0.1:53]\n",
    env: ENV_0,
  },
  {
    label: "fallback null explicit",
    input: "endpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n        fallback: null\n",
    env: ENV_0,
  },
  {
    label: "fallback {} ",
    input: "endpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n        fallback: {}\n",
    env: ENV_0,
  },
  {
    label: "fallback [] ",
    input: "endpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n        fallback: []\n",
    env: ENV_0,
  },
  {
    label: "fallback scalar types",
    input:
      'endpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n        fallback:\n          a: 1\n          b: 1.0\n          c: "1"\n          d: yes\n          e: 0x10\n          f: ~\n          g: [1, "2", three]\n          h: 1e3\n          i: .inf\n          j: 12345678901234567890\n          k: -0\n          l: 010\n          m: true\n          n: "true"\n',
    env: ENV_0,
  },
  {
    label: "fallback false/0/empty",
    input: "endpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n        fallback: false\n",
    env: ENV_0,
  },
  {
    label: "fallback 0",
    input: "endpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n        fallback: 0\n",
    env: ENV_0,
  },
  {
    label: "fallback empty string",
    input: 'endpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n        fallback: ""\n',
    env: ENV_0,
  },
  {
    label: "weighted host weight 1",
    input:
      "endpoints:\n  - path: /a\n    backends:\n      - hosts:\n          - url: http://h:1\n            weight: 1\n          - url: http://h:2\n            weight: 3\n",
    env: ENV_0,
  },
  {
    label: "version 1 explicit",
    input: "version: 1\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "tracing protocol null",
    input:
      "tracing:\n  protocol: null\n  sample_ratio: 1.0\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "rate_limit per_second 0 disabled",
    input:
      "rate_limit:\n  disabled: true\n  per_second: 0\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "intro circuit breaker {}",
    input:
      'auth:\n  introspection:\n    url: https://idp.example/introspect\n    client_id: a\n    client_secret: "${INTERNAL_API_KEY}"\n    circuit_breaker: {}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "http_listen empty string",
    input: 'server:\n  admin_listen: ""\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "redis username empty",
    input:
      'cluster:\n  redis:\n    username: ""\n    password: ""\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "min_version",
    input:
      "server:\n  tls:\n    cert_path: /x\n    key_path: /y\n    min_version: VersionTLS13\n    curve_preferences: []\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "anchor/alias scalar",
    input:
      "name: &n edge\nlogging:\n  level: *n\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "anchor/alias map",
    input:
      'request_headers: &h\n  X-A: "1"\nresponse_headers: *h\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "merge key",
    input:
      'x-base: &b\n  X-A: "1"\nresponse_headers:\n  <<: *b\n  X-B: "2"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "merge key in endpoint",
    input: "endpoints:\n  - &e\n    path: /a\n    backends:\n      - hosts: [http://h:1]\n  - <<: *e\n    path: /b\n",
    env: ENV_0,
  },
  {
    label: "anchor on endpoint list item + alias",
    input:
      "endpoints:\n  - path: /a\n    backends: &bk\n      - hosts: [http://h:1]\n  - path: /b\n    backends: *bk\n",
    env: ENV_0,
  },
  {
    label: "block literal keep",
    input: "name: |+\n  edge\n\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "block literal strip",
    input: "name: |-\n  edge\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "block literal clip",
    input: "name: |\n  edge\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "block folded",
    input: "name: >\n  edge\n  two\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "block literal multi-line with trailing spaces",
    input: "name: |\n  line one  \n  line two\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "block literal leading spaces",
    input: "name: |2\n    indented\n  not\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "block literal leading blank line",
    input: "name: |\n\n  x\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "multi-line plain",
    input: "name: one\n  two\n  three\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "multi-line dq with escapes",
    input: 'name: "one\\ntwo"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "dq string with tab",
    input: 'name: "a\\tb"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "dq string with CR",
    input: 'name: "a\\rb"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "string with only newline",
    input: 'name: "\\n"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "string leading space multi-line",
    input: 'name: "  a\\n b"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "string CRLF",
    input: 'name: "a\\r\\nb"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "string with NUL-ish control",
    input: 'name: "a\\u0001b"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "string unicode",
    input:
      'name: "h\u00e9llo \u2603 \\U0001F600"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "string with trailing newline only",
    input: 'name: "edge\\n"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "string with \\u2028",
    input: 'name: "a\\u2028b"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "string with nbsp \\u0085",
    input: 'name: "a\\u0085b"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "tagged !!str number",
    input: "name: !!str 123\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "tagged !!int in int",
    input:
      'server:\n  max_connections: !!int "100"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "tagged !!str in int field",
    input:
      "server:\n  max_connections: !!str 100\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "tagged !!binary",
    input: "name: !!binary aGVsbG8=\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "tagged !!float",
    input:
      "tracing:\n  sample_ratio: !!float 1\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "custom tag",
    input: "name: !foo bar\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "non-string key int",
    input: "response_headers:\n  123: v\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "non-string key bool",
    input: "response_headers:\n  true: v\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "non-string key null",
    input: "response_headers:\n  ~: v\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "non-string key null empty",
    input: "response_headers:\n  ? \n  : v\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "key float 1.0",
    input: "response_headers:\n  1.0: v\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "key hex",
    input: "response_headers:\n  0x10: v\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "quoted key needing quotes",
    input:
      'response_headers:\n  "a: b": v\n  "#c": w\n  "- d": x\n  "": y\n  " lead": z\n  "trail ": q\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "key true-like quoted",
    input:
      'response_headers:\n  "true": v\n  "null": w\n  "123": x\n  "~": y\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "key with newline",
    input: 'response_headers:\n  "a\\nb": v\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "complex key",
    input:
      "response_headers:\n  ? [a, b]\n  : v\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "duplicate keys",
    input: "name: a\nname: b\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "header values odd",
    input:
      'response_headers:\n  X-A: yes\n  X-B: ~\n  X-C: 1.0\n  X-D: 0x1F\n  X-E: 1e3\n  X-F: .inf\n  X-G: 2024-01-01\n  X-H: 010\n  X-I: +1\n  X-J: -0\n  X-K: 1_000\n  X-L: .NaN\n  X-M: TRUE\n  X-N: 12345678901234567890\n  X-O: 0.10\n  X-P: 1.\n  X-Q: "null"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "header value empty",
    input: 'response_headers:\n  X-A: ""\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "header value null-empty",
    input: "response_headers:\n  X-A:\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "hosts list odd scalars",
    input: "endpoints:\n  - path: /a\n    hosts: [1.0, true, 0x10, ~]\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "hosts list numeric",
    input: "endpoints:\n  - path: /a\n    hosts: [1.0, true, 0x10, 010]\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "path numeric-ish",
    input: "endpoints:\n  - path: /1\n    method: 1e3\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "int -0",
    input:
      "server:\n  pool_max_idle_per_host: -0\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "int 0x",
    input:
      "server:\n  pool_max_idle_per_host: 0xFF\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "int 1e3 in int",
    input:
      "server:\n  pool_max_idle_per_host: 1e3\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "int 5.0",
    input:
      "server:\n  pool_max_idle_per_host: 5.0\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "int 5.",
    input:
      "server:\n  pool_max_idle_per_host: 5.\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "int 0b101",
    input:
      "server:\n  pool_max_idle_per_host: 0b101\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "int 1_000",
    input:
      "server:\n  pool_max_idle_per_host: 1_000\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "int 1,000",
    input:
      "server:\n  pool_max_idle_per_host: 1,000\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "int 2^53",
    input:
      "server:\n  max_body_bytes: 9007199254740992\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "int 2^53-1",
    input:
      "server:\n  max_body_bytes: 9007199254740991\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "int > 2^53",
    input:
      "server:\n  cache_total_max_bytes: 9007199254740993\n  cache_max_bytes: 1\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "float 1e400",
    input: "rate_limit:\n  per_second: 1e400\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "float .inf",
    input: "rate_limit:\n  per_second: .inf\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "float .nan",
    input: "rate_limit:\n  per_second: .nan\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "float 1e21",
    input: "rate_limit:\n  per_second: 1e21\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "float 1e20",
    input: "rate_limit:\n  per_second: 1e20\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "float 123456789012345680000",
    input:
      "rate_limit:\n  per_second: 123456789012345680000\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "float 1e22 burst",
    input:
      "rate_limit:\n  per_second: 1.5e22\n  burst: 5\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "float 0.1+0.2ish",
    input:
      "rate_limit:\n  per_second: 0.30000000000000004\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "float 1e-7",
    input: "rate_limit:\n  per_second: 1e-7\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "float 5e-324",
    input: "rate_limit:\n  per_second: 5e-324\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "float 0x10 in float",
    input: "rate_limit:\n  per_second: 0x10\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "float 1_0.5",
    input: "rate_limit:\n  per_second: 1_0.5\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "float int in float 100",
    input: "rate_limit:\n  per_second: 100\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "float -0.0",
    input: "tracing:\n  sample_ratio: -0.0\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "bool variants",
    input:
      "server:\n  access_log: True\n  http3: FALSE\n  tcp_nodelay: false\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "null variants in nullable",
    input:
      "server:\n  http_listen: Null\n  admin_listen: NULL\n  connect_timeout: ~\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "string 'null' quoted in nullable",
    input: 'server:\n  admin_listen: "null"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "string '~' in string",
    input: 'name: "~"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "nullable string plain 'null' text via tilde-like",
    input: "tracing:\n  service_name: nULL\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "flow map",
    input:
      'server: {listen: "0.0.0.0:9000", access_log: true}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "doc markers",
    input: "---\nname: x\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n...\n",
    env: ENV_0,
  },
  { label: "two docs", input: "name: x\n---\nname: y\n", env: ENV_0 },
  {
    label: "directive",
    input:
      "%YAML 1.1\n---\nserver:\n  access_log: yes\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "yaml 1.1 directive octal",
    input:
      "%YAML 1.1\n---\nserver:\n  max_connections: 010\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "BOM",
    input: "\ufeffname: x\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "CRLF line endings",
    input: "name: x\r\nendpoints:\r\n  - path: /a\r\n    backends:\r\n      - hosts: [http://h:1]\r\n",
    env: ENV_0,
  },
  {
    label: "tabs after value",
    input: "name: x\t\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  { label: "empty file", input: "", env: ENV_0 },
  { label: "only comment", input: "# hi\n", env: ENV_0 },
  { label: "explicit null doc", input: "~\n", env: ENV_0 },
  { label: "top-level scalar", input: "hello\n", env: ENV_0 },
  {
    label: "key order: endpoints first",
    input:
      "endpoints:\n  - backends:\n      - url_pattern: /x\n        hosts: [http://h:1]\n    method: POST\n    path: /a\nname: z\n",
    env: ENV_0,
  },
  {
    label: "endpoint order preserved",
    input:
      "endpoints:\n  - path: /b\n    backends:\n      - hosts: [http://h:1]\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n  - path: /c\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "timestamp in string",
    input: "name: 2001-12-14t21:59:43.10-05:00\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "string with colon etc.",
    input:
      'name: "a: b #c \'d\' \\"e\\" \\\\ {f} [g] & * ! | > % @ `"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "string leading/trailing space",
    input: 'name: "  x  "\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "emoji key",
    input:
      'response_headers:\n  "X-\u2603": "v"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "very long string",
    input:
      'name: "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx y zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "long string with spaces (folding)",
    input:
      'name: "word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word "\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "long list flow",
    input:
      "server:\n  trusted_proxies: [10.0.0.0/16, 10.1.0.0/16, 10.2.0.0/16, 10.3.0.0/16, 10.4.0.0/16, 10.5.0.0/16, 10.6.0.0/16, 10.7.0.0/16, 10.8.0.0/16, 10.9.0.0/16, 10.10.0.0/16, 10.11.0.0/16, 10.12.0.0/16, 10.13.0.0/16, 10.14.0.0/16, 10.15.0.0/16, 10.16.0.0/16, 10.17.0.0/16, 10.18.0.0/16, 10.19.0.0/16, 10.20.0.0/16, 10.21.0.0/16, 10.22.0.0/16, 10.23.0.0/16, 10.24.0.0/16, 10.25.0.0/16, 10.26.0.0/16, 10.27.0.0/16, 10.28.0.0/16, 10.29.0.0/16]\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "flow list with commas in strings",
    input:
      'cors:\n  allow_headers: ["a,b", "c]d", "e\\"f", "g: h", " i", "#j"]\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "flow list item with ${ and specials",
    input:
      'cors:\n  allow_headers: ["${S:-a,b}", "x"]\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_1,
  },
  {
    label: "dq placeholder, env has quote",
    input: 'name: "${Q}"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_1,
  },
  {
    label: "dq placeholder, env has backslash",
    input: 'name: "${BS}"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_1,
  },
  {
    label: "dq placeholder, env has newline",
    input: 'name: "${NL}"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_1,
  },
  {
    label: "plain placeholder string, env has ' #'",
    input: "name: ${HASH}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_1,
  },
  {
    label: "plain placeholder string, env has ': '",
    input: "name: ${COLON}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_1,
  },
  {
    label: "sq placeholder, env has quote '",
    input: "name: '${SQ}'\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_1,
  },
  {
    label: "sq placeholder, env has backslash",
    input: "name: '${BS}'\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_1,
  },
  {
    label: "sq placeholder, env has dq",
    input: "name: '${Q}'\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_1,
  },
  {
    label: "sq placeholder, env has newline",
    input: "name: '${NL}'\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_1,
  },
  {
    label: "block placeholder, env has newline",
    input: "name: |-\n  ${NL}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_1,
  },
  {
    label: "block placeholder, env has backslash+quote",
    input: "name: |-\n  ${BS} ${Q}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_1,
  },
  {
    label: "folded placeholder, env has backslash",
    input: "name: >-\n  ${BS}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_1,
  },
  {
    label: "sq literal backslash-n near placeholder",
    input: "name: 'a\\n${S}'\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_1,
  },
  {
    label: "plain literal backslash",
    input: "name: C:\\dir\\${S}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_1,
  },
  {
    label: "default with dq in plain",
    input: 'name: ${U:-say "hi"}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_1,
  },
  {
    label: "default with backslash in plain",
    input: "name: ${U:-a\\nb}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_1,
  },
  {
    label: "default with backslash in sq",
    input: "name: '${U:-a\\tb}'\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_1,
  },
  {
    label: "default with sq in sq",
    input: "name: '${U:-it''s}'\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_1,
  },
  {
    label: "default with escaped dq in dq",
    input: 'name: "${U:-say \\"hi\\"}"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_1,
  },
  {
    label: "default with \\n escape in dq",
    input: 'name: "${U:-a\\nb}"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_1,
  },
  {
    label: "default with \\\\ in dq",
    input: 'name: "${U:-a\\\\b}"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_1,
  },
  {
    label: "default with unicode escape in dq",
    input: 'name: "${U:-\\u00e9}"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_1,
  },
  {
    label: "default containing }",
    input: 'name: "${U:-{a}}b}"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_1,
  },
  {
    label: "default containing unbalanced {",
    input: 'name: "${U:-{a}"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_1,
  },
  {
    label: "default containing $$",
    input: 'name: "${U:-cost $$5}"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_1,
  },
  {
    label: "default containing nested placeholder",
    input: 'name: "${U:-${S}}"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_1,
  },
  {
    label: "$$ plain",
    input: "name: a$$b\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_1,
  },
  {
    label: "$$ in sq",
    input: "name: 'a$$b'\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_1,
  },
  {
    label: "$$ in block",
    input: "name: |-\n  a$$b\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_1,
  },
  {
    label: "lone $",
    input: 'name: "a$b $ c$"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_1,
  },
  {
    label: "$${X} literal",
    input: 'name: "$${S}"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_1,
  },
  {
    label: "$$$${X}",
    input: 'name: "$$$${S}"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_1,
  },
  {
    label: "${ S } spaces (not placeholder)",
    input: 'name: "${ S }"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_1,
  },
  {
    label: "${S:=x}",
    input: 'name: "${S:=x}"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_1,
  },
  {
    label: "${S-x}",
    input: 'name: "${S-x}"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_1,
  },
  {
    label: "${S:+x}",
    input: 'name: "${S:+x}"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_1,
  },
  {
    label: "${S:}",
    input: 'name: "${S:}"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_1,
  },
  {
    label: "${S:-",
    input: 'name: "${S:-"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_1,
  },
  {
    label: "empty env -> default",
    input: 'name: "${EMPTY:-dflt}"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_1,
  },
  {
    label: "placeholder in comment",
    input: "name: x # ${S:?boom}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_1,
  },
  {
    label: ":? unset",
    input: 'name: "${UNSET:?need it}"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_1,
  },
  {
    label: "num placeholder default has ' #'",
    input:
      "server:\n  max_connections: ${U:-5 #x}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_1,
  },
  {
    label: "num placeholder msg has ': '",
    input:
      "server:\n  max_connections: ${A:?need: it}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_1,
  },
  {
    label: "num placeholder msg has ' #'",
    input:
      "server:\n  max_connections: ${A:?need #1}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_1,
  },
  {
    label: "num placeholder msg has {}",
    input:
      "server:\n  max_connections: ${A:?need {x}}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_1,
  },
  {
    label: "num placeholder msg has []",
    input:
      "server:\n  max_connections: ${A:?need [x], y}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_1,
  },
  {
    label: "num placeholder msg has quote",
    input:
      "server:\n  max_connections: ${A:?need \"x\" 'y'}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_1,
  },
  {
    label: "num placeholder dq with msg colon",
    input:
      'server:\n  max_connections: "${A:?need: it}"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_1,
  },
  {
    label: "num placeholder sq",
    input: "server:\n  max_connections: '${A}'\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_1,
  },
  {
    label: "num placeholder block",
    input:
      "server:\n  max_connections: |-\n    ${A}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_1,
  },
  {
    label: "bool placeholder sq",
    input: "server:\n  access_log: '${B}'\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_1,
  },
  {
    label: "num list flow placeholders",
    input:
      "endpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n        retry_on_status: [${U:-502}, 503]\n",
    env: ENV_1,
  },
  {
    label: "num list block placeholders",
    input:
      "endpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n        retry_on_status:\n          - ${U:-502}\n          - 503\n",
    env: ENV_1,
  },
  {
    label: "float list placeholder",
    input:
      "metrics:\n  latency_buckets:\n    - ${U:-0.5}\n    - 1.5\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_1,
  },
  {
    label: "nullable int placeholder -> empty",
    input: "endpoints:\n  - path: /a\n    max_body_bytes: ${EMPTY:-}\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_1,
  },
  {
    label: "nullable bool placeholder",
    input: "endpoints:\n  - path: /a\n    access_log: ${B}\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_1,
  },
  {
    label: "string field placeholder resolving to number-like",
    input: "name: ${A}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_1,
  },
  {
    label: "string field placeholder resolving to bool-like plain",
    input: "name: ${B}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_1,
  },
  {
    label: "string field placeholder resolving to empty plain",
    input: "name: ${EMPTY}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_1,
  },
  {
    label: "string field placeholder -> null word",
    input:
      "tracing:\n  service_name: ${U:-null}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_1,
  },
  {
    label: "nullable string placeholder empty plain",
    input: "tracing:\n  service_name: ${EMPTY}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_1,
  },
  {
    label: "nullable string placeholder ~",
    input: "tracing:\n  service_name: ${U:-~}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_1,
  },
  {
    label: "nullable duration placeholder empty",
    input:
      "server:\n  connect_timeout: ${EMPTY}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_1,
  },
  {
    label: "string placeholder -> leading *",
    input: "name: ${LEAD}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_1,
  },
  {
    label: "placeholder in key plain",
    input: "response_headers:\n  X-${S}: v\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_1,
  },
  {
    label: "placeholder in key dq, env hostile",
    input:
      'response_headers:\n  "X-${COLON}": v\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_1,
  },
  {
    label: "placeholder in key dq, env has quote",
    input: 'response_headers:\n  "X-${Q}": v\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_1,
  },
  {
    label: "placeholder key default with colon",
    input:
      'response_headers:\n  "${U:-a: b}": v\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_1,
  },
  {
    label: "placeholder key default leading ${",
    input: 'response_headers:\n  "${U:-k}": v\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_1,
  },
  {
    label: "placeholder key w/ hash default",
    input:
      'response_headers:\n  "${U:-a #b}": v\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_1,
  },
  {
    label: "placeholder key, env has hash",
    input: 'response_headers:\n  "${HASH}": v\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_1,
  },
  {
    label: "placeholder key leading, env leading *",
    input: 'response_headers:\n  "${LEAD}": v\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_1,
  },
  {
    label: "placeholder key env newline",
    input: 'response_headers:\n  "${NL}": v\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_1,
  },
  {
    label: "key with $$",
    input: 'response_headers:\n  "a$$b": v\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_1,
  },
  {
    label: "any-field placeholder plain",
    input:
      'endpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n        fallback:\n          n: ${A}\n          b: ${B}\n          s: "${A}"\n',
    env: ENV_1,
  },
  {
    label: "any-field number-like strings",
    input:
      "endpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n        fallback:\n          a: 0x10\n          b: 1e3\n          c: 1.0\n          d: 010\n          e: 12345678901234567890\n          f: 1.5\n          g: -0.0\n",
    env: ENV_1,
  },
  {
    label: "any-field big int",
    input:
      "endpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n        fallback: 12345678901234567890\n",
    env: ENV_1,
  },
  {
    label: "any-field float 1.0",
    input:
      "endpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n        fallback: {a: 1.0, b: 100.0, c: 1e3, d: 1.10}\n",
    env: ENV_1,
  },
  {
    label: "any-field yes/on/~",
    input:
      "endpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n        fallback: {a: yes, b: on, c: ~, d: Null, e: True, f: .inf, g: 0o17, h: 0x1f, i: +5}\n",
    env: ENV_1,
  },
  {
    label: "any-field int keys",
    input: "endpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n        fallback: {1: a, true: b}\n",
    env: ENV_1,
  },
  {
    label: "any-field multi-line str",
    input: 'endpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n        fallback: "a\\nb"\n',
    env: ENV_1,
  },
  {
    label: "any-field strings quoted numbers",
    input:
      'endpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n        fallback: {a: "1", b: "true", c: "null", d: ""}\n',
    env: ENV_1,
  },
  {
    label: "string plain, default has ' #'",
    input: "name: ${N:-a #b}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_2,
  },
  {
    label: "string plain, msg has ' #'",
    input: "name: ${S:?set S #required}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_2,
  },
  {
    label: "string plain, msg has ': '",
    input:
      "name: ${S:?S is required: see docs}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_2,
  },
  {
    label: "secret plain, msg has ': '",
    input:
      "auth:\n  jwt:\n    secret: ${JWT_SECRET:?JWT_SECRET is required: export it}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_2,
  },
  {
    label: "flow list of bare placeholders",
    input: "endpoints:\n  - path: /a\n    backends:\n      - hosts: [${H1}, ${H2}]\n",
    env: ENV_2,
  },
  {
    label: "flow list of one bare placeholder",
    input: "endpoints:\n  - path: /a\n    backends:\n      - hosts: [${H1}]\n",
    env: ENV_2,
  },
  {
    label: "flow list bare placeholder w/ default",
    input: "endpoints:\n  - path: /a\n    backends:\n      - hosts: [${H9:-http://h:9}]\n",
    env: ENV_2,
  },
  {
    label: "flow map bare placeholder",
    input:
      "server: {listen: ${L:-0.0.0.0:9000}}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_2,
  },
  {
    label: "plain placeholder default w/ comma (block ctx)",
    input: "name: ${N:-a, b}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_2,
  },
  {
    label: "plain placeholder default w/ brackets (block ctx)",
    input: "name: ${N:-[a]}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_2,
  },
  {
    label: "plain default ends with colon",
    input: "name: ${N:-a:}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_2,
  },
  {
    label: "plain placeholder then trailing comment",
    input: "name: ${S} # the name\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_2,
  },
  {
    label: "plain default w/ quote chars",
    input: 'name: ${N:-it\'s "q"}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_2,
  },
  {
    label: "plain value starting with quote inside default",
    input: "name: ${N:-'q'}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_2,
  },
  {
    label: "key: placeholder with space before colon",
    input: "response_headers:\n  ${S:-X-A}: v\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_2,
  },
  {
    label: "dq default containing ' #' and ': '",
    input: 'name: "${N:-a #b: c}"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_2,
  },
  {
    label: "sq default containing ' #'",
    input: "name: '${N:-a #b}'\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_2,
  },
  {
    label: "merge into map field",
    input:
      'request_headers: &h\n  X-A: "1"\nresponse_headers:\n  <<: *h\n  X-B: "2"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_2,
  },
  {
    label: "merge into backend",
    input:
      "endpoints:\n  - path: /a\n    backends:\n      - &b\n        hosts: [http://h:1]\n        timeout: 9s\n  - path: /b\n    backends:\n      - <<: *b\n        url_pattern: /x\n",
    env: ENV_2,
  },
  {
    label: "merge list of maps",
    input:
      "cors: &c\n  allow_origins: [https://a.example]\nendpoints:\n  - path: /a\n    cors:\n      <<: [*c]\n      allow_credentials: true\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_2,
  },
  {
    label: "jwt.issuer: ${JWT_ISSUER} (unset)",
    input:
      'auth:\n  jwt:\n    secret: "${JWT_SECRET}"\n    issuer: ${JWT_ISSUER}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "backend.host_header: ${HH} (unset)",
    input: "endpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n        host_header: ${HH}\n",
    env: ENV_0,
  },
  {
    label: "backend.url_pattern: ${UP} (unset)",
    input: "endpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n        url_pattern: ${UP}\n",
    env: ENV_0,
  },
  {
    label: "backend.strip_prefix: ${SP} (unset)",
    input: "endpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n        strip_prefix: ${SP}\n",
    env: ENV_0,
  },
  {
    label: "backend.group: ${G} (unset)",
    input: "endpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n        group: ${G}\n",
    env: ENV_0,
  },
  {
    label: "backend.timeout: ${BT} (unset)",
    input: "endpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n        timeout: ${BT}\n",
    env: ENV_0,
  },
  {
    label: "endpoint.timeout: ${ET} (unset)",
    input: "endpoints:\n  - path: /a\n    timeout: ${ET}\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "endpoint.cache_ttl: ${TTL} (unset)",
    input: "endpoints:\n  - path: /a\n    cache_ttl: ${TTL}\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "server.admin_listen: ${ADMIN} (unset)",
    input: "server:\n  admin_listen: ${ADMIN}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "tracing.otlp_endpoint: ${OTLP} (unset)",
    input: "tracing:\n  otlp_endpoint: ${OTLP}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "tls.min_version: ${TLSMIN} (unset)",
    input:
      "server:\n  tls:\n    cert_path: /x\n    key_path: /y\n    min_version: ${TLSMIN}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "compression.default_encoding: ${ENC} (unset)",
    input:
      "server:\n  compression:\n    default_encoding: ${ENC}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "redirect.hostname ${RH} unset",
    input: "endpoints:\n  - path: /a\n    redirect:\n      hostname: ${RH}\n      path: /x\n",
    env: ENV_0,
  },
  {
    label: "health_check.hostname ${HCH} unset",
    input:
      "endpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n        health_check:\n          path: /hz\n          hostname: ${HCH}\n",
    env: ENV_0,
  },
  {
    label: "tls.server_name ${SNI} unset",
    input:
      "endpoints:\n  - path: /a\n    backends:\n      - hosts: [https://h:1]\n        tls:\n          server_name: ${SNI}\n",
    env: ENV_0,
  },
  {
    label: "rate_limit.header ${RLH} unset",
    input:
      "rate_limit:\n  per_second: 5\n  header: ${RLH}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  {
    label: "static cache_control unset",
    input: "endpoints:\n  - path: /a\n    static_files:\n      root: /tmp\n      cache_control: ${CC}\n",
    env: ENV_0,
  },
  {
    label: "same but set -> fine",
    input:
      'auth:\n  jwt:\n    secret: "${JWT_SECRET}"\n    issuer: ${JWT_ISSUER}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_3,
  },
  {
    label: "secret w/ :? message containing ' #'",
    input:
      "auth:\n  jwt:\n    secret: ${JWT_SECRET:?JWT_SECRET must be set #see README}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n",
    env: ENV_0,
  },
  { label: "l4: {} alone", input: "l4: {}\n", env: ENV_0 },
  {
    label: "l4 tcp alone",
    input: "l4:\n  tcp:\n    - listen: 127.0.0.1:5432\n      backends: [10.0.0.1:5432]\n",
    env: ENV_0,
  },
  {
    label: "endpoints: [] + default_backend",
    input: "endpoints: []\ndefault_backend:\n  hosts: [http://h:1]\n",
    env: ENV_0,
  },
  { label: "default_backend: {}", input: "default_backend: {}\n", env: ENV_0 },
  {
    label: "static index ''",
    input: 'endpoints:\n  - path: /a\n    static_files:\n      root: /tmp\n      index: ""\n',
    env: ENV_0,
  },
  {
    label: "key_prefix ''",
    input:
      'cluster:\n  redis:\n    key_prefix: ""\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
    env: ENV_0,
  },
  {
    label: "any yes/on",
    input:
      "endpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n        fallback: {a: yes, b: on, c: ~, d: Null, e: True, g: 0o17, h: 0x1f, i: +5, j: 1_000, k: 0b11}\n",
    env: ENV_0,
  },
];
