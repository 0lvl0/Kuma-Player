//! Some Apple players reject the hev1 sample entry even with all parameter
//! sets in hvcC. Locate that one field structurally and amend only bytes sent
//! to the player. A missing or unfamiliar header leaves the file unchanged.
use super::super::matroska::entries;
use std::{
    fs::File,
    io::{BufReader, Read, Seek},
    ops::Range,
};

struct Boxes<'a>(BufReader<&'a File>);

impl Boxes<'_> {
    fn read(&mut self, offset: u64, bytes: &mut [u8]) -> Option<()> {
        let pos = self.0.stream_position().ok()?;
        self.0
            .seek_relative(i64::try_from(offset).ok()? - i64::try_from(pos).ok()?)
            .ok()?;
        self.0.read_exact(bytes).ok()
    }

    fn find(&mut self, mut region: Range<u64>, kind: &[u8; 4]) -> Option<Range<u64>> {
        for _ in 0..128 {
            if region.start + 8 > region.end {
                return None;
            }
            let mut buf = [0; 8];
            self.read(region.start, &mut buf)?;
            let hit = &buf[4..] == kind;
            let (span, header) = match u32::from_be_bytes(buf[..4].try_into().ok()?) {
                0 => (region.end - region.start, 8),
                1 => {
                    self.read(region.start + 8, &mut buf)?;
                    (u64::from_be_bytes(buf), 16)
                }
                n => (u64::from(n), 8),
            };
            if span < header || span > region.end - region.start {
                return None;
            }
            if hit {
                return Some(region.start + header..region.start + span);
            }
            region.start += span;
        }
        None
    }

    fn sample(&mut self, track: Range<u64>) -> Option<u64> {
        let mut data = track;
        for kind in [b"mdia", b"minf", b"stbl", b"stsd"] {
            data = self.find(data, kind)?;
        }
        let entry = self.find(data.start + 8..data.end, b"hev1")?;
        let tag = entry.start.checked_sub(4)?;
        let record = self.find(entry.start + 78..entry.end, b"hvcC")?;
        let length = record.end - record.start;
        if !(23..=1_048_576).contains(&length) {
            return None;
        }
        let mut bytes = vec![0; length as usize];
        self.read(record.start, &mut bytes)?;
        entries::config(&bytes).ok()?;
        let mut name = [0; 4];
        self.read(tag, &mut name)?;
        (name == *b"hev1").then_some(tag)
    }
}

pub(super) fn detect(input: &File, size: u64) -> Option<u64> {
    if size > i64::MAX as u64 {
        return None;
    }
    let mut scan = Boxes(BufReader::with_capacity(32768, input));
    let mut movie = scan.find(0..size, b"moov")?;
    for _ in 0..32 {
        let track = scan.find(movie.clone(), b"trak")?;
        movie.start = track.end;
        if let Some(pos) = scan.sample(track) {
            return Some(pos);
        }
    }
    None
}

pub(super) fn patch(bytes: &mut [u8], offset: u64, tag: u64) {
    for (i, b) in b"hvc1".iter().enumerate() {
        if let Some(pos) = (tag + i as u64)
            .checked_sub(offset)
            .and_then(|p| bytes.get_mut(p as usize))
        {
            *pos = *b;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_split_sample_description_never_moves_file_offsets() {
        let mut bytes = b"..hev1....hev1".to_vec();
        for (n, pair) in bytes.chunks_mut(2).enumerate() {
            patch(pair, 2 * n as u64, 2);
        }
        assert_eq!(bytes, b"..hvc1....hev1");
    }
}
