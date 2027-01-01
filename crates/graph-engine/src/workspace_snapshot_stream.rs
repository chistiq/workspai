//! Native snapshot decoding with bounded records, canonical spools, and framed
//! values. The host never receives a whole-file JSON string.
use crate::sha256::{hex32, Sha256};
use crate::workspace_snapshot_hash::{canonical_fragment_bytes, compare_keys};
use serde::de::{DeserializeSeed, Error as _, MapAccess, SeqAccess, Visitor};
use serde::Deserialize;
use serde_json::value::RawValue;
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::time::{SystemTime, UNIX_EPOCH};

pub const MAX_STREAM_SNAPSHOT_BYTES: u64 = 8 * 1024 * 1024 * 1024;
const MAX_RECORD_BYTES: u64 = 24 * 1024 * 1024;
const MAX_FIELDS: usize = 1024;
const MAX_ROWS: usize = 2_000_000;
const MAX_VALUES: usize = 100_000_000;
#[derive(Debug, PartialEq, Eq)]
pub enum SnapshotStreamError {
    Input,
    Limit,
    Io,
}

struct Budget {
    total: u64,
    remaining: u64,
    exceeded: bool,
}
struct Limited<R> {
    input: R,
    budget: Rc<RefCell<Budget>>,
}
impl<R: Read> Read for Limited<R> {
    fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
        if bytes.is_empty() {
            return Ok(0);
        }
        let mut budget = self.budget.borrow_mut();
        let allowed = budget
            .remaining
            .min(MAX_STREAM_SNAPSHOT_BYTES.saturating_sub(budget.total))
            .min(bytes.len() as u64) as usize;
        if allowed == 0 {
            budget.exceeded = true;
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "snapshot budget",
            ));
        }
        let count = self.input.read(&mut bytes[..allowed])?;
        budget.remaining -= count as u64;
        budget.total += count as u64;
        Ok(count)
    }
}

struct Spools(PathBuf);
impl Spools {
    fn new(parent: &Path) -> Result<Self, SnapshotStreamError> {
        if !fs::symlink_metadata(parent)
            .map_err(|_| SnapshotStreamError::Io)?
            .is_dir()
        {
            return Err(SnapshotStreamError::Io);
        }
        let clock = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| SnapshotStreamError::Io)?
            .as_nanos();
        for attempt in 0..4 {
            let path = parent.join(format!("snapshot-{}-{clock}-{attempt}", std::process::id()));
            let mut builder = fs::DirBuilder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            match builder.create(&path) {
                Ok(()) => return Ok(Self(path)),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(_) => return Err(SnapshotStreamError::Io),
            }
        }
        Err(SnapshotStreamError::Io)
    }
}
impl Drop for Spools {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct State<W> {
    output: W,
    spools: Spools,
    fields: BTreeMap<String, PathBuf>,
    budget: Rc<RefCell<Budget>>,
    field_count: usize,
    key_bytes: usize,
    row_count: usize,
    values: usize,
    failure: Option<SnapshotStreamError>,
}
impl<W: Write> State<W> {
    fn reset_record(&self) {
        self.budget.borrow_mut().remaining = MAX_RECORD_BYTES;
    }
    fn reject<E: serde::de::Error>(&mut self, error: SnapshotStreamError) -> E {
        self.failure = Some(error);
        E::custom("snapshot record rejected")
    }
    fn canonical(
        &mut self,
        raw: &RawValue,
        depth: usize,
        spool: &mut impl Write,
    ) -> Result<(), SnapshotStreamError> {
        let (bytes, values) = canonical_fragment_bytes(raw.get().as_bytes(), depth)
            .map_err(|_| SnapshotStreamError::Limit)?;
        self.values = self
            .values
            .checked_add(values)
            .filter(|&n| n <= MAX_VALUES)
            .ok_or(SnapshotStreamError::Limit)?;
        spool.write_all(&bytes).map_err(|_| SnapshotStreamError::Io)
    }
    fn raw_frame(
        &mut self,
        field: usize,
        key: Option<&str>,
        index: Option<usize>,
        raw: &RawValue,
    ) -> Result<(), SnapshotStreamError> {
        if let Some(key) = key {
            write!(
                self.output,
                "{{\"kind\":\"value\",\"field\":{field},\"key\":{},\"value\":",
                serde_json::to_string(key).map_err(|_| SnapshotStreamError::Input)?
            )
            .map_err(|_| SnapshotStreamError::Io)?;
        } else {
            write!(
                self.output,
                "{{\"kind\":\"row\",\"field\":{field},\"index\":{},\"value\":",
                index.ok_or(SnapshotStreamError::Input)?
            )
            .map_err(|_| SnapshotStreamError::Io)?;
        }
        // Preserve original JSON number and string tokens (including -0 and
        // lone surrogate escapes), while making pretty input one wire line.
        let mut compact = Vec::with_capacity(raw.get().len());
        let (mut quoted, mut escaped) = (false, false);
        for byte in raw.get().bytes() {
            if quoted {
                compact.push(byte);
                if escaped {
                    escaped = false;
                } else if byte == b'\\' {
                    escaped = true;
                } else if byte == b'"' {
                    quoted = false;
                }
            } else if byte == b'"' {
                quoted = true;
                compact.push(byte);
            } else if !byte.is_ascii_whitespace() {
                compact.push(byte);
            }
        }
        self.output
            .write_all(&compact)
            .and_then(|_| self.output.write_all(b"}\n"))
            .map_err(|_| SnapshotStreamError::Io)
    }
    fn digest(&self) -> Result<(String, u64), SnapshotStreamError> {
        let mut fields: Vec<_> = self
            .fields
            .iter()
            .filter(|(key, _)| key.as_str() != "integrity")
            .collect();
        fields.sort_by(|(a, _), (b, _)| compare_keys(a, b));
        let mut hash = Sha256::new();
        hash.update(b"{");
        let mut bytes = 2u64;
        let mut buffer = [0u8; 65536];
        for (index, (key, path)) in fields.into_iter().enumerate() {
            if index > 0 {
                hash.update(b",");
                bytes += 1;
            }
            let key = serde_json::to_vec(key).map_err(|_| SnapshotStreamError::Input)?;
            hash.update(&key);
            hash.update(b":");
            bytes += key.len() as u64 + 1;
            let mut file = File::open(path).map_err(|_| SnapshotStreamError::Io)?;
            loop {
                let count = file
                    .read(&mut buffer)
                    .map_err(|_| SnapshotStreamError::Io)?;
                if count == 0 {
                    break;
                }
                hash.update(&buffer[..count]);
                bytes += count as u64;
            }
        }
        hash.update(b"}");
        Ok((hex32(&hash.finish()), bytes))
    }
}

struct Root<'a, W>(&'a mut State<W>);
impl<'de, W: Write> DeserializeSeed<'de> for Root<'_, W> {
    type Value = ();
    fn deserialize<D: serde::Deserializer<'de>>(self, deserializer: D) -> Result<(), D::Error> {
        deserializer.deserialize_map(self)
    }
}
impl<'de, W: Write> Visitor<'de> for Root<'_, W> {
    type Value = ();
    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a workspace snapshot object")
    }
    fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<(), M::Error> {
        let state = self.0;
        loop {
            state.reset_record();
            let Some(key) = map.next_key::<String>()? else {
                break;
            };
            state.field_count += 1;
            state.key_bytes += key.len();
            if state.field_count > MAX_FIELDS
                || key.len() > 65536
                || state.key_bytes > 8 * 1024 * 1024
            {
                return Err(state.reject(SnapshotStreamError::Limit));
            }
            let field = state.field_count - 1;
            let path = state.spools.0.join(format!("field-{field}.json"));
            let file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
                .map_err(|_| state.reject::<M::Error>(SnapshotStreamError::Io))?;
            let mut spool = BufWriter::new(file);
            state.reset_record();
            if matches!(
                key.as_str(),
                "entities" | "relations" | "proofs" | "providers" | "diagnostics"
            ) {
                writeln!(
                    state.output,
                    "{{\"kind\":\"array\",\"field\":{field},\"key\":{}}}",
                    serde_json::to_string(&key).map_err(M::Error::custom)?
                )
                .map_err(|_| state.reject::<M::Error>(SnapshotStreamError::Io))?;
                map.next_value_seed(Rows {
                    state,
                    spool: &mut spool,
                    field,
                })?;
            } else {
                let raw = map.next_value::<Box<RawValue>>()?;
                state
                    .canonical(&raw, 1, &mut spool)
                    .map_err(|error| state.reject::<M::Error>(error))?;
                state
                    .raw_frame(field, Some(&key), None, &raw)
                    .map_err(|error| state.reject::<M::Error>(error))?;
            }
            spool
                .flush()
                .map_err(|_| state.reject::<M::Error>(SnapshotStreamError::Io))?;
            // JSON.parse keeps the last value for a duplicate root key.
            state.fields.insert(key, path);
        }
        Ok(())
    }
}
struct Rows<'a, W> {
    state: &'a mut State<W>,
    spool: &'a mut BufWriter<File>,
    field: usize,
}
impl<'de, W: Write> DeserializeSeed<'de> for Rows<'_, W> {
    type Value = ();
    fn deserialize<D: serde::Deserializer<'de>>(self, deserializer: D) -> Result<(), D::Error> {
        deserializer.deserialize_seq(self)
    }
}
impl<'de, W: Write> Visitor<'de> for Rows<'_, W> {
    type Value = ();
    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a workspace record array")
    }
    fn visit_seq<S: SeqAccess<'de>>(self, mut seq: S) -> Result<(), S::Error> {
        let state = self.state;
        self.spool
            .write_all(b"[")
            .map_err(|_| state.reject::<S::Error>(SnapshotStreamError::Io))?;
        let mut index = 0;
        loop {
            state.reset_record();
            let Some(raw) = seq.next_element::<Box<RawValue>>()? else {
                break;
            };
            state.row_count += 1;
            if state.row_count > MAX_ROWS {
                return Err(state.reject(SnapshotStreamError::Limit));
            }
            if index > 0 {
                self.spool
                    .write_all(b",")
                    .map_err(|_| state.reject::<S::Error>(SnapshotStreamError::Io))?;
            }
            state
                .canonical(&raw, 2, self.spool)
                .map_err(|error| state.reject::<S::Error>(error))?;
            state
                .raw_frame(self.field, None, Some(index), &raw)
                .map_err(|error| state.reject::<S::Error>(error))?;
            index += 1;
        }
        self.spool
            .write_all(b"]")
            .map_err(|_| state.reject::<S::Error>(SnapshotStreamError::Io))?;
        writeln!(
            state.output,
            "{{\"kind\":\"end\",\"field\":{},\"count\":{index}}}",
            self.field
        )
        .map_err(|_| state.reject::<S::Error>(SnapshotStreamError::Io))?;
        Ok(())
    }
}

pub fn serve_snapshot_json_stream(
    input: impl Read,
    output: impl Write,
    parent: &Path,
) -> Result<(), SnapshotStreamError> {
    let spools = Spools::new(parent)?;
    let budget = Rc::new(RefCell::new(Budget {
        total: 0,
        remaining: MAX_RECORD_BYTES,
        exceeded: false,
    }));
    let input = Limited {
        input: BufReader::new(input),
        budget: budget.clone(),
    };
    let mut state = State {
        output,
        spools,
        fields: BTreeMap::new(),
        budget: budget.clone(),
        field_count: 0,
        key_bytes: 0,
        row_count: 0,
        values: 0,
        failure: None,
    };
    state
        .output
        .write_all(b"{\"kind\":\"begin\",\"protocol\":\"workspai.graph.snapshot-stream.v1\"}\n")
        .map_err(|_| SnapshotStreamError::Io)?;
    let mut deserializer = serde_json::Deserializer::from_reader(input);
    if let Err(error) = Root(&mut state)
        .deserialize(&mut deserializer)
        .and_then(|_| deserializer.end())
    {
        return Err(state.failure.unwrap_or_else(|| {
            if budget.borrow().exceeded {
                SnapshotStreamError::Limit
            } else if error.is_io() {
                SnapshotStreamError::Io
            } else {
                SnapshotStreamError::Input
            }
        }));
    }
    let (digest, canonical_bytes) = state.digest()?;
    writeln!(state.output,"{{\"kind\":\"complete\",\"bodyDigest\":\"{digest}\",\"inputBytes\":{},\"canonicalBytes\":{canonical_bytes},\"fields\":{},\"rows\":{}}}",budget.borrow().total,state.field_count,state.row_count).map_err(|_| SnapshotStreamError::Io)?;
    state.output.flush().map_err(|_| SnapshotStreamError::Io)
}
