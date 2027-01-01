//! Session-local partition write-ahead log.
//!
//! Recovery authority is the Node `journal.rjnl`. This WAL records live
//! UPSERT/GEN_UPSERT payloads for host I/O attribution and bounded local
//! durability while a child is alive. Journal replay must not append here;
//! after replay the host issues a checkpoint reset so restarts do not grow
//! the file. Hitting the byte/record ceiling fails closed until the host
//! recovers from the Node journal and checkpoints.

use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::Instant;

#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

use crate::Sha256;

const ENV_SESSION_DIRECTORY: &str = "WORKSPAI_GRAPH_SESSION_DIRECTORY";
const WAL_FILE: &str = "partition.rwal";
const MAGIC: &[u8; 4] = b"RWAL";
const VERSION: u32 = 1;
const HEADER_BYTES: u64 = 8;
const MAX_RECORD_BYTES: u32 = 32 * 1024 * 1024;
const MAX_WAL_BYTES: u64 = 512 * 1024 * 1024;
const MAX_WAL_RECORDS: u32 = 1_000_000;

pub struct SessionPartitionWal {
    path: PathBuf,
    // A checkpoint releases the old handle before replacing its directory
    // entry on Windows. A failed handoff must not append to a retired WAL.
    file: Option<File>,
    chain: [u8; 32],
    sequence: u32,
    bytes: u64,
    build_write_ns: u128,
    build_fsync_ns: u128,
}

fn open_wal(path: &Path, create: bool) -> Result<File, ()> {
    let mut options = OpenOptions::new();
    options.create(create).read(true);
    // Windows append-only handles cannot truncate a torn record. This WAL has
    // one writer, and both recovery and checkpoint seek to the validated end.
    #[cfg(windows)]
    options.write(true);
    #[cfg(not(windows))]
    options.append(true);
    #[cfg(unix)]
    options.mode(0o600);
    options.open(path).map_err(|_| ())
}

#[cfg(not(windows))]
fn publish_checkpoint(next: &Path, path: &Path) -> Result<(), ()> {
    std::fs::rename(next, path).map_err(|_| ())?;
    let directory = File::open(path.parent().ok_or(())?).map_err(|_| ())?;
    directory.sync_all().map_err(|_| ())
}

#[cfg(windows)]
fn publish_checkpoint(next: &Path, path: &Path) -> Result<(), ()> {
    use std::os::windows::ffi::OsStrExt;

    // Request a write-through, same-directory replacement. Windows does not
    // support the Unix sequence of opening and flushing a directory as a file.
    const MOVEFILE_REPLACE_EXISTING: u32 = 0x1;
    const MOVEFILE_WRITE_THROUGH: u32 = 0x8;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn MoveFileExW(source: *const u16, destination: *const u16, flags: u32) -> i32;
    }
    let parent = path.parent().ok_or(())?.canonicalize().map_err(|_| ())?;
    let wide_path = |name: &Path| -> Result<Vec<u16>, ()> {
        Ok(parent
            .join(name.file_name().ok_or(())?)
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect())
    };
    let source = wide_path(next)?;
    let destination = wide_path(path)?;
    // SAFETY: Both buffers are NUL-terminated UTF-16 paths and remain alive
    // for the entire synchronous call. The API does not retain either pointer.
    let moved = unsafe {
        MoveFileExW(
            source.as_ptr(),
            destination.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if moved == 0 {
        return Err(());
    }
    Ok(())
}

impl SessionPartitionWal {
    pub fn open_from_env() -> Result<Option<Self>, ()> {
        let Ok(raw) = std::env::var(ENV_SESSION_DIRECTORY) else {
            return Ok(None);
        };
        if raw.is_empty() {
            return Ok(None);
        }
        let directory = Path::new(&raw);
        match Self::open(directory) {
            Ok(wal) => Ok(Some(wal)),
            Err(()) => {
                // Optional mirror only: quarantine a corrupt partition.rwal so the
                // authoritative Node journal can still drive REPLAY_BEGIN/END.
                // When WAL is explicitly enabled via env, reopen after quarantine
                // must succeed — silent Ok(None) would disable durability quietly.
                let path = Self::path_in(directory);
                if path.exists() {
                    let stamp = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map(|value| value.as_nanos())
                        .unwrap_or(0);
                    let quarantine = directory.join(format!(
                        "partition.rwal.corrupt.{}-{stamp}",
                        std::process::id()
                    ));
                    let _ = std::fs::rename(&path, &quarantine);
                }
                match Self::open(directory) {
                    Ok(wal) => Ok(Some(wal)),
                    Err(()) => Err(()),
                }
            }
        }
    }

    pub fn open(directory: &Path) -> Result<Self, ()> {
        let path = directory.join(WAL_FILE);
        if path.parent().is_none() {
            return Err(());
        }
        // Drop leftover staging from a crash mid-checkpoint; the live WAL path
        // remains authoritative until rename completes.
        let _ = std::fs::remove_file(path.with_extension("rwal.next"));
        let mut file = open_wal(&path, true)?;
        #[cfg(unix)]
        file.set_permissions(std::fs::Permissions::from_mode(0o600))
            .map_err(|_| ())?;
        let size = file.metadata().map_err(|_| ())?.len();
        if size > MAX_WAL_BYTES {
            return Err(());
        }
        if size == 0 {
            file.write_all(MAGIC).map_err(|_| ())?;
            file.write_all(&VERSION.to_le_bytes()).map_err(|_| ())?;
            file.sync_all().map_err(|_| ())?;
            return Ok(Self {
                path,
                file: Some(file),
                chain: [0u8; 32],
                sequence: 0,
                bytes: HEADER_BYTES,
                build_write_ns: 0,
                build_fsync_ns: 0,
            });
        }
        if size < HEADER_BYTES {
            return Err(());
        }
        let mut header = [0u8; 8];
        file.read_exact(&mut header).map_err(|_| ())?;
        if &header[..4] != MAGIC
            || u32::from_le_bytes(header[4..8].try_into().map_err(|_| ())?) != VERSION
        {
            return Err(());
        }
        file.seek(SeekFrom::Start(HEADER_BYTES)).map_err(|_| ())?;
        let mut chain = [0u8; 32];
        let mut sequence = 0u32;
        let mut valid_end = HEADER_BYTES;
        loop {
            let mut head = [0u8; 12];
            let mut head_read = 0usize;
            while head_read < head.len() {
                match file.read(&mut head[head_read..]) {
                    Ok(0) => break,
                    Ok(read) => head_read += read,
                    Err(_) => return Err(()),
                }
            }
            if head_read == 0 {
                break;
            }
            if head_read != head.len() {
                file.set_len(valid_end).map_err(|_| ())?;
                file.sync_all().map_err(|_| ())?;
                break;
            }
            let record_sequence = u32::from_le_bytes(head[0..4].try_into().map_err(|_| ())?);
            let length = u32::from_le_bytes(head[8..12].try_into().map_err(|_| ())?);
            if record_sequence != sequence
                || sequence >= MAX_WAL_RECORDS
                || length > MAX_RECORD_BYTES
            {
                return Err(());
            }
            let tail_len = length as usize + 64;
            let mut tail = vec![0u8; tail_len];
            let mut tail_read = 0usize;
            while tail_read < tail_len {
                match file.read(&mut tail[tail_read..]) {
                    Ok(0) => break,
                    Ok(read) => tail_read += read,
                    Err(_) => return Err(()),
                }
            }
            if tail_read != tail_len {
                file.set_len(valid_end).map_err(|_| ())?;
                file.sync_all().map_err(|_| ())?;
                break;
            }
            let payload = &tail[..length as usize];
            let stored_payload_digest = &tail[length as usize..length as usize + 32];
            let stored_chain = &tail[length as usize + 32..];
            let mut payload_hasher = Sha256::new();
            payload_hasher.update(payload);
            let payload_digest = payload_hasher.finish();
            if stored_payload_digest != payload_digest {
                return Err(());
            }
            let mut chain_hasher = Sha256::new();
            chain_hasher.update(&chain);
            chain_hasher.update(&head);
            chain_hasher.update(payload);
            chain_hasher.update(stored_payload_digest);
            let expected_chain = chain_hasher.finish();
            if stored_chain != expected_chain {
                return Err(());
            }
            chain = expected_chain;
            sequence = sequence.checked_add(1).ok_or(())?;
            valid_end = valid_end
                .checked_add(12 + u64::from(length) + 64)
                .ok_or(())?;
        }
        file.seek(SeekFrom::End(0)).map_err(|_| ())?;
        Ok(Self {
            path,
            file: Some(file),
            chain,
            sequence,
            bytes: valid_end,
            build_write_ns: 0,
            build_fsync_ns: 0,
        })
    }

    pub fn begin_build(&mut self) {
        self.build_write_ns = 0;
        self.build_fsync_ns = 0;
    }

    pub fn append_record(&mut self, kind: u8, body: &[u8]) -> Result<(), ()> {
        if body.len() > MAX_RECORD_BYTES as usize {
            return Err(());
        }
        let started = Instant::now();
        let payload_digest = {
            let mut hasher = Sha256::new();
            hasher.update(body);
            hasher.finish()
        };
        if self.sequence >= MAX_WAL_RECORDS {
            return Err(());
        }
        let record_bytes = 12u64
            .checked_add(u64::try_from(body.len()).map_err(|_| ())?)
            .and_then(|value| value.checked_add(64))
            .ok_or(())?;
        if self.bytes.checked_add(record_bytes).ok_or(())? > MAX_WAL_BYTES {
            return Err(());
        }
        let sequence = self.sequence;
        let kind_u32 = u32::from(kind);
        let length = u32::try_from(body.len()).map_err(|_| ())?;
        let mut prefix = Vec::with_capacity(12 + body.len() + 32);
        prefix.extend_from_slice(&sequence.to_le_bytes());
        prefix.extend_from_slice(&kind_u32.to_le_bytes());
        prefix.extend_from_slice(&length.to_le_bytes());
        prefix.extend_from_slice(body);
        prefix.extend_from_slice(&payload_digest);
        let mut chain_hasher = Sha256::new();
        chain_hasher.update(&self.chain);
        chain_hasher.update(&prefix);
        let chain_digest = chain_hasher.finish();
        let file = self.file.as_mut().ok_or(())?;
        file.write_all(&prefix).map_err(|_| ())?;
        file.write_all(&chain_digest).map_err(|_| ())?;
        self.chain = chain_digest;
        self.sequence = self.sequence.checked_add(1).ok_or(())?;
        self.bytes = self.bytes.checked_add(record_bytes).ok_or(())?;
        self.build_write_ns = self
            .build_write_ns
            .saturating_add(started.elapsed().as_nanos());
        Ok(())
    }

    pub fn sync_build_boundary(&mut self) -> Result<(), ()> {
        let started = Instant::now();
        self.file.as_ref().ok_or(())?.sync_all().map_err(|_| ())?;
        self.build_fsync_ns = self
            .build_fsync_ns
            .saturating_add(started.elapsed().as_nanos());
        Ok(())
    }

    pub fn take_build_metrics(&mut self) -> (u32, u32) {
        let write_ms = ns_to_ms(self.build_write_ns);
        let fsync_ms = ns_to_ms(self.build_fsync_ns);
        self.build_write_ns = 0;
        self.build_fsync_ns = 0;
        (write_ms, fsync_ms)
    }

    /// Durable checkpoint after the Node journal is authoritative for current state.
    ///
    /// Writes a header-only replacement via `partition.rwal.next` then renames it
    /// into place so a crash mid-reset leaves either the previous valid WAL or the
    /// new header-only WAL. Live mutations may append afterward. This is not
    /// recovery from the WAL itself — the host journal remains the restart source
    /// of truth.
    pub fn checkpoint_reset(&mut self) -> Result<(), ()> {
        let next = self.path.with_extension("rwal.next");
        let _ = std::fs::remove_file(&next);
        {
            let mut options = OpenOptions::new();
            options.create_new(true).write(true);
            #[cfg(unix)]
            options.mode(0o600);
            let mut staging = options.open(&next).map_err(|_| ())?;
            #[cfg(unix)]
            staging
                .set_permissions(std::fs::Permissions::from_mode(0o600))
                .map_err(|_| ())?;
            staging.write_all(MAGIC).map_err(|_| ())?;
            staging.write_all(&VERSION.to_le_bytes()).map_err(|_| ())?;
            staging.sync_all().map_err(|_| ())?;
        }
        if std::env::var("WORKSPAI_GRAPH_WAL_FAULT").as_deref() == Ok("checkpoint-before-rename") {
            std::process::exit(97);
        }
        drop(self.file.take());
        publish_checkpoint(&next, &self.path)?;
        if std::env::var("WORKSPAI_GRAPH_WAL_FAULT").as_deref() == Ok("checkpoint-after-rename") {
            std::process::exit(98);
        }
        let mut file = open_wal(&self.path, false)?;
        if file.seek(SeekFrom::End(0)).map_err(|_| ())? != HEADER_BYTES {
            return Err(());
        }
        self.file = Some(file);
        self.chain = [0u8; 32];
        self.sequence = 0;
        self.bytes = HEADER_BYTES;
        self.build_write_ns = 0;
        self.build_fsync_ns = 0;
        Ok(())
    }

    pub fn record_count(&self) -> u32 {
        self.sequence
    }

    pub fn byte_len(&self) -> u64 {
        self.bytes
    }

    pub fn path_in(directory: &Path) -> PathBuf {
        directory.join(WAL_FILE)
    }
}

fn ns_to_ms(value: u128) -> u32 {
    let ms = value / 1_000_000;
    u32::try_from(ms).unwrap_or(u32::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn test_dir(label: &str) -> PathBuf {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        std::env::temp_dir().join(format!(
            "workspai-rwal-{label}-{}-{nonce}",
            std::process::id()
        ))
    }

    #[test]
    fn checkpoint_reset_clears_records_for_durable_authority_handoff() {
        let dir = test_dir("checkpoint");
        fs::create_dir_all(&dir).expect("dir");
        let mut wal = SessionPartitionWal::open(&dir).expect("open");
        wal.append_record(11, b"PM2\0one").expect("append");
        wal.append_record(11, b"PM2\0two").expect("append");
        wal.sync_build_boundary().expect("sync");
        assert_eq!(wal.record_count(), 2);
        wal.checkpoint_reset().expect("checkpoint");
        assert_eq!(wal.record_count(), 0);
        assert_eq!(wal.byte_len(), HEADER_BYTES);
        wal.append_record(11, b"PM2\0three").expect("append after");
        assert_eq!(wal.record_count(), 1);
        drop(wal);
        let reopened = SessionPartitionWal::open(&dir).expect("reopen");
        assert_eq!(reopened.record_count(), 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn open_discards_leftover_checkpoint_staging_and_keeps_prior_wal() {
        let dir = test_dir("staging-leftover");
        fs::create_dir_all(&dir).expect("dir");
        let mut wal = SessionPartitionWal::open(&dir).expect("open");
        wal.append_record(11, b"PM2\0keep").expect("append");
        wal.sync_build_boundary().expect("sync");
        let prior_bytes = wal.byte_len();
        drop(wal);
        let path = SessionPartitionWal::path_in(&dir);
        let staging = path.with_extension("rwal.next");
        fs::write(
            &staging,
            [MAGIC.as_slice(), &VERSION.to_le_bytes()[..]].concat(),
        )
        .expect("stage");
        let reopened = SessionPartitionWal::open(&dir).expect("reopen");
        assert_eq!(reopened.record_count(), 1);
        assert_eq!(reopened.byte_len(), prior_bytes);
        assert!(!staging.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn open_accepts_header_only_wal_after_completed_rename() {
        let dir = test_dir("after-rename");
        fs::create_dir_all(&dir).expect("dir");
        let mut wal = SessionPartitionWal::open(&dir).expect("open");
        wal.append_record(11, b"PM2\0one").expect("append");
        wal.sync_build_boundary().expect("sync");
        wal.checkpoint_reset().expect("checkpoint");
        drop(wal);
        let reopened = SessionPartitionWal::open(&dir).expect("reopen");
        assert_eq!(reopened.record_count(), 0);
        assert_eq!(reopened.byte_len(), HEADER_BYTES);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn round_trips_chained_records() {
        let dir = test_dir("round-trip");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("dir");
        let mut wal = SessionPartitionWal::open(&dir).expect("open");
        wal.begin_build();
        wal.append_record(11, b"PM2\0one").expect("append");
        wal.append_record(11, b"PM2\0two").expect("append");
        wal.sync_build_boundary().expect("sync");
        let _metrics = wal.take_build_metrics();
        drop(wal);
        let reopened = SessionPartitionWal::open(&dir).expect("reopen");
        assert_eq!(reopened.sequence, 2);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_a_corrupt_complete_record() {
        let dir = test_dir("corrupt");
        fs::create_dir_all(&dir).expect("dir");
        let mut wal = SessionPartitionWal::open(&dir).expect("open");
        wal.append_record(11, b"PM2\0one").expect("append");
        wal.sync_build_boundary().expect("sync");
        drop(wal);
        let path = SessionPartitionWal::path_in(&dir);
        let mut bytes = fs::read(&path).expect("read");
        bytes[HEADER_BYTES as usize + 12] ^= 0xff;
        fs::write(&path, bytes).expect("corrupt");
        assert!(SessionPartitionWal::open(&dir).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn truncates_an_incomplete_tail_to_the_last_valid_record() {
        let dir = test_dir("partial-tail");
        fs::create_dir_all(&dir).expect("dir");
        let mut wal = SessionPartitionWal::open(&dir).expect("open");
        wal.append_record(11, b"PM2\0one").expect("append");
        wal.sync_build_boundary().expect("sync");
        let valid_len = wal.bytes;
        drop(wal);
        let path = SessionPartitionWal::path_in(&dir);
        let mut file = OpenOptions::new().append(true).open(&path).expect("tail");
        file.write_all(&[1, 2, 3, 4, 5]).expect("partial");
        drop(file);
        let reopened = SessionPartitionWal::open(&dir).expect("recover");
        assert_eq!(reopened.sequence, 1);
        assert_eq!(fs::metadata(path).expect("metadata").len(), valid_len);
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn creates_a_private_wal_file() {
        use std::os::unix::fs::PermissionsExt;

        let dir = test_dir("mode");
        fs::create_dir_all(&dir).expect("dir");
        let wal = SessionPartitionWal::open(&dir).expect("open");
        let mode = fs::metadata(SessionPartitionWal::path_in(&dir))
            .expect("metadata")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);
        drop(wal);
        let _ = fs::remove_dir_all(&dir);
    }
}
