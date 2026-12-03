# Check public pages for private video IDs

`tool:check-public-pages-for-private-video-ids` reads named public URLs without signing in. It also reads same-origin references from site indices, same-origin script and data links matching the supplied prefixes, and cited-video replies if the caller supplies their endpoint.

Give the origin, a list of paths, and the YouTube URLs or IDs to protect. The caller can pass addresses of previews its site has made public. The tool returns a pass only when it has read the required addresses and found no protected IDs. Findings show paths and counts. They contain no protected IDs or response bodies.

The command takes the tool input as JSON on standard input and returns one JSON line. Run its tests with `node --test tools/check-public-pages-for-private-video-ids/test/scan.test.mjs`.
