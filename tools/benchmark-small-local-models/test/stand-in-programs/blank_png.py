"""A real, blank white PNG of a given size, for stand-in devices and frame tools: every picture this tool hands a model
passes the secret mask first, and the mask decodes it as it would a real picture."""
import struct
import zlib


def _chunk(kind, data):
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)


def write_blank_png(path, width, height):
    rows = b"".join(b"\x00" + b"\xff\xff\xff" * width for _ in range(height))
    with open(path, "wb") as out:
        out.write(b"\x89PNG\r\n\x1a\n" + _chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
                  + _chunk(b"IDAT", zlib.compress(rows)) + _chunk(b"IEND", b""))


def png_size(path):
    """(width, height) read from the PNG's IHDR."""
    with open(path, "rb") as source:
        header = source.read(24)
    return struct.unpack(">II", header[16:24])
