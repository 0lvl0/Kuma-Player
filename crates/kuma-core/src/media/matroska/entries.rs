//! The mp4 writer emits only the version field of hvcC. Replace entire
//! generated sample descriptions in the trailing moov, leaving mdat offsets
//! and the original source bytes untouched.
use super::{INVALID, OUTPUT, UNSUPPORTED};
use std::ops::Range;

type Result<T> = std::result::Result<T, &'static str>;

fn child(
    buf: &[u8],
    parent: Range<usize>,
    name: &[u8; 4],
    mut index: usize,
) -> Result<Range<usize>> {
    let mut start = parent.start;
    while start + 8 <= parent.end {
        let len = u32::from_be_bytes(buf[start..start + 4].try_into().unwrap()) as usize;
        if len < 8 || len > parent.end - start {
            return Err(INVALID);
        }
        if &buf[start + 4..start + 8] == name {
            if index == 0 {
                return Ok(start..start + len);
            }
            index -= 1;
        }
        start += len;
    }
    Err(INVALID)
}

pub(super) fn replace(
    buf: &mut Vec<u8>,
    track: usize,
    old: &[u8; 4],
    build: impl FnOnce(&[u8]) -> Result<Vec<u8>>,
) -> Result<()> {
    let mut outer = 0..buf.len();
    let mut parents = Vec::with_capacity(6);
    for kind in [b"moov", b"trak", b"mdia", b"minf", b"stbl", b"stsd"] {
        let n = if kind == b"trak" { track } else { 0 };
        let found = child(buf, outer, kind, n)?;
        parents.push(found.clone());
        outer = found.start + 8..found.end;
    }
    // FullBox flags and entry count.
    let sample = child(buf, outer.start + 8..outer.end, old, 0)?;
    let mut replacement = build(&buf[sample.clone()])?;
    let new_len = u32::try_from(replacement.len()).map_err(|_| OUTPUT)?;
    replacement
        .get_mut(..4)
        .ok_or(OUTPUT)?
        .copy_from_slice(&new_len.to_be_bytes());
    for parent in parents {
        let size = parent.len() - sample.len() + replacement.len();
        let size = u32::try_from(size).map_err(|_| OUTPUT)?;
        buf[parent.start..parent.start + 4].copy_from_slice(&size.to_be_bytes());
    }
    buf.splice(sample, replacement);
    Ok(())
}

// Validate the length-prefixed VPS/SPS/PPS arrays. hvc1 requires parameter
// sets in the decoder record, as opposed to in-band-only video samples.
pub(crate) fn config(data: &[u8]) -> Result<()> {
    if data.len() < 23 || data.len() > 1_048_576 || data[0] != 1 || data[21] & 3 != 3 {
        return Err(UNSUPPORTED);
    }
    let mut arrays = &data[23..];
    let mut present = [false; 3];
    for _ in 0..data[22] {
        let [kind, hi, lo, rest @ ..] = arrays else {
            return Err(INVALID);
        };
        let kind = kind & 0x3f;
        arrays = rest;
        for _ in 0..u16::from_be_bytes([*hi, *lo]) {
            let [hi, lo, rest @ ..] = arrays else {
                return Err(INVALID);
            };
            let length = u16::from_be_bytes([*hi, *lo]) as usize;
            if length < 2 || length > rest.len() || (rest[0] >> 1) & 0x3f != kind {
                return Err(INVALID);
            }
            if (32..=34).contains(&kind) {
                present[(kind - 32) as usize] = true;
            }
            arrays = &rest[length..];
        }
    }
    if !arrays.is_empty() || present.contains(&false) {
        return Err(UNSUPPORTED);
    }
    Ok(())
}

pub(super) fn hevc(buf: &mut Vec<u8>, hvcc: &[u8]) -> Result<()> {
    replace(buf, 0, b"hev1", |sample| {
        let mut entry = sample.get(..86).ok_or(INVALID)?.to_vec();
        entry[4..8].copy_from_slice(b"hvc1");
        entry.extend_from_slice(&((8 + hvcc.len()) as u32).to_be_bytes());
        entry.extend_from_slice(b"hvcC");
        entry.extend_from_slice(hvcc);
        Ok(entry)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn missing_or_truncated_hevc_headers_are_rejected() {
        let mut bytes = vec![0; 23];
        bytes[0] = 1;
        bytes[21] = 3;
        bytes[22] = 3;
        for kind in 32..=34 {
            bytes.extend([kind, 0, 1, 0, 2, kind << 1, 1]);
        }
        assert!(config(&bytes).is_ok());
        for n in 0..bytes.len() {
            assert!(config(&bytes[..n]).is_err());
        }
        bytes[23] = 33;
        assert!(config(&bytes).is_err());
    }
    #[test]
    fn bogus_box_boundaries_are_not_patched() {
        let mut data = b"\0\0\0\x16moovbad box".to_vec();
        let before = data.clone();
        assert!(hevc(&mut data, b"cfg").is_err());
        assert_eq!(data, before);
    }
}
