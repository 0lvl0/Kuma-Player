//! Lossless Matroska compatibility for WebKit.
//! Matroska supplies presentation timestamps in decode order. Copy packets
//! once, then finalize just the MP4 metadata after the reorder depth is known.
pub(super) mod entries;
mod sound;
use matroska_demuxer::{Frame, MatroskaFile, TrackEntry, TrackType};
use mp4::{
    AacConfig, AvcConfig, BoxHeader, BoxType, ChannelConfig, MoovBox, Mp4Config, Mp4Sample,
    Mp4Writer, ReadBox, SampleFreqIndex, TrackConfig, WriteBox,
};
use sound::Audio;
use std::{
    fs::{File, OpenOptions},
    io::{BufReader, BufWriter, Read, Seek, SeekFrom, Write},
    path::Path,
};

const INVALID: &str = "无法读取 MKV 文件或媒体时间戳无效。";
const UNSUPPORTED: &str =
    "此 MKV 的编码暂不支持无损换封装，请使用 H.264 或 HEVC 搭配 AAC-LC、Opus 或 MP3 音轨。";
const OUTPUT: &str = "无法写入临时 MP4，请检查可用空间。";
const LIMIT: &str = "MKV 的样本数或单帧大小超过安全上限。";
const VIDEO_HZ: u32 = 90_000;
const MOVIE_HZ: u32 = 1_000;
const MAX_PACKETS: u64 = 2_000_000;
const MAX_FRAME: usize = 32 * 1024 * 1024;
const MAX_CHUNK: usize = 64 * 1024 * 1024;

// The demuxer checks the remaining length *before* allocating a frame,
// codec data or metadata. Give it a sliding read window for these probes,
// while allowing absolute seeks throughout the whole file (including cues).
// Delay physical seeks until a read, so a length probe followed by a restore
// does not flush the input buffer for each small audio packet.
struct Input<R> {
    file: BufReader<R>,
    size: u64,
    position: u64,
    buffered: u64,
}

impl<R: Read> Input<R> {
    fn new(file: R, size: u64) -> Self {
        Self {
            file: BufReader::with_capacity(256 * 1024, file),
            size,
            position: 0,
            buffered: 0,
        }
    }
}

impl<R> Seek for Input<R> {
    fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
        let end = self
            .size
            .min(self.position.saturating_add(MAX_FRAME as u64));
        self.position = match pos {
            SeekFrom::Start(n) => Some(n),
            SeekFrom::End(n) => end.checked_add_signed(n),
            SeekFrom::Current(n) => self.position.checked_add_signed(n),
        }
        .filter(|n| *n <= self.size)
        .ok_or(std::io::ErrorKind::InvalidInput)?;
        Ok(self.position)
    }
}

impl<R: Read + Seek> Read for Input<R> {
    fn read(&mut self, dest: &mut [u8]) -> std::io::Result<usize> {
        if self.position != self.buffered {
            let distance = i64::try_from(self.position as i128 - self.buffered as i128)
                .map_err(|_| std::io::ErrorKind::InvalidInput)?;
            self.file.seek_relative(distance)?;
            self.buffered = self.position;
        }
        let n = self.file.read(dest)?;
        self.position += n as u64;
        self.buffered = self.position;
        Ok(n)
    }
}

fn ticks(ns: u128, hz: u32) -> Result<u64, &'static str> {
    let value = ns
        .checked_mul(hz.into())
        .and_then(|v| v.checked_add(500_000_000))
        .ok_or(INVALID)?
        / 1_000_000_000;
    u64::try_from(value).map_err(|_| INVALID)
}

fn avc(track: &TrackEntry) -> Result<AvcConfig, &'static str> {
    if track.codec_id() != "V_MPEG4/ISO/AVC" || track.content_encodings().is_some() {
        return Err(UNSUPPORTED);
    }
    let video = track.video().ok_or(INVALID)?;
    let data = track.codec_private().ok_or(INVALID)?;
    // AVCDecoderConfigurationRecord. The mp4 writer expects one SPS, one
    // PPS and four-byte NAL lengths. Reject other layouts before writing.
    if data.len() < 7 || data[0] != 1 || data[4] & 3 != 3 || data[5] & 31 != 1 {
        return Err(UNSUPPORTED);
    }
    let mut fields = &data[6..];
    fn nal(data: &mut &[u8], kind: u8, min: usize) -> Result<Vec<u8>, &'static str> {
        let mut len = [0u8; 2];
        data.read_exact(&mut len).map_err(|_| INVALID)?;
        let len = u16::from_be_bytes(len) as usize;
        if len < min || len > data.len() || data[0] & 31 != kind {
            return Err(INVALID);
        }
        let (value, rest) = data.split_at(len);
        *data = rest;
        Ok(value.to_owned())
    }
    let seq_param_set = nal(&mut fields, 7, 4)?;
    if fields.first() != Some(&1) {
        return Err(UNSUPPORTED);
    }
    fields = &fields[1..];
    let pic_param_set = nal(&mut fields, 8, 1)?;
    Ok(AvcConfig {
        width: video.pixel_width().get().try_into().map_err(|_| INVALID)?,
        height: video.pixel_height().get().try_into().map_err(|_| INVALID)?,
        seq_param_set,
        pic_param_set,
    })
}

fn aac(track: &TrackEntry) -> Result<AacConfig, &'static str> {
    if !matches!(
        track.codec_id(),
        "A_AAC" | "A_AAC/MPEG4/LC" | "A_AAC/MPEG2/LC"
    ) || track.content_encodings().is_some()
    {
        return Err(UNSUPPORTED);
    }
    let data = track.codec_private().ok_or(INVALID)?;
    if data.len() < 2 || data[0] >> 3 != 2 || data[1] & 7 != 0 {
        return Err(UNSUPPORTED);
    }
    let index = ((data[0] & 7) << 1) | (data[1] >> 7);
    let freq_index = SampleFreqIndex::try_from(index).map_err(|_| UNSUPPORTED)?;
    let chan_conf = ChannelConfig::try_from((data[1] >> 3) & 15).map_err(|_| UNSUPPORTED)?;
    let audio = track.audio().ok_or(INVALID)?;
    if freq_index.freq() > 65535
        || audio.sampling_frequency() != f64::from(freq_index.freq())
        || audio.channels().get() != chan_conf as u64
    {
        return Err(UNSUPPORTED);
    }
    Ok(AacConfig {
        freq_index,
        chan_conf,
        ..Default::default()
    })
}

fn contains_idr(mut data: &[u8], hevc: bool) -> Result<bool, &'static str> {
    while !data.is_empty() {
        let mut size = [0; 4];
        data.read_exact(&mut size).map_err(|_| INVALID)?;
        let size = u32::from_be_bytes(size) as usize;
        if size == 0 || size > data.len() {
            return Err(INVALID);
        }
        if (hevc && (16..=21).contains(&((data[0] >> 1) & 63))) || (!hevc && data[0] & 31 == 5) {
            return Ok(true);
        }
        data = &data[size..];
    }
    Ok(false)
}

struct Timeline {
    pts: Vec<u64>,
    nominal: u32,
    audio_start: Option<u64>,
    audio_delay: u64,
}

impl Timeline {
    fn finalize(self, movie: &mut MoovBox) -> Result<(), &'static str> {
        let mut ordered = self.pts.clone();
        ordered.sort_unstable();
        let first = *ordered.first().ok_or(INVALID)?;
        if ordered.windows(2).any(|pair| pair[0] == pair[1]) {
            return Err(UNSUPPORTED);
        }
        // The largest backward displacement is the minimum decoder delay
        // that keeps every composition offset non-negative (ctts version 0).
        let mut depth = 0;
        for (i, pts) in self.pts.iter().enumerate() {
            let rank = ordered.binary_search(pts).map_err(|_| INVALID)?;
            depth = depth.max(i.saturating_sub(rank));
        }
        if depth > 32 {
            return Err(UNSUPPORTED);
        }
        let step = u64::from(self.nominal);
        let delay = depth as u64 * step;
        let dts = |i: usize| {
            if i < depth {
                i as u64 * step
            } else {
                delay + (ordered[i - depth] - first)
            }
        };
        let video = movie.traks.first_mut().ok_or(INVALID)?;
        let stbl = &mut video.mdia.minf.stbl;
        let times = &mut stbl.stts.entries;
        times.clear();
        let offsets = &mut stbl.ctts.get_or_insert_with(Default::default).entries;
        offsets.clear();
        let mut end = 0;
        for (i, pts) in self.pts.iter().enumerate() {
            let decode = dts(i);
            let next = if i + 1 < ordered.len() {
                dts(i + 1)
            } else {
                decode + step
            };
            let delta = u32::try_from(next - decode).map_err(|_| INVALID)?;
            let offset = i32::try_from((pts - first + delay).checked_sub(decode).ok_or(INVALID)?)
                .map_err(|_| INVALID)?;
            if times.last().is_none_or(|v| v.sample_delta != delta) {
                times.push(Default::default());
                times.last_mut().unwrap().sample_delta = delta;
            }
            times.last_mut().unwrap().sample_count += 1;
            if offsets.last().is_none_or(|v| v.sample_offset != offset) {
                offsets.push(Default::default());
                offsets.last_mut().unwrap().sample_offset = offset;
            }
            offsets.last_mut().unwrap().sample_count += 1;
            end = next;
        }
        if depth == 0 {
            stbl.ctts = None;
        }
        video.mdia.mdhd.duration = end;
        video.mdia.mdhd.version = u8::from(end > u32::MAX as u64);
        let mut duration = 0;
        for (i, track) in movie.traks.iter_mut().enumerate() {
            let hz = u64::from(track.mdia.mdhd.timescale);
            let to_movie = |value: u64| (value * u64::from(MOVIE_HZ) + hz / 2) / hz;
            let (start, skip, length) = if i == 0 {
                (first, delay, ordered[ordered.len() - 1] - first + step)
            } else {
                let start = self.audio_start.ok_or(INVALID)?;
                let skip = self.audio_delay.saturating_sub(start);
                (
                    start.saturating_sub(self.audio_delay),
                    skip,
                    track.mdia.mdhd.duration.checked_sub(skip).ok_or(INVALID)?,
                )
            };
            let offset = to_movie(start);
            let length = to_movie(length);
            if length == 0 {
                return Err(INVALID);
            }
            // Empty edits represent delayed tracks. A positive media start
            // removes decoder reordering lead-in or AAC priming samples.
            if offset > 0 || skip > 0 {
                let edits = track
                    .edts
                    .get_or_insert_with(Default::default)
                    .elst
                    .get_or_insert_with(Default::default);
                edits.version = 1;
                if offset > 0 {
                    edits.entries.push(Default::default());
                    let empty = edits.entries.last_mut().unwrap();
                    empty.media_time = u64::MAX;
                    empty.segment_duration = offset;
                    empty.media_rate = 1;
                }
                edits.entries.push(Default::default());
                let entry = edits.entries.last_mut().unwrap();
                entry.segment_duration = length;
                entry.media_time = skip;
                entry.media_rate = 1;
            }
            track.tkhd.duration = offset + length;
            track.tkhd.version = u8::from(track.tkhd.duration > u32::MAX as u64);
            duration = duration.max(track.tkhd.duration);
        }
        movie.mvhd.duration = duration;
        movie.mvhd.version = u8::from(duration > u32::MAX as u64);
        Ok(())
    }
}

// The writer places moov after mdat. Only the trailing index is rewritten,
// so seek offsets stay valid even for files with a 64-bit mdat length.
fn finish(
    mut output: File,
    timing: Timeline,
    hvcc: Option<&[u8]>,
    audio: &Audio,
) -> Result<(), &'static str> {
    output.rewind().map_err(|_| OUTPUT)?;
    let mut reader = BufReader::new(&mut output);
    for kind in [BoxType::FtypBox, BoxType::MdatBox] {
        let head = BoxHeader::read(&mut reader).map_err(|_| OUTPUT)?;
        if head.name != kind || head.size < 8 {
            return Err(OUTPUT);
        }
        reader
            .seek(SeekFrom::Current((head.size - 8) as i64))
            .map_err(|_| OUTPUT)?;
    }
    let start = reader.stream_position().map_err(|_| OUTPUT)?;
    let header = BoxHeader::read(&mut reader).map_err(|_| OUTPUT)?;
    if header.name != BoxType::MoovBox {
        return Err(OUTPUT);
    }
    let mut movie = MoovBox::read_box(&mut reader, header.size).map_err(|_| OUTPUT)?;
    drop(reader);
    timing.finalize(&mut movie)?;
    output.seek(SeekFrom::Start(start)).map_err(|_| OUTPUT)?;
    let mut out = BufWriter::new(output);
    if hvcc.is_some() || !matches!(audio, Audio::Aac) {
        let mut buf = Vec::new();
        movie.write_box(&mut buf).map_err(|_| OUTPUT)?;
        if let Some(hvcc) = hvcc {
            entries::hevc(&mut buf, hvcc)?;
        }
        audio.patch(&mut buf)?;
        out.write_all(&buf).map_err(|_| OUTPUT)?;
    } else {
        movie.write_box(&mut out).map_err(|_| OUTPUT)?;
    }
    out.flush().map_err(|_| OUTPUT)?;
    let end = out.stream_position().map_err(|_| OUTPUT)?;
    out.get_ref().set_len(end).map_err(|_| OUTPUT)
}

pub(super) enum Container {
    Mp4,
    Webm,
}

pub(super) fn remux(source: &Path, destination: &Path) -> Result<Container, String> {
    let file = File::open(source).map_err(|_| INVALID)?;
    let size = file.metadata().map_err(|_| INVALID)?.len();
    convert(file, size, destination)
}

pub(super) fn convert(
    file: impl Read + Seek,
    size: u64,
    destination: &Path,
) -> Result<Container, String> {
    let mut input = MatroskaFile::open(Input::new(file, size)).map_err(|_| INVALID)?;
    let scale = u128::from(input.info().timestamp_scale().get());
    let pick = |kind| {
        input
            .tracks()
            .iter()
            .filter(|t| t.track_type() == kind && t.flag_enabled())
            .min_by_key(|t| !t.flag_default())
    };
    let video = pick(TrackType::Video).ok_or(UNSUPPORTED)?;
    let audio = pick(TrackType::Audio);
    // WebKit recognizes the WebM subset even when the outer suffix is .mkv.
    // Keep packet timing and avoid a full copy for these streams.
    if matches!(video.codec_id(), "V_VP8" | "V_VP9" | "V_AV1")
        && video.content_encodings().is_none()
        && audio.is_none_or(|t| {
            matches!(t.codec_id(), "A_OPUS" | "A_VORBIS") && t.content_encodings().is_none()
        })
    {
        return Ok(Container::Webm);
    }
    let video_id = video.track_number().get();
    let (mut video_config, hvcc) =
        if video.codec_id() == "V_MPEGH/ISO/HEVC" && video.content_encodings().is_none() {
            let record = video.codec_private().ok_or(INVALID)?;
            entries::config(record)?;
            let v = video.video().ok_or(INVALID)?;
            let conf = mp4::HevcConfig {
                width: v.pixel_width().get().try_into().map_err(|_| INVALID)?,
                height: v.pixel_height().get().try_into().map_err(|_| INVALID)?,
            };
            (TrackConfig::from(conf), Some(record.to_vec()))
        } else {
            (TrackConfig::from(avc(video)?), None)
        };
    video_config.timescale = VIDEO_HZ;
    let nominal = ticks(
        video
            .default_duration()
            .map_or(40_000_000, |n| n.get())
            .into(),
        VIDEO_HZ,
    )?;
    if !(1..=u64::from(VIDEO_HZ) * 10).contains(&nominal) {
        return Err(INVALID.into());
    }
    let audio_id = audio.map(|a| a.track_number().get());
    let (audio_config, sound) = match audio {
        Some(track) => {
            let (config, sound) = Audio::prepare(track)?;
            (Some(config), sound)
        }
        None => (None, Audio::Aac),
    };
    let audio_hz = audio_config.as_ref().map_or(0, |a| a.freq_index.freq());
    let mut timing = Timeline {
        pts: Vec::new(),
        nominal: nominal as u32,
        audio_start: None,
        audio_delay: ticks(
            audio
                .and_then(|a| a.codec_delay())
                .unwrap_or_default()
                .into(),
            audio_hz,
        )?,
    };
    let out = OpenOptions::new()
        .create_new(true)
        .write(true)
        .read(true)
        .open(destination)
        .map_err(|_| OUTPUT)?;
    let config = Mp4Config {
        major_brand: (*b"isom").into(),
        minor_version: 512,
        compatible_brands: [
            *b"isom",
            *b"iso2",
            if hvcc.is_some() { *b"hvc1" } else { *b"avc1" },
            *b"mp41",
        ]
        .map(Into::into)
        .into(),
        timescale: MOVIE_HZ,
    };
    let mut writer = Mp4Writer::write_start(BufWriter::new(out), &config).map_err(|_| OUTPUT)?;
    writer.add_track(&video_config).map_err(|_| OUTPUT)?;
    if let Some(aac) = audio_config {
        let mut audio_config = TrackConfig::from(aac);
        audio_config.timescale = audio_hz;
        writer.add_track(&audio_config).map_err(|_| OUTPUT)?;
    }
    let mut frame = Frame::default();
    let mut count = 0;
    let mut audio_time = 0;
    let mut chunk_len = [0usize; 2];
    let mut chunk_time = [0u32; 2];
    let mut has_sync = false;
    while input.next_frame(&mut frame).map_err(|_| INVALID)? {
        count += 1;
        if count > MAX_PACKETS || frame.data.len() > MAX_FRAME {
            return Err(LIMIT.into());
        }
        let ns = u128::from(frame.timestamp) * scale;
        if ns > 86_400_000_000_000 || frame.data.is_empty() {
            return Err(INVALID.into());
        }
        let (track, hz, duration, is_sync) = if frame.track == video_id {
            timing.pts.push(ticks(ns, VIDEO_HZ)?);
            let sync = match frame.is_keyframe {
                Some(v) => v,
                None => contains_idr(&frame.data, hvcc.is_some())?,
            };
            has_sync |= sync;
            (1, VIDEO_HZ, timing.nominal, sync)
        } else if Some(frame.track) == audio_id {
            let pts = ticks(ns, audio_hz)?;
            let start = *timing.audio_start.get_or_insert(pts);
            if pts.abs_diff(start + audio_time) > u64::from(audio_hz) / 2 {
                return Err(UNSUPPORTED.into());
            }
            let duration = sound.duration(&frame.data)?;
            audio_time += u64::from(duration);
            (2, audio_hz, duration, true)
        } else {
            continue;
        };
        let index = track as usize - 1;
        chunk_len[index] += frame.data.len();
        if chunk_len[index] > MAX_CHUNK {
            return Err(LIMIT.into());
        }
        chunk_time[index] += duration;
        if chunk_time[index] >= hz {
            chunk_time[index] = 0;
            chunk_len[index] = 0;
        }
        // mp4 0.14 derives DTS from accumulated durations. The provisional
        // video delta only controls its one-second chunk buffer here.
        writer
            .write_sample(
                track,
                &Mp4Sample {
                    start_time: 0,
                    duration,
                    rendering_offset: 0,
                    is_sync,
                    bytes: bytes::Bytes::from(std::mem::take(&mut frame.data)),
                },
            )
            .map_err(|_| OUTPUT)?;
    }
    if !has_sync || audio_id.is_some() && audio_time == 0 {
        return Err(INVALID.into());
    }
    writer.write_end().map_err(|_| OUTPUT)?;
    let output = writer.into_writer().into_inner().map_err(|_| OUTPUT)?;
    finish(output, timing, hvcc.as_deref(), &sound)?;
    Ok(Container::Mp4)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn malformed_source_never_clobbers_destination() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bad.mkv");
        std::fs::write(&path, b"invalid matroska").unwrap();
        assert!(remux(&path, &path).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"invalid matroska");
    }

    #[test]
    fn sample_round_trip() {
        let source = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../tests/e2e/fixtures/tauri-h264-aac.mkv");
        let original = std::fs::read(&source).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let output = dir.path().join("media.mp4");
        remux(&source, &output).unwrap();
        assert!(remux(&source, &output).is_err());
        assert_eq!(std::fs::read(&source).unwrap(), original);
        let mut reader = mp4::read_mp4(File::open(&output).unwrap()).unwrap();
        assert_eq!(reader.duration().as_millis(), 4032);
        assert_eq!(reader.tracks()[&1].sample_count(), 96);
        assert_eq!(reader.tracks()[&2].sample_count(), 189);
        let edits = reader.moov.traks[0]
            .edts
            .as_ref()
            .unwrap()
            .elst
            .as_ref()
            .unwrap();
        assert_eq!(edits.entries[0].segment_duration, 21);
        let mut input = MatroskaFile::open(Cursor::new(original)).unwrap();
        let mut index = [1, 1];
        let mut frame = Frame::default();
        while input.next_frame(&mut frame).unwrap() {
            let n = &mut index[(frame.track - 1) as usize];
            let sample = reader.read_sample(frame.track as u32, *n).unwrap().unwrap();
            assert_eq!(sample.bytes.as_ref(), frame.data);
            if frame.track == 1 {
                assert_eq!(sample.start_time, (frame.timestamp - 21) * 90);
                assert_eq!(sample.rendering_offset, 0);
            } else {
                assert_eq!(sample.duration, 1024);
                assert!(sample.start_time.abs_diff(frame.timestamp * 48) <= 48);
            }
            *n += 1;
        }
    }

    #[test]
    fn b_frames_keep_decode_order_and_presentation_times() {
        let mut movie = MoovBox::default();
        movie.traks.push(Default::default());
        movie.traks[0].mdia.mdhd.timescale = VIDEO_HZ;
        let pts = vec![0, 11970, 6030, 2970, 9000, 24030, 18000, 15030, 21060];
        Timeline {
            pts: pts.clone(),
            nominal: 3003,
            audio_start: None,
            audio_delay: 0,
        }
        .finalize(&mut movie)
        .unwrap();
        let track = &movie.traks[0];
        let skip = track.edts.as_ref().unwrap().elst.as_ref().unwrap().entries[0].media_time;
        assert_eq!(skip, 6006);
        let table = &track.mdia.minf.stbl;
        let deltas = table
            .stts
            .entries
            .iter()
            .flat_map(|e| std::iter::repeat_n(e.sample_delta, e.sample_count as usize));
        let offsets = table
            .ctts
            .as_ref()
            .unwrap()
            .entries
            .iter()
            .flat_map(|e| std::iter::repeat_n(e.sample_offset, e.sample_count as usize));
        let mut decode = 0;
        let actual: Vec<_> = deltas
            .zip(offsets)
            .map(|(delta, offset)| {
                assert!(delta > 0 && offset >= 0);
                let present = decode + offset as u64 - skip;
                decode += delta as u64;
                present
            })
            .collect();
        assert_eq!(actual, pts);
    }
}
