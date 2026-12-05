// crates/mmap-log/src/varint.rs
//
// Purpose: LEB128 variable-length integer encoding for entry length fields.
// Self-contained, zero allocation. Small values (< 128) encode in 1 byte.
//
// Non-Negotiable Invariants:
// - encode_varint and decode_varint are exact inverses for all u64 values.
// - decode_varint never reads past the provided buffer.
// - Maximum encoded length is 10 bytes (ceil(64 / 7)).

/// Maximum bytes needed to encode a u64 in LEB128.
pub const MAX_VARINT_LEN: usize = 10;

/// Encode a u64 as LEB128 into `buf`. Returns the number of bytes written.
///
/// # Panics
/// Panics if `buf.len() < MAX_VARINT_LEN`.
pub fn encode_varint(mut value: u64, buf: &mut [u8]) -> usize {
    let mut i = 0;
    loop {
        let byte = (value & 0x7F) as u8;
        value >>= 7;
        if value == 0 {
            buf[i] = byte;
            return i + 1;
        }
        buf[i] = byte | 0x80;
        i += 1;
    }
}

/// Decode a LEB128-encoded u64 from `buf`. Returns `(value, bytes_consumed)`.
///
/// Returns `None` if the buffer is truncated (no terminating byte found)
/// or the encoded value would overflow u64.
pub fn decode_varint(buf: &[u8]) -> Option<(u64, usize)> {
    let mut value: u64 = 0;
    let mut shift: u32 = 0;
    for (i, &byte) in buf.iter().enumerate() {
        if i >= MAX_VARINT_LEN {
            return None; // overflow protection
        }
        let low_bits = (byte & 0x7F) as u64;
        // Overflow check: if shift >= 63 and low_bits > 1, overflow.
        if shift >= 63 && low_bits > 1 {
            return None;
        }
        value |= low_bits << shift;
        if byte & 0x80 == 0 {
            return Some((value, i + 1));
        }
        shift += 7;
    }
    None // buffer exhausted without terminating byte
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_small() {
        let mut buf = [0u8; MAX_VARINT_LEN];
        for v in 0..=300u64 {
            let n = encode_varint(v, &mut buf);
            let (decoded, consumed) = decode_varint(&buf[..n]).unwrap();
            assert_eq!(decoded, v);
            assert_eq!(consumed, n);
        }
    }

    #[test]
    fn round_trip_large() {
        let mut buf = [0u8; MAX_VARINT_LEN];
        let values = [
            127,
            128,
            255,
            256,
            16383,
            16384,
            u32::MAX as u64,
            u64::MAX / 2,
            u64::MAX,
        ];
        for &v in &values {
            let n = encode_varint(v, &mut buf);
            let (decoded, consumed) = decode_varint(&buf[..n]).unwrap();
            assert_eq!(decoded, v);
            assert_eq!(consumed, n);
        }
    }

    #[test]
    fn single_byte_values() {
        let mut buf = [0u8; MAX_VARINT_LEN];
        // Values 0-127 encode in exactly 1 byte.
        for v in 0..=127u64 {
            let n = encode_varint(v, &mut buf);
            assert_eq!(n, 1);
            assert_eq!(buf[0], v as u8);
        }
        // 128 requires 2 bytes.
        let n = encode_varint(128, &mut buf);
        assert_eq!(n, 2);
    }

    #[test]
    fn truncated_buffer_returns_none() {
        let mut buf = [0u8; MAX_VARINT_LEN];
        let n = encode_varint(300, &mut buf);
        assert!(n > 1);
        // Provide only the first byte (which has continuation bit set).
        assert!(decode_varint(&buf[..1]).is_none());
    }

    #[test]
    fn empty_buffer_returns_none() {
        assert!(decode_varint(&[]).is_none());
    }

    #[test]
    fn zero_encodes_as_single_zero_byte() {
        let mut buf = [0u8; MAX_VARINT_LEN];
        let n = encode_varint(0, &mut buf);
        assert_eq!(n, 1);
        assert_eq!(buf[0], 0);
    }
}
