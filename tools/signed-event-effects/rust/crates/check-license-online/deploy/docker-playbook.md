# Docker Playbook

## Build

```bash
docker build \
  -f crates/check-license-online/Dockerfile \
  -t check-license-online:local \
  .
```

## Run

```bash
mkdir -p /data/check-license-online

docker run --rm \
  --name check-license-online \
  --publish 8080:8080 \
  --volume /data/check-license-online:/data/check-license-online \
  --env CHECK_LICENSE_ONLINE_LISTEN_ADDR=0.0.0.0:8080 \
  --env CHECK_LICENSE_ONLINE_SIGNING_KEY_HEX=<64-hex-private-key> \
  --env CHECK_LICENSE_ONLINE_PUBLISHER_KEY_HEX=<64-hex-public-key> \
  --env CHECK_LICENSE_ONLINE_OBJECT_STORE_METHOD=sigv4 \
  --env CHECK_LICENSE_ONLINE_OBJECT_STORE_SETTINGS_JSON='{"access_key_id":"<access-key>","secret_access_key":"<secret-key>","bucket":"<bucket>","region":"<region>","endpoint":"<endpoint-url>"}' \
  --env CHECK_LICENSE_ONLINE_ACCEPTED_SIGNED_EVENTS_FILE_PATH=/data/check-license-online/accepted-signed-events.jsonl \
  check-license-online:local
```

Signed lifecycle bundle JSON/signature objects are loaded from configured object storage using the configured object keys. The Docker volume stores only the accepted signed-event file.

## Verify

Event admission calls require signed event envelopes. Use a file whose top-level shape is `{ "events": [...] }`, where each item carries a `payload` and `proof`.

```bash
curl http://localhost:8080/health

curl -X POST http://localhost:8080/signed-events \
  -H "Content-Type: application/json" \
  --data-binary @signed-events-request.json
```

`GET /effects` returns the derived effect projection from accepted signed
events and the active signed lifecycle bundle.
