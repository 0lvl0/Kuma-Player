use super::{input::Input, *};
use std::io::{Read, Seek, SeekFrom};
use symphonia::{
    core::{
        codecs::audio::{well_known::CODEC_ID_VORBIS, AudioDecoder},
        errors::Error,
        formats::{FormatReader, SeekMode, SeekTo},
        io::{MediaSource, MediaSourceStream},
        units::Timestamp,
    },
    default::{codecs::VorbisDecoder, formats::OggReader},
};

pub(super) const HEADER: u64 = 44;
const CHUNK: usize = 32 * 1024;
const MAX_PAGE: usize = 27 + 255 + 255 * 255;

#[derive(Clone, Copy, PartialEq)]
pub(super) struct Wave {
    rate: u32,
    channels: u16,
    bytes: u32,
    serial: u32,
}

impl Wave {
    pub(super) fn size(self) -> u64 {
        HEADER + self.bytes as u64
    }

    pub(super) fn header(self) -> [u8; HEADER as usize] {
        let mut out = *b"RIFF....WAVEfmt ....................data....";
        let align = self.channels * 2;
        out[4..8].copy_from_slice(&(36 + self.bytes).to_le_bytes());
        out[16..20].copy_from_slice(&16u32.to_le_bytes());
        out[20..22].copy_from_slice(&1u16.to_le_bytes());
        out[22..24].copy_from_slice(&self.channels.to_le_bytes());
        out[24..28].copy_from_slice(&self.rate.to_le_bytes());
        out[28..32].copy_from_slice(&(self.rate * align as u32).to_le_bytes());
        out[32..34].copy_from_slice(&align.to_le_bytes());
        out[34..36].copy_from_slice(&16u16.to_le_bytes());
        out[40..44].copy_from_slice(&self.bytes.to_le_bytes());
        out
    }
}

fn classify(error: Error) -> StatusCode {
    match error {
        Error::Unsupported(_) | Error::LimitError(_) | Error::ResetRequired => UNSUPPORTED,
        _ => CORRUPT,
    }
}

// Symphonia can expose only the first physical stream of a chained Ogg file.
// Verify the terminating page belongs to the same logical stream and that
// the decoder's trimmed duration matches the final granule position.
fn bounds(input: &mut Input) -> Outcome<(u32, u64, Vec<u8>)> {
    let mut header = [0; 35];
    input.read_exact(&mut header).map_err(|_| CORRUPT)?;
    if &header[..4] != b"OggS" || &header[28..] != b"\x01vorbis" {
        return Err(UNSUPPORTED);
    }
    let serial = u32::from_le_bytes(header[14..18].try_into().unwrap());
    let len = input.byte_len().unwrap().min(MAX_PAGE as u64) as usize;
    let mut tail = vec![0; len];
    input
        .seek(SeekFrom::End(-(len as i64)))
        .map_err(|_| CORRUPT)?;
    input.read_exact(&mut tail).map_err(|_| CORRUPT)?;
    input.rewind().map_err(|_| CORRUPT)?;
    for pos in (0..=len - 27).rev() {
        let page = &tail[pos..];
        if &page[..4] != b"OggS" || page[4] != 0 || page[5] & 4 == 0 {
            continue;
        }
        let Some(lacing) = page.get(27..27 + page[26] as usize) else {
            continue;
        };
        let bytes: usize = lacing.iter().map(|n| *n as usize).sum();
        if 27 + lacing.len() + bytes != page.len() {
            continue;
        }
        if page[14..18] != serial.to_le_bytes() {
            return Err(UNSUPPORTED);
        }
        let samples = u64::from_le_bytes(page[6..14].try_into().unwrap());
        return Ok((serial, samples, tail));
    }
    Err(CORRUPT)
}

// A typical long recording has a nearly constant compressed data rate. A
// single estimated page window is often enough to replace a serial chain of
// network round trips. Never use the estimate to place PCM. Only a complete
// preceding Ogg page with a verified stream id and absolute frame position
// can qualify, and only Symphonia validates and decodes its packets.
fn anchor(data: &[u8], wave: Wave, frame: u64) -> Option<usize> {
    for pos in (0..=data.len().checked_sub(27)?).rev() {
        let page = &data[pos..];
        if &page[..6] != b"OggS\0\0" || page[14..18] != wave.serial.to_le_bytes() {
            continue;
        }
        let granule = u64::from_le_bytes(page[6..14].try_into().unwrap());
        if granule > frame.saturating_sub(4096) || frame - granule > 3 * wave.rate as u64 {
            continue;
        }
        let Some(lacing) = page.get(27..27 + page[26] as usize) else {
            continue;
        };
        if lacing.iter().any(|&n| n < 255)
            && 27 + lacing.len() + lacing.iter().map(|n| *n as usize).sum::<usize>() <= page.len()
        {
            return Some(pos);
        }
    }
    None
}

fn position(input: &mut Input, wave: Wave, start: u64, tail: &[u8]) -> Outcome<bool> {
    let frame = start.saturating_sub(HEADER) / (wave.channels as u64 * 2);
    let total = input.byte_len().unwrap();
    if !input.online() || total < 2 * input::WINDOW || frame <= 8192 {
        return Ok(false);
    }
    // Apply this shortcut only to the conventional two-page layout:
    // mandatory 58-byte identification, then complete comment + setup.
    input.seek(SeekFrom::Start(58)).map_err(|_| CORRUPT)?;
    let mut page = [0; 27];
    input.read_exact(&mut page).map_err(|_| CORRUPT)?;
    let mut lacing = vec![0; page[26] as usize];
    input.read_exact(&mut lacing).map_err(|_| CORRUPT)?;
    input.rewind().map_err(|_| CORRUPT)?;
    if &page[..6] != b"OggS\0\0"
        || page[14..18] != wave.serial.to_le_bytes()
        || lacing.iter().filter(|&&n| n < 255).count() != 2
        || lacing.last() == Some(&255)
    {
        return Ok(false);
    }
    let prefix = 58 + 27 + lacing.len() as u64 + lacing.iter().map(|n| *n as u64).sum::<u64>();
    if let Some(offset) = anchor(tail, wave, frame) {
        input.begin_at(prefix, total - tail.len() as u64 + offset as u64);
        return Ok(true);
    }
    let bytes = start.saturating_sub(HEADER);
    let estimate = prefix + bytes * (total - prefix) / wave.bytes as u64;
    let alignment = input::WINDOW / 4;
    let base = (estimate / alignment * alignment).saturating_sub(input::WINDOW / 2);
    if base <= prefix {
        return Ok(false);
    }
    input.seek(SeekFrom::Start(base)).map_err(|_| CORRUPT)?;
    let mut probe = vec![0; input::WINDOW.min(total - base) as usize];
    input.read_exact(&mut probe).map_err(|_| CORRUPT)?;
    input.rewind().map_err(|_| CORRUPT)?;
    let Some(offset) = anchor(&probe, wave, frame) else {
        // VBR, chained or unusual page layout. The normal seek path uses
        // Ogg's accurate bisection without decoding the preceding recording.
        return Ok(false);
    };
    input.begin_at(prefix, base + offset as u64);
    Ok(true)
}

pub(super) struct Decoder {
    pub wave: Wave,
    format: OggReader<'static>,
    decoder: VorbisDecoder,
    samples: Vec<i16>,
    next: u64,
    end: u64,
    positioned: bool,
}

impl Decoder {
    pub(super) fn open(
        task: &Arc<Task>,
        core: Arc<Core>,
        source: Source,
        start: u64,
    ) -> Outcome<Self> {
        let mut input = Input::open(task, core, source)?;
        let (serial, samples, tail) = bounds(&mut input)?;
        let positioned = if let Some(wave) = task.session.wave.get() {
            position(&mut input, *wave, start, &tail)?
        } else {
            false
        };
        let reader = MediaSourceStream::new(Box::new(input), Default::default());
        let format = OggReader::try_new(reader, Default::default()).map_err(classify)?;
        task.check()?;
        let [track] = format.tracks() else {
            return Err(UNSUPPORTED);
        };
        let params = track
            .codec_params
            .as_ref()
            .and_then(|p| p.audio())
            .ok_or(UNSUPPORTED)?;
        let channels = params.channels.as_ref().ok_or(UNSUPPORTED)?.count();
        let rate = params
            .sample_rate
            .filter(|n| (1..=384_000).contains(n))
            .ok_or(UNSUPPORTED)?;
        if params.codec != CODEC_ID_VORBIS
            || !(1..=2).contains(&channels)
            || track.id != serial
            || track.num_frames != Some(samples)
            || samples == 0
        {
            return Err(UNSUPPORTED);
        }
        let bytes = samples
            .checked_mul(2 * channels as u64)
            .filter(|n| *n <= (u32::MAX - 36) as u64)
            .ok_or(UNSUPPORTED)?;
        let wave = Wave {
            rate,
            channels: channels as u16,
            bytes: bytes as u32,
            serial,
        };
        let decoder = VorbisDecoder::try_new(params, &Default::default()).map_err(classify)?;
        if *task.session.wave.get_or_init(|| wave) != wave {
            return Err(CORRUPT);
        }
        Ok(Self {
            wave,
            format,
            decoder,
            samples: Vec::new(),
            next: 0,
            end: 0,
            positioned,
        })
    }

    pub(super) fn start(&mut self, task: &Task, span: &Range) -> Outcome<()> {
        self.next = span.start.saturating_sub(HEADER);
        self.end = span.end + 1 - HEADER;
        let frame = self.next / (2 * self.wave.channels as u64);
        if !self.positioned && frame > 8192 {
            // Start at least one maximum-size Vorbis block before the
            // requested frame. The first packet primes overlap after a reset.
            self.format
                .seek(
                    SeekMode::Accurate,
                    SeekTo::Timestamp {
                        ts: Timestamp::new(frame as i64 - 8192),
                        track_id: self.wave.serial,
                    },
                )
                .map_err(classify)?;
        }
        self.chunk(task)?;
        task.positioning.store(false, Ordering::Relaxed);
        Ok(())
    }

    pub(super) fn finish(&mut self, task: &Task) -> Outcome<()> {
        while self.next < self.end {
            self.chunk(task)?;
        }
        Ok(())
    }

    fn chunk(&mut self, task: &Task) -> Outcome<()> {
        let frame_bytes = 2 * self.wave.channels as u64;
        let mut bytes = Vec::with_capacity(CHUNK + 16384);
        while self.next < self.end && bytes.len() < CHUNK {
            task.check()?;
            let packet = self
                .format
                .next_packet()
                .map_err(classify)?
                .ok_or(CORRUPT)?;
            if packet.track_id != self.wave.serial {
                return Err(UNSUPPORTED);
            }
            let audio = self.decoder.decode(&packet).map_err(classify)?;
            if audio.frames() == 0 {
                continue;
            }
            let start = (packet.pts.get().max(0) as u64)
                .checked_mul(frame_bytes)
                .ok_or(CORRUPT)?;
            let len = audio.samples_interleaved() * 2;
            if start > self.next {
                return Err(CORRUPT);
            }
            let skip = (self.next - start) as usize;
            if skip >= len {
                continue;
            }
            let take = (len - skip).min((self.end - self.next) as usize);
            self.samples.resize(audio.samples_interleaved(), 0);
            audio.copy_to_slice_interleaved(&mut self.samples[..]);
            let base = bytes.len();
            bytes.extend(self.samples.iter().flat_map(|s| s.to_le_bytes()));
            bytes.copy_within(base + skip..base + skip + take, base);
            bytes.truncate(base + take);
            self.next += take as u64;
        }
        task.send(Ok(bytes.into()))
    }
}
