# Stage 1: Builder
FROM rust:1.93.1-bookworm AS source

WORKDIR /build

# Build with the repository root as the Docker context.
COPY Cargo.lock ./
COPY crates/check-license-online/docker-workspace.Cargo.toml Cargo.toml

# Copy the checked source workspace intact so its own workspace metadata
# remains authoritative for its package edition and dependency versions.
COPY vendor/signed-event-effects/ vendor/signed-event-effects/

# Copy crates needed by check-license-online.
COPY crates/buggify/ crates/buggify/
COPY crates/json-canonicalization/ crates/json-canonicalization/
COPY crates/engine-io/ crates/engine-io/
COPY crates/event-state-store/ crates/event-state-store/
COPY crates/fault-event/ crates/fault-event/
COPY crates/mmap-log/ crates/mmap-log/
COPY crates/entitlement/ crates/entitlement/
COPY crates/object-store/ crates/object-store/
COPY crates/object-store-sigv4/ crates/object-store-sigv4/
COPY crates/check-license-online/ crates/check-license-online/

# Resolve only a reviewed manifest addition while preserving existing versions.
# This is a separate developer step; production still builds the committed lock.
FROM source AS commerce-lock-refresh
RUN cargo update --workspace
FROM scratch AS commerce-lockfile
COPY --from=commerce-lock-refresh /build/Cargo.lock /Cargo.lock

# Build release binary from the committed lockfile.
FROM source AS builder
RUN cargo build --locked --release -p check-license-online --bins

# Verify the full original workspace and original nested core on the Linux
# deployment target. Generated entitlement-wasm files are test-only assets.
FROM builder AS verification
COPY crates/entitlement-wasm/ crates/entitlement-wasm/
RUN cargo test --locked --release --workspace
RUN cargo test --locked --release --manifest-path vendor/signed-event-effects/Cargo.toml --workspace

# Stage 2: Runtime
FROM debian:bookworm-slim AS runtime

# Install CA certificates for object-store TLS + curl for health check
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*

# Create non-root user
RUN groupadd -r check-license-online && useradd -r -g check-license-online -d /data -s /sbin/nologin check-license-online

# Copy binary from builder
COPY --from=builder /build/target/release/check-license-online /usr/local/bin/check-license-online
COPY --from=builder /build/target/release/signed-commerce /usr/local/bin/signed-commerce
COPY --from=builder /build/target/release/audit-retained-signed-events /usr/local/bin/audit-retained-signed-events

# Create data directory for signed deal and permission files
RUN mkdir -p /data && chown check-license-online:check-license-online /data

# Non-secret defaults
ENV CHECK_LICENSE_ONLINE_LISTEN_ADDR=0.0.0.0:8080
ENV CHECK_LICENSE_ONLINE_RATE_LIMIT_RPM=30
ENV CHECK_LICENSE_ONLINE_PRESIGN_TTL_SECS=60

EXPOSE 8080

# Health check
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD curl -sf http://localhost:8080/health || exit 1

USER check-license-online
ENTRYPOINT ["/usr/local/bin/check-license-online"]
