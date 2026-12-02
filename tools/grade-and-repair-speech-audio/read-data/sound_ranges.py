"""Read one span of a recording's sound with exact byte ranges: the MP4 index (ftyp and moov), then only the bytes of the
sound samples from a little before the span to a little after it, served at their own offsets from a local address. ffmpeg
seeks it with -ss as it would the whole file and decodes only bytes that were read; nothing else is asked of Files and
nothing is written to disk. Why (Dec 2 2026, 4:44 PM CST): ffmpeg over a stream address asks open ranges,
and the stream reads ahead for each, so 8 cuts at once read 200 MB from sound files that held under 2 MB of their spans.

  parts_of(url, start_s, end_s, read)      read(url, first, last) -> (bytes, the file's total size): an exact range with an end
  Held().add(name, size, parts)            a local address ffmpeg reads the parts from, zeros between them (nothing on disk)
The sound track is the first trak whose handler is soun. A file whose index is not at its front (moov after mdat) or that has
no sound track raises NotIndexed, and the caller reads it as before.
"""
import os
import struct

PRE_SAMPLES = 4
WINDOW = 1 << 20  # a codec's priming and an encoder delay are never more than a few packets


class NotIndexed(Exception):
    pass


def boxes(data, at=0, end=None):
    end = len(data) if end is None else end
    while at + 8 <= end:
        size, kind = struct.unpack('>I4s', data[at:at + 8])
        head = 8
        if size == 1:
            size, head = struct.unpack('>Q', data[at + 8:at + 16])[0], 16
        elif size == 0:
            size = end - at
        yield kind.decode('latin-1'), at + head, at + size
        at += size


def child(data, start, end, kind):
    return next(((s, e) for k, s, e in boxes(data, start, end) if k == kind), None)


def sound_tables(moov):
    """(timescale, stts, stsc, stsz, chunk offsets) of the first sound trak in a moov box's body."""
    for kind, s, e in boxes(moov):
        if kind != 'trak':
            continue
        mdia = child(moov, s, e, 'mdia')
        hdlr = mdia and child(moov, *mdia, 'hdlr')
        if not hdlr or moov[hdlr[0] + 8:hdlr[0] + 12] != b'soun':
            continue
        mdhd = child(moov, *mdia, 'mdhd')
        version = moov[mdhd[0]]
        scale = struct.unpack('>I', moov[mdhd[0] + (20 if version == 1 else 12):][:4])[0]
        stbl = child(moov, *child(moov, *mdia, 'minf'), 'stbl')
        table = lambda k: child(moov, *stbl, k)
        entries = lambda box, width: [struct.unpack('>' + 'I' * width, moov[box[0] + 8 + i * 4 * width:box[0] + 8 + (i + 1) * 4 * width])
                                     for i in range(struct.unpack('>I', moov[box[0] + 4:box[0] + 8])[0])]
        stts = entries(table('stts'), 2)
        stsc = entries(table('stsc'), 3)
        sz = table('stsz')
        fixed, count = struct.unpack('>II', moov[sz[0] + 4:sz[0] + 12])
        sizes = [fixed] * count if fixed else list(struct.unpack('>' + 'I' * count, moov[sz[0] + 12:sz[0] + 12 + 4 * count]))
        co = table('stco')
        if co:
            offsets = [o[0] for o in entries(co, 1)]
        else:
            co = table('co64')
            n = struct.unpack('>I', moov[co[0] + 4:co[0] + 8])[0]
            offsets = list(struct.unpack('>' + 'Q' * n, moov[co[0] + 8:co[0] + 8 + 8 * n]))
        return scale, stts, stsc, sizes, offsets
    raise NotIndexed('no sound track')


def sample_offsets(stsc, sizes, offsets):
    """The file offset of every sample, from the chunk table."""
    out, sample = [], 0
    runs = stsc + [(len(offsets) + 1, 0, 0)]
    for (first, per, _), (nxt, _, _) in zip(runs, runs[1:]):
        for chunk in range(first, nxt):
            at = offsets[chunk - 1]
            for _ in range(per):
                if sample >= len(sizes):
                    return out
                out.append(at)
                at += sizes[sample]
                sample += 1
    return out


def sample_at(stts, seconds, scale):
    """The index of the sample playing at `seconds`."""
    t, n, want = 0, 0, seconds * scale
    for count, delta in stts:
        if t + count * delta > want:
            return n + int((want - t) // delta)
        t += count * delta
        n += count
    return max(0, n - 1)


def parts_of(url, start_s, end_s, read):
    """(the file's size, [(offset, bytes)]): its index, its first packets and the sound bytes of start_s..end_s, read exactly."""
    head, total = read(url, 0, 65535)
    found = {k: (s, e) for k, s, e in boxes(head)}
    if 'moov' not in found:
        raise NotIndexed('the index is not at the front of the file')
    moov_end = found['moov'][1]
    if moov_end > len(head):
        head, total = read(url, 0, moov_end - 1)
    s, e = found['moov']
    scale, stts, stsc, sizes, offsets = sound_tables(head[s:e])
    at = sample_offsets(stsc, sizes, offsets)
    first = max(0, sample_at(stts, start_s, scale) - PRE_SAMPLES)
    last = min(len(at) - 1, sample_at(stts, end_s, scale) + PRE_SAMPLES)
    lo, hi = at[first], at[last] + sizes[last] - 1
    body, _ = read(url, lo, hi)
    # the first packets too: a decoder opening the file reads them to learn the stream
    p = min(PRE_SAMPLES, len(at) - 1)
    probe = read(url, at[0], at[p] + sizes[p] - 1)[0] if at[p] + sizes[p] - 1 < lo else b''
    return total, [(0, head[:moov_end]), (at[0], probe), (lo, body)]


class Held:
    """A local address serving files made of read parts (zeros between them), so a decoder seeks them as it would the whole
    file and never asks Files for more: url = held.add(name, size, parts)."""

    def __init__(self):
        import http.server, threading
        files = self.files = {}

        class Serve(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                found = files.get(self.path.lstrip('/'))
                if not found:
                    self.send_error(404)
                    return
                size, parts = found
                a, b = 0, size - 1
                ask = self.headers.get('Range', '')
                if ask.startswith('bytes='):
                    first, _, last = ask[6:].partition('-')
                    a, b = int(first or 0), min(size - 1, int(last) if last else size - 1)
                self.send_response(206 if ask else 200)
                self.send_header('Accept-Ranges', 'bytes')
                self.send_header('Content-Length', str(b - a + 1))
                if ask:
                    self.send_header('Content-Range', f'bytes {a}-{b}/{size}')
                self.end_headers()
                # in windows, so a reader that stops early (a decoder that has its packets) costs no more than it took
                for w in range(a, b + 1, WINDOW):
                    chunk = bytearray(min(WINDOW, b + 1 - w))
                    for offset, data in parts:
                        lo, hi = max(w, offset), min(w + len(chunk) - 1, offset + len(data) - 1)
                        if lo <= hi:
                            chunk[lo - w:hi - w + 1] = data[lo - offset:hi - offset + 1]
                    try:
                        self.wfile.write(bytes(chunk))
                    except (BrokenPipeError, ConnectionResetError):
                        return

        self.server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Serve)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.base = f'http://127.0.0.1:{self.server.server_address[1]}/'

    def add(self, name, size, parts):
        self.files[name] = (size, [(o, d) for o, d in parts if d])
        return self.base + name

    def drop(self, name):
        self.files.pop(name, None)
