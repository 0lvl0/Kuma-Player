//! WebView links can outlive a card, a memory warning or a listener restart.
//! The digest identifies cached bytes, but cannot reconstruct a signed URL.
//! Carry the exact address in a process-local authenticated envelope. No file
//! or database holds the envelope key. Authorization still runs on every read.
use super::Remote;
use aes_gcm::{
    aead::{AeadCore, AeadInPlace, KeyInit, OsRng},
    Aes256Gcm, Nonce, Tag,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as BASE64, Engine};
use std::{
    collections::VecDeque,
    path::Path,
    sync::{Mutex, OnceLock},
};
#[cfg(test)]
mod tests;

// Accept full-size media URLs from the queue. Allow base64 expansion on
// the wire; progress/collections enforce their own limit after unwrapping.
pub(crate) const MAX_URL: usize = 32 * 1024;
const MAX_ENCODED: usize = 45_000;
pub(super) const MAX_LINK: usize = MAX_ENCODED + 200;
pub(super) const COUNT: usize = 256;
pub(super) const BYTES: usize = 128 * 1024;

#[derive(Default)]
pub(super) struct Routes {
    cipher: OnceLock<Box<Aes256Gcm>>,
    recent: Mutex<Recent>,
}

// Keep recently issued URLs stable across refreshes. Readers never depend
// on this cache, and never take its lock. No plaintext or credentials here.
#[derive(Default)]
struct Recent {
    entries: VecDeque<Entry>,
    bytes: usize,
}

struct Entry {
    // Reject misses without chasing a pointer to every cached URL.
    hint: [u8; 8],
    id: Box<str>,
    mime: Option<&'static str>,
}

impl Recent {
    fn find(&mut self, header: &str, hint: [u8; 8], mime: Option<&str>) -> Option<String> {
        let i = self.entries.iter().rposition(|entry| {
            entry.hint == hint && entry.mime == mime && entry.id.starts_with(header)
        })?;
        let entry = self.entries.remove(i)?;
        let id = entry.id.to_string();
        self.entries.push_back(entry);
        Some(id)
    }

    fn add(&mut self, id: &str, hint: [u8; 8], mime: Option<&'static str>) {
        while self.entries.len() >= COUNT || self.bytes + id.len() > BYTES {
            let Some(old) = self.entries.pop_front() else {
                return;
            };
            self.bytes -= old.id.len();
        }
        self.entries.push_back(Entry {
            id: id.into(),
            hint,
            mime,
        });
        self.bytes += id.len();
    }
}

impl Routes {
    pub(super) fn stats(&self) -> (usize, usize) {
        let recent = self
            .recent
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        (recent.entries.len(), recent.bytes)
    }

    pub(super) fn clear(&self) {
        *self
            .recent
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Recent::default();
    }

    pub(super) fn issue(&self, source: &Remote, name: &str) -> Option<String> {
        let prefix = if source.cache { "" } else { "image" };
        let header = format!("{prefix}{}", source.key);
        let hint = source.key.as_bytes().first_chunk::<8>().copied()?;
        // A caller-supplied bearer may change without changing the URL.
        // Real catalog routes never supply one; they resolve it at read time.
        let mut recent = source.token.is_none().then(|| {
            self.recent
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
        });
        if let Some(hit) = recent
            .as_mut()
            .and_then(|r| r.find(&header, hint, source.mime))
        {
            return Some(hit);
        }
        let ext = source
            .mime
            .and_then(|_| Path::new(name).extension()?.to_str());
        let cipher = self
            .cipher
            .get_or_init(|| Box::new(Aes256Gcm::new(&Aes256Gcm::generate_key(&mut OsRng))));
        let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
        // Keep the opaque signed URL byte-for-byte and avoid JSON expansion
        // for long query strings. JSON cannot contain a literal NUL byte.
        let mut sealed = Vec::with_capacity(source.url.len() + source.scope.len() + 64);
        sealed.extend_from_slice(&nonce);
        serde_json::to_writer(&mut sealed, &(&source.scope, &source.token, ext)).ok()?;
        sealed.push(0);
        sealed.extend_from_slice(source.url.as_bytes());
        let tag = cipher
            .encrypt_in_place_detached(&nonce, header.as_bytes(), &mut sealed[nonce.len()..])
            .ok()?;
        sealed.extend_from_slice(&tag);
        let size = base64::encoded_len(sealed.len(), false)?;
        if size > MAX_ENCODED {
            return None;
        }
        let mut id = String::with_capacity(header.len() + 1 + size);
        id.push_str(&header);
        id.push('.');
        BASE64.encode_string(&sealed, &mut id);
        if let Some(recent) = recent.as_mut() {
            recent.add(&id, hint, source.mime);
        }
        Some(id)
    }

    pub(super) fn resolve(&self, id: &str) -> Option<Remote> {
        let (header, encoded) = id.split_once('.')?;
        let key = header.strip_prefix("image").unwrap_or(header);
        if key.len() != 64
            || !key.bytes().all(|b| b.is_ascii_hexdigit())
            || !(38..=MAX_ENCODED).contains(&encoded.len())
        {
            return None;
        }
        let mut sealed = BASE64.decode(encoded).ok()?;
        let (nonce, payload) = sealed.split_at_mut_checked(12)?;
        let (data, tag) = payload.split_at_mut(payload.len().checked_sub(16)?);
        self.cipher
            .get()?
            .decrypt_in_place_detached(
                Nonce::from_slice(nonce),
                header.as_bytes(),
                data,
                Tag::from_slice(tag),
            )
            .ok()?;
        let separator = data.iter().position(|&b| b == 0)?;
        let (scope, token, ext): (String, Option<String>, Option<&str>) =
            serde_json::from_slice(&data[..separator]).ok()?;
        let url = std::str::from_utf8(&data[separator + 1..]).ok()?.to_owned();
        Some(Remote {
            granted: Default::default(),
            url,
            scope,
            token,
            cache: key == header,
            mime: ext.and_then(|ext| mime_guess::from_ext(ext).first_raw()),
            key: key.to_owned(),
            native_stop: None,
        })
    }
}
