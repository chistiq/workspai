//! Paged queries over a published WGP1 snapshot.
//!
//! The query process owns the packed bytes. Each response is one bounded page.
//! A page that cannot hold the next complete record returns `response-limit`
//! instead of omitting that record.

use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{self, Read, Write};
use std::path::Path;
use std::sync::OnceLock;
use std::time::{Duration, Instant, SystemTime};

use crate::sha256::{hex32, Sha256};
use serde_json::{json, Value};

const NONE: u32 = 0xffff_ffff;
const MAX_FRAME: u32 = 16 * 1024 * 1024;
const MAX_PAGE: u32 = 4096;
const MAX_RESPONSE_BYTES: u32 = 1024 * 1024;

const KIND_OPEN: u8 = 1;
const KIND_QUERY: u8 = 2;
const KIND_CLOSE: u8 = 3;

const CODE_OK: u32 = 0;
const CODE_IO: u32 = 1;
const CODE_PROTOCOL: u32 = 2;
const CODE_UNSUPPORTED: u32 = 3;
const CODE_CURSOR: u32 = 4;
const CODE_MISMATCH: u32 = 5;
const CODE_STALE: u32 = 6;
const CODE_LIMIT: u32 = 7;
const CODE_NOT_OPEN: u32 = 8;
const CODE_CLOSED: u32 = 9;
const CODE_CANCELLED: u32 = 10;

struct EdgeHead {
    at: usize,
    from: u32,
    to: u32,
    relation: u32,
}

/// Query-relevant fields decoded once on the first query against an immutable
/// packed snapshot.
/// String-table references keep this index compact; the edge id remains a
/// validated slice into the mapped snapshot bytes.
#[derive(Clone, Copy)]
struct QueryNodeHead {
    id: u32,
    kind: u32,
    scope: u32,
}

#[derive(Clone, Copy)]
struct QueryEdgeHead {
    id_at: u32,
    id_len: u32,
    relation: u32,
    semantics: u32,
    from: u32,
    to: u32,
    state: u8,
    confidence: f64,
    fact_ids_at: u32,
    fact_id_count: u32,
    evidence_ids_at: u32,
    evidence_id_count: u32,
    proof: u8,
    freshness: u32,
}

struct QuerySnapshotIndex {
    nodes: Vec<QueryNodeHead>,
    edges: Vec<QueryEdgeHead>,
    topology: crate::query_traversal::QueryTopologyIndex,
}

struct PackedGraph {
    bytes: SnapshotBytes,
    strings: Option<SnapshotBytes>,
    nodes: Option<SnapshotBytes>,
    edge_bytes: Option<SnapshotBytes>,
    unresolved_bytes: Option<SnapshotBytes>,
    decision_bytes: Option<SnapshotBytes>,
    adjacency: Option<SnapshotBytes>,
    adjacency_offsets: Vec<u64>,
    string_offsets: Vec<u32>,
    node_offsets: Vec<u32>,
    edges: Vec<EdgeHead>,
    query_index: OnceLock<QuerySnapshotIndex>,
    unresolved_offsets: Vec<u32>,
    decision_offsets: Vec<u32>,
    indexed: bool,
    digest: String,
}

struct PackedQueryRecords<'a> {
    graph: &'a PackedGraph,
    index: &'a QuerySnapshotIndex,
}

impl crate::query_traversal::QueryRecordSource for PackedQueryRecords<'_> {
    fn node_count(&self) -> usize {
        self.index.nodes.len()
    }

    fn edge_count(&self) -> usize {
        self.index.edges.len()
    }

    fn node(&self, index: usize) -> Result<crate::query_traversal::QueryNode<'_>, ()> {
        self.graph.query_node(self.index, index)
    }

    fn edge(&self, index: usize) -> Result<crate::query_traversal::QueryEdge<'_>, ()> {
        self.graph.query_edge(self.index, index)
    }

    fn visit_edge_fact_ids(
        &self,
        index: usize,
        visitor: &mut dyn FnMut(&str) -> Result<(), ()>,
    ) -> Result<(), ()> {
        self.graph
            .visit_query_edge_fact_ids(self.index, index, visitor)
    }

    fn visit_edge_evidence_ids(
        &self,
        index: usize,
        visitor: &mut dyn FnMut(usize, &str) -> Result<(), ()>,
    ) -> Result<(), ()> {
        self.graph
            .visit_query_edge_evidence_ids(self.index, index, visitor)
    }
}

struct Cursor {
    ptr: *const u8,
    len: usize,
    at: usize,
}

impl Cursor {
    fn new(bytes: &[u8], at: usize) -> Self {
        Self {
            ptr: bytes.as_ptr(),
            len: bytes.len(),
            at,
        }
    }

    fn bytes(&self) -> &[u8] {
        if self.len == 0 || self.ptr.is_null() {
            return &[];
        }
        unsafe { std::slice::from_raw_parts(self.ptr, self.len) }
    }

    fn rest(&self) -> usize {
        self.len.saturating_sub(self.at)
    }

    fn u32(&mut self) -> Result<u32, ()> {
        if self.rest() < 4 {
            return Err(());
        }
        let value = {
            let bytes = self.bytes();
            u32::from_le_bytes(bytes[self.at..self.at + 4].try_into().unwrap())
        };
        self.at += 4;
        Ok(value)
    }

    fn u8(&mut self) -> Result<u8, ()> {
        let value = {
            let bytes = self.bytes();
            *bytes.get(self.at).ok_or(())?
        };
        self.at += 1;
        Ok(value)
    }

    fn f64(&mut self) -> Result<f64, ()> {
        if self.rest() < 8 {
            return Err(());
        }
        let value = {
            let bytes = self.bytes();
            f64::from_le_bytes(bytes[self.at..self.at + 8].try_into().unwrap())
        };
        self.at += 8;
        Ok(value)
    }

    fn raw(&mut self, length: usize) -> Result<&[u8], ()> {
        if self.rest() < length {
            return Err(());
        }
        let start = self.at;
        self.at += length;
        let bytes = self.bytes();
        Ok(&bytes[start..start + length])
    }

    fn text(&mut self) -> Result<String, ()> {
        let length = self.u32()? as usize;
        let bytes = self.raw(length)?;
        String::from_utf8(bytes.to_vec()).map_err(|_| ())
    }

    fn skip_text(&mut self) -> Result<(), ()> {
        let length = self.u32()? as usize;
        self.raw(length).map(|_| ())
    }

    fn skip_u32_list(&mut self) -> Result<(), ()> {
        let count = self.u32()? as usize;
        self.raw(count.saturating_mul(4)).map(|_| ())
    }

    fn skip_string_list(&mut self) -> Result<(), ()> {
        let count = self.u32()?;
        for _ in 0..count {
            let length = self.u32()? as usize;
            self.raw(length)?;
        }
        Ok(())
    }

    fn skip_evidence(&mut self) -> Result<(), ()> {
        let count = self.u32()?;
        for _ in 0..count {
            self.raw(24)?;
        }
        Ok(())
    }

    fn skip_edge_tail(&mut self) -> Result<(), ()> {
        self.u8()?;
        self.f64()?;
        self.skip_u32_list()?;
        self.skip_u32_list()?;
        self.skip_u32_list()?;
        self.u8()?;
        let explanation = self.u32()? as usize;
        self.raw(explanation)?;
        let proof = self.u32()? as usize;
        self.raw(proof)?;
        self.skip_string_list()?;
        self.skip_evidence()?;
        let groups = self.u32()?;
        for _ in 0..groups {
            self.u32()?;
            self.skip_evidence()?;
        }
        self.u32()?;
        self.u32()?;
        let digest = self.u32()? as usize;
        self.raw(digest)?;
        self.u32()?;
        self.u32()?;
        self.u32()?;
        Ok(())
    }
}

enum SnapshotBytes {
    Owned(Vec<u8>),
    #[cfg_attr(not(unix), allow(dead_code))]
    Mapped(MappedFile),
}

impl SnapshotBytes {
    fn as_slice(&self) -> &[u8] {
        match self {
            Self::Owned(bytes) => bytes,
            Self::Mapped(mapped) => mapped.as_slice(),
        }
    }
}

struct MappedFile {
    ptr: *mut u8,
    len: usize,
}

impl MappedFile {
    fn as_slice(&self) -> &[u8] {
        if self.len == 0 || self.ptr.is_null() {
            return &[];
        }
        unsafe { std::slice::from_raw_parts(self.ptr, self.len) }
    }
}

impl Drop for MappedFile {
    fn drop(&mut self) {
        if self.len > 0 && !self.ptr.is_null() {
            unsafe {
                munmap(self.ptr, self.len);
            }
        }
    }
}

unsafe impl Send for MappedFile {}

#[cfg(unix)]
const PROT_READ: i32 = 1;
#[cfg(unix)]
const MAP_PRIVATE: i32 = 2;

#[cfg(unix)]
extern "C" {
    fn mmap(addr: *mut u8, len: usize, prot: i32, flags: i32, fd: i32, offset: i64) -> *mut u8;
    fn munmap(addr: *mut u8, len: usize) -> i32;
}

#[cfg(not(unix))]
unsafe fn munmap(_addr: *mut u8, _len: usize) -> i32 {
    0
}

fn map_snapshot(path: &str) -> Result<SnapshotBytes, ()> {
    #[cfg(unix)]
    {
        use std::os::unix::io::AsRawFd;
        let file = std::fs::File::open(path).map_err(|_| ())?;
        let len = usize::try_from(file.metadata().map_err(|_| ())?.len()).map_err(|_| ())?;
        if len == 0 {
            return Ok(SnapshotBytes::Owned(Vec::new()));
        }
        let ptr = unsafe {
            mmap(
                std::ptr::null_mut(),
                len,
                PROT_READ,
                MAP_PRIVATE,
                file.as_raw_fd(),
                0,
            )
        };
        if ptr == usize::MAX as *mut u8 {
            return Err(());
        }
        Ok(SnapshotBytes::Mapped(MappedFile { ptr, len }))
    }
    #[cfg(not(unix))]
    {
        Ok(SnapshotBytes::Owned(std::fs::read(path).map_err(|_| ())?))
    }
}

fn stream_digest(path: &std::path::Path) -> Result<String, ()> {
    let mut file = std::fs::File::open(path).map_err(|_| ())?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 65536];
    loop {
        let read = std::io::Read::read(&mut file, &mut buffer).map_err(|_| ())?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hex32(&hasher.finish()))
}

struct IndexView {
    count: u32,
    extra_at: usize,
    extra_len: usize,
    offsets_at: usize,
    record_base: usize,
}

fn index_view(bytes: &[u8]) -> Result<IndexView, ()> {
    if bytes.len() < 12 || &bytes[..4] != b"WIX1" {
        return Err(());
    }
    let count = u32::from_le_bytes(bytes[4..8].try_into().unwrap());
    let extra_len = u32::from_le_bytes(bytes[8..12].try_into().unwrap()) as usize;
    let extra_at = 12usize;
    let offsets_at = extra_at.saturating_add(extra_len);
    let record_base = offsets_at.saturating_add(count as usize * 4);
    if record_base > bytes.len() {
        return Err(());
    }
    if count > 0 {
        let last_at = offsets_at + (count as usize - 1) * 4;
        if last_at + 4 > bytes.len() {
            return Err(());
        }
        let relative = u32::from_le_bytes(bytes[last_at..last_at + 4].try_into().unwrap()) as usize;
        if record_base.saturating_add(relative) >= bytes.len() {
            return Err(());
        }
    }
    Ok(IndexView {
        count,
        extra_at,
        extra_len,
        offsets_at,
        record_base,
    })
}

fn indexed_at(bytes: &[u8], index: u32) -> Result<usize, ()> {
    let view = index_view(bytes)?;
    if index >= view.count {
        return Err(());
    }
    let at = view.offsets_at + index as usize * 4;
    let relative = u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap()) as usize;
    Ok(view.record_base + relative)
}

fn fnv32(bytes: &[u8]) -> u32 {
    let mut hash = 2_166_136_261u32;
    for byte in bytes {
        hash ^= u32::from(*byte);
        hash = hash.wrapping_mul(16_777_619);
    }
    hash
}

fn digest_bytes(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex32(&hasher.finish())
}

fn open_packed(bytes: SnapshotBytes) -> Result<PackedGraph, ()> {
    let digest = digest_bytes(bytes.as_slice());
    let mut cursor = Cursor::new(bytes.as_slice(), 0);
    if cursor.raw(4)? != b"WGP1" || cursor.u32()? != 1 {
        return Err(());
    }
    let string_count = cursor.u32()? as usize;
    let mut string_offsets = Vec::with_capacity(string_count);
    for _ in 0..string_count {
        let at = cursor.at;
        let length = cursor.u32()? as usize;
        let text = cursor.raw(length)?;
        if std::str::from_utf8(text).is_err() {
            return Err(());
        }
        string_offsets.push(u32::try_from(at).map_err(|_| ())?);
    }
    let node_count = cursor.u32()? as usize;
    let mut node_offsets = Vec::with_capacity(node_count);
    for _ in 0..node_count {
        let at = cursor.at;
        cursor.raw(16)?;
        let alias_count = cursor.u32()? as usize;
        cursor.raw(alias_count.saturating_mul(8))?;
        node_offsets.push(u32::try_from(at).map_err(|_| ())?);
    }
    let edge_count = cursor.u32()? as usize;
    let mut edges = Vec::with_capacity(edge_count);
    for _ in 0..edge_count {
        let at = cursor.at;
        let id_len = cursor.u32()? as usize;
        cursor.raw(id_len)?;
        let relation = cursor.u32()?;
        let _semantics = cursor.u32()?;
        let from = cursor.u32()?;
        let to = cursor.u32()?;
        cursor.skip_edge_tail()?;
        edges.push(EdgeHead {
            at,
            from,
            to,
            relation,
        });
    }
    let unresolved_count = cursor.u32()? as usize;
    let mut unresolved_offsets = Vec::with_capacity(unresolved_count);
    for _ in 0..unresolved_count {
        let at = cursor.at;
        let id = cursor.u32()? as usize;
        cursor.raw(id)?;
        cursor.skip_string_list()?;
        unresolved_offsets.push(u32::try_from(at).map_err(|_| ())?);
    }
    let decision_count = cursor.u32()? as usize;
    let mut decision_offsets = Vec::with_capacity(decision_count);
    for _ in 0..decision_count {
        let at = cursor.at;
        let key = cursor.u32()? as usize;
        cursor.raw(key)?;
        cursor.u8()?;
        cursor.u8()?;
        cursor.skip_u32_list()?;
        let code = cursor.u32()? as usize;
        cursor.raw(code)?;
        cursor.skip_string_list()?;
        decision_offsets.push(u32::try_from(at).map_err(|_| ())?);
    }
    if cursor.at != bytes.as_slice().len() {
        return Err(());
    }
    let graph = PackedGraph {
        bytes,
        strings: None,
        nodes: None,
        edge_bytes: None,
        unresolved_bytes: None,
        decision_bytes: None,
        adjacency: None,
        adjacency_offsets: Vec::new(),
        string_offsets,
        node_offsets,
        edges,
        query_index: OnceLock::new(),
        unresolved_offsets,
        decision_offsets,
        indexed: false,
        digest,
    };
    Ok(graph)
}

fn region<'a>(fallback: &'a SnapshotBytes, part: Option<&'a SnapshotBytes>) -> &'a [u8] {
    part.unwrap_or(fallback).as_slice()
}

fn segment_path(snapshot: &str, digest: &str) -> Option<std::path::PathBuf> {
    let path = Path::new(snapshot);
    let direct = path.parent()?.join("segments").join(digest);
    if direct.is_file() {
        return Some(direct);
    }
    let shared = path.parent()?.parent()?.join("segments").join(digest);
    if shared.is_file() {
        return Some(shared);
    }
    None
}

fn take_part(parts: &mut Vec<(u8, SnapshotBytes)>, kind: u8) -> Result<SnapshotBytes, ()> {
    let index = parts.iter().position(|(id, _)| *id == kind).ok_or(())?;
    Ok(parts.swap_remove(index).1)
}

fn open_segmented(path: &str, manifest: SnapshotBytes) -> Result<PackedGraph, ()> {
    let bytes = manifest.as_slice();
    if bytes.len() < 12 || &bytes[..4] != b"WGP2" {
        return Err(());
    }
    let version = u32::from_le_bytes(bytes[4..8].try_into().unwrap());
    let count = u32::from_le_bytes(bytes[8..12].try_into().unwrap()) as usize;
    if version != 1 || count != 6 || bytes.len() != 12 + count * 41 {
        return Err(());
    }
    let digest = digest_bytes(bytes);
    let mut parts = Vec::new();
    for index in 0..count {
        let at = 12 + index * 41;
        let kind = bytes[at];
        let len = u64::from_le_bytes(bytes[at + 1..at + 9].try_into().unwrap());
        let expected: [u8; 32] = bytes[at + 9..at + 41].try_into().unwrap();
        let name = hex32(&expected);
        let file = segment_path(path, &name).ok_or(())?;
        if stream_digest(&file).map_err(|_| ())? != name {
            return Err(());
        }
        let mapped = map_snapshot(file.to_str().ok_or(())?).map_err(|_| ())?;
        if mapped.as_slice().len() as u64 != len {
            return Err(());
        }
        parts.push((kind, mapped));
    }
    let strings = take_part(&mut parts, 1)?;
    let nodes = take_part(&mut parts, 2)?;
    let edge_bytes = take_part(&mut parts, 3)?;
    let adjacency = take_part(&mut parts, 4)?;
    let unresolved_bytes = take_part(&mut parts, 5)?;
    let decision_bytes = take_part(&mut parts, 6)?;
    let indexed = strings.as_slice().starts_with(b"WIX1");
    if indexed {
        index_view(strings.as_slice())?;
        index_view(nodes.as_slice())?;
        index_view(edge_bytes.as_slice())?;
        index_view(unresolved_bytes.as_slice())?;
        index_view(decision_bytes.as_slice())?;
        if adjacency.as_slice().len() < 4 {
            return Err(());
        }
    }
    let string_offsets = if indexed {
        Vec::new()
    } else {
        record_offsets(strings.as_slice(), true)?
    };
    let node_offsets = if indexed {
        Vec::new()
    } else {
        node_record_offsets(nodes.as_slice())?
    };
    let edges = if indexed {
        Vec::new()
    } else {
        edge_heads(edge_bytes.as_slice())?
    };
    let unresolved_offsets = if indexed {
        Vec::new()
    } else {
        tail_offsets(unresolved_bytes.as_slice(), true)?
    };
    let decision_offsets = if indexed {
        Vec::new()
    } else {
        tail_offsets(decision_bytes.as_slice(), false)?
    };
    let adjacency_offsets = if indexed {
        Vec::new()
    } else {
        adjacency_table(adjacency.as_slice())?
    };
    let graph = PackedGraph {
        bytes: manifest,
        strings: Some(strings),
        nodes: Some(nodes),
        edge_bytes: Some(edge_bytes),
        unresolved_bytes: Some(unresolved_bytes),
        decision_bytes: Some(decision_bytes),
        adjacency: Some(adjacency),
        adjacency_offsets,
        string_offsets,
        node_offsets,
        edges,
        query_index: OnceLock::new(),
        unresolved_offsets,
        decision_offsets,
        indexed,
        digest,
    };
    Ok(graph)
}

fn record_offsets(bytes: &[u8], _strings: bool) -> Result<Vec<u32>, ()> {
    let mut cursor = Cursor::new(bytes, 0);
    let count = cursor.u32()? as usize;
    let mut offsets = Vec::with_capacity(count);
    for _ in 0..count {
        let at = cursor.at;
        let length = cursor.u32()? as usize;
        let text = cursor.raw(length)?;
        if std::str::from_utf8(text).is_err() {
            return Err(());
        }
        offsets.push(u32::try_from(at).map_err(|_| ())?);
    }
    if cursor.at != bytes.len() {
        return Err(());
    }
    Ok(offsets)
}

fn node_record_offsets(bytes: &[u8]) -> Result<Vec<u32>, ()> {
    let mut cursor = Cursor::new(bytes, 0);
    let count = cursor.u32()? as usize;
    let mut offsets = Vec::with_capacity(count);
    for _ in 0..count {
        let at = cursor.at;
        cursor.raw(16)?;
        let alias_count = cursor.u32()? as usize;
        cursor.raw(alias_count.saturating_mul(8))?;
        offsets.push(u32::try_from(at).map_err(|_| ())?);
    }
    if cursor.at != bytes.len() {
        return Err(());
    }
    Ok(offsets)
}

fn edge_heads(bytes: &[u8]) -> Result<Vec<EdgeHead>, ()> {
    let mut cursor = Cursor::new(bytes, 0);
    let count = cursor.u32()? as usize;
    let mut edges = Vec::with_capacity(count);
    for _ in 0..count {
        let at = cursor.at;
        let id_len = cursor.u32()? as usize;
        cursor.raw(id_len)?;
        let relation = cursor.u32()?;
        let _semantics = cursor.u32()?;
        let from = cursor.u32()?;
        let to = cursor.u32()?;
        cursor.skip_edge_tail()?;
        edges.push(EdgeHead {
            at,
            from,
            to,
            relation,
        });
    }
    if cursor.at != bytes.len() {
        return Err(());
    }
    Ok(edges)
}

fn tail_offsets(bytes: &[u8], unresolved: bool) -> Result<Vec<u32>, ()> {
    let mut cursor = Cursor::new(bytes, 0);
    let count = cursor.u32()? as usize;
    let mut offsets = Vec::with_capacity(count);
    for _ in 0..count {
        let at = cursor.at;
        let length = cursor.u32()? as usize;
        cursor.raw(length)?;
        if unresolved {
            cursor.skip_string_list()?;
        } else {
            cursor.u8()?;
            cursor.u8()?;
            cursor.skip_u32_list()?;
            let code = cursor.u32()? as usize;
            cursor.raw(code)?;
            cursor.skip_string_list()?;
        }
        offsets.push(u32::try_from(at).map_err(|_| ())?);
    }
    if cursor.at != bytes.len() {
        return Err(());
    }
    Ok(offsets)
}

fn adjacency_table(bytes: &[u8]) -> Result<Vec<u64>, ()> {
    if bytes.len() < 4 {
        return Err(());
    }
    let count = u32::from_le_bytes(bytes[..4].try_into().unwrap()) as usize;
    if bytes.len() < 4 + count.saturating_mul(8) {
        return Err(());
    }
    let mut offsets = Vec::with_capacity(count);
    for index in 0..count {
        let at = 4 + index * 8;
        offsets.push(u64::from_le_bytes(bytes[at..at + 8].try_into().unwrap()));
    }
    Ok(offsets)
}

fn push_string(out: &mut String, value: &str) {
    out.push('"');
    for character in value.chars() {
        match character {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            control if (control as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", control as u32));
            }
            other => out.push(other),
        }
    }
    out.push('"');
}

fn json_value(value: &str) -> String {
    let trimmed = value.trim_start();
    let raw = trimmed.starts_with('{')
        || trimmed.starts_with('[')
        || trimmed.starts_with('"')
        || trimmed == "true"
        || trimmed == "false"
        || trimmed == "null"
        || trimmed.starts_with('-')
        || trimmed
            .chars()
            .next()
            .is_some_and(|character| character.is_ascii_digit());
    if raw {
        value.to_owned()
    } else {
        let mut out = String::new();
        push_string(&mut out, value);
        out
    }
}

fn alias_reason(value: &str) -> Result<&'static str, ()> {
    match value {
        "rename" => Ok("rename"),
        "move" => Ok("move"),
        "canonicalization" => Ok("canonicalization"),
        "provider-alias" => Ok("provider-alias"),
        _ => Err(()),
    }
}

impl PackedGraph {
    fn string(&self, id: u32) -> Result<&str, ()> {
        let bytes = region(&self.bytes, self.strings.as_ref());
        let start = if self.indexed {
            indexed_at(bytes, id)?
        } else {
            *self.string_offsets.get(id as usize).ok_or(())? as usize
        };
        if start.saturating_add(4) > bytes.len() {
            return Err(());
        }
        let length = u32::from_le_bytes(bytes[start..start + 4].try_into().unwrap()) as usize;
        let data = bytes.get(start + 4..start + 4 + length).ok_or(())?;
        std::str::from_utf8(data).map_err(|_| ())
    }

    fn find_string(&self, value: &str) -> Result<u32, ()> {
        if self.indexed {
            let bytes = region(&self.bytes, self.strings.as_ref());
            let view = index_view(bytes)?;
            if view.extra_len < 4 {
                return Err(());
            }
            let slots =
                u32::from_le_bytes(bytes[view.extra_at..view.extra_at + 4].try_into().unwrap())
                    as usize;
            if slots == 0 || view.extra_at + 4 + slots * 4 > view.offsets_at {
                return Err(());
            }
            let mut hash = fnv32(value.as_bytes()) as usize;
            for _ in 0..slots {
                let slot = hash % slots;
                let at = view.extra_at + 4 + slot * 4;
                let id = u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap());
                if id == u32::MAX {
                    return Err(());
                }
                if self.string(id)? == value {
                    return Ok(id);
                }
                hash = hash.wrapping_add(1);
            }
            return Err(());
        }
        for index in 0..self.string_offsets.len() {
            if self.string(index as u32)? == value {
                return Ok(index as u32);
            }
        }
        Err(())
    }

    fn node_json(&self, index: usize) -> Result<String, ()> {
        let bytes = region(&self.bytes, self.nodes.as_ref());
        let at = if self.indexed {
            indexed_at(bytes, index as u32)?
        } else {
            *self.node_offsets.get(index).ok_or(())? as usize
        };
        let mut cursor = Cursor::new(region(&self.bytes, self.nodes.as_ref()), at);
        let id = cursor.u32()?;
        let kind = cursor.u32()?;
        let scheme = cursor.u32()?;
        let scope = cursor.u32()?;
        let alias_count = cursor.u32()?;
        let mut aliases = Vec::with_capacity(alias_count as usize);
        for _ in 0..alias_count {
            aliases.push((cursor.u32()?, cursor.u32()?));
        }
        let mut out = String::new();
        out.push('{');
        out.push_str("\"id\":");
        push_string(&mut out, self.string(id)?);
        out.push_str(",\"identityScheme\":");
        out.push_str(&json_value(self.string(scheme)?));
        out.push_str(",\"kind\":");
        push_string(&mut out, self.string(kind)?);
        out.push_str(",\"scope\":");
        out.push_str(&json_value(self.string(scope)?));
        if !aliases.is_empty() {
            out.push_str(",\"aliases\":[");
            for (alias_index, (alias_id, reason)) in aliases.iter().enumerate() {
                if alias_index > 0 {
                    out.push(',');
                }
                out.push_str("{\"id\":");
                push_string(&mut out, self.string(*alias_id)?);
                out.push_str(",\"reason\":");
                push_string(&mut out, alias_reason(self.string(*reason)?)?);
                out.push('}');
            }
            out.push(']');
        }
        out.push('}');
        Ok(out)
    }

    fn query_node(
        &self,
        index: &QuerySnapshotIndex,
        row_index: usize,
    ) -> Result<crate::query_traversal::QueryNode<'_>, ()> {
        let row = index.nodes.get(row_index).ok_or(())?;
        Ok(crate::query_traversal::QueryNode {
            id: self.string(row.id)?,
            kind: self.string(row.kind)?,
            scope: crate::query_traversal::QueryScope::JsonText(self.string(row.scope)?),
        })
    }

    fn query_edge(
        &self,
        index: &QuerySnapshotIndex,
        row_index: usize,
    ) -> Result<crate::query_traversal::QueryEdge<'_>, ()> {
        let row = index.edges.get(row_index).ok_or(())?;
        let bytes = region(&self.bytes, self.edge_bytes.as_ref());
        let start = row.id_at as usize;
        let end = start.checked_add(row.id_len as usize).ok_or(())?;
        let id = std::str::from_utf8(bytes.get(start..end).ok_or(())?).map_err(|_| ())?;
        Ok(crate::query_traversal::QueryEdge {
            id,
            from: self.string(row.from)?,
            to: self.string(row.to)?,
            relation: self.string(row.relation)?,
            semantics: self.string(row.semantics)?,
            state: edge_state(row.state)?,
            proof: proof_state(row.proof)?,
            confidence: row.confidence,
            freshness: self.string(row.freshness)?,
            fact_ids: Vec::new(),
            evidence_ids: Vec::new(),
        })
    }

    fn visit_query_edge_fact_ids(
        &self,
        index: &QuerySnapshotIndex,
        row_index: usize,
        visitor: &mut dyn FnMut(&str) -> Result<(), ()>,
    ) -> Result<(), ()> {
        let row = index.edges.get(row_index).ok_or(())?;
        let bytes = region(&self.bytes, self.edge_bytes.as_ref());
        let start = row.fact_ids_at as usize;
        let byte_len = (row.fact_id_count as usize).checked_mul(4).ok_or(())?;
        let fact_bytes = bytes
            .get(start..start.checked_add(byte_len).ok_or(())?)
            .ok_or(())?;
        for encoded in fact_bytes.chunks_exact(4) {
            let id = u32::from_le_bytes(encoded.try_into().map_err(|_| ())?);
            visitor(self.string(id)?)?;
        }
        Ok(())
    }

    fn visit_query_edge_evidence_ids(
        &self,
        index: &QuerySnapshotIndex,
        row_index: usize,
        visitor: &mut dyn FnMut(usize, &str) -> Result<(), ()>,
    ) -> Result<(), ()> {
        let row = index.edges.get(row_index).ok_or(())?;
        let bytes = region(&self.bytes, self.edge_bytes.as_ref());
        let byte_len = (row.evidence_id_count as usize).checked_mul(24).ok_or(())?;
        let start = row.evidence_ids_at as usize;
        let evidence_bytes = bytes
            .get(start..start.checked_add(byte_len).ok_or(())?)
            .ok_or(())?;
        for (position, encoded) in evidence_bytes.chunks_exact(24).enumerate() {
            let id = u32::from_le_bytes(encoded[12..16].try_into().map_err(|_| ())?);
            visitor(position, self.string(id)?)?;
        }
        Ok(())
    }

    /// Decode only traversal fields once for this immutable snapshot. Packed
    /// bytes remain authoritative; compact row heads avoid rescanning proof,
    /// evidence and fact tails on every query page.
    fn build_query_index(&self) -> Result<QuerySnapshotIndex, ()> {
        let node_count = self.node_len();
        let edge_count = self.edge_len();
        if node_count > crate::query_traversal::MAX_NODES
            || edge_count > crate::query_traversal::MAX_EDGES
        {
            return Err(());
        }
        let node_bytes = region(&self.bytes, self.nodes.as_ref());
        let mut query_nodes = Vec::with_capacity(node_count);
        for index in 0..node_count {
            let at = if self.indexed {
                indexed_at(node_bytes, u32::try_from(index).map_err(|_| ())?)?
            } else {
                *self.node_offsets.get(index).ok_or(())? as usize
            };
            let expected_end = if index + 1 < node_count {
                if self.indexed {
                    Some(indexed_at(
                        node_bytes,
                        u32::try_from(index + 1).map_err(|_| ())?,
                    )?)
                } else {
                    Some(*self.node_offsets.get(index + 1).ok_or(())? as usize)
                }
            } else if self.indexed {
                Some(node_bytes.len())
            } else {
                // WGP1's node rows share a section with following records;
                // the WGP1 opener already checked the complete row layout.
                None
            };
            let mut cursor = Cursor::new(node_bytes, at);
            let id = cursor.u32()?;
            let kind = cursor.u32()?;
            cursor.u32()?; // identity scheme
            let scope = cursor.u32()?;
            let alias_count = cursor.u32()? as usize;
            cursor.raw(alias_count.checked_mul(8).ok_or(())?)?;
            self.string(id)?;
            self.string(kind)?;
            let scope_text = self.string(scope)?;
            let _: Value = serde_json::from_str(scope_text).map_err(|_| ())?;
            if expected_end.is_some_and(|end| cursor.at != end) {
                return Err(());
            }
            query_nodes.push(QueryNodeHead { id, kind, scope });
        }

        let edge_bytes = region(&self.bytes, self.edge_bytes.as_ref());
        let mut query_edges = Vec::with_capacity(edge_count);
        let mut seen_edge_ids = HashSet::with_capacity(edge_count);
        let mut duplicate_edges = false;
        for index in 0..edge_count {
            let (at, _, _, _) = self.edge_fields(index)?;
            let expected_end = if index + 1 < edge_count {
                if self.indexed {
                    Some(indexed_at(
                        edge_bytes,
                        u32::try_from(index + 1).map_err(|_| ())?,
                    )?)
                } else {
                    Some(self.edges.get(index + 1).ok_or(())?.at)
                }
            } else if self.indexed {
                Some(edge_bytes.len())
            } else {
                // WGP1's opener validated all edge rows and later sections.
                None
            };
            let mut cursor = Cursor::new(edge_bytes, at);
            let id_len = cursor.u32()?;
            let id_at = u32::try_from(cursor.at).map_err(|_| ())?;
            cursor.raw(id_len as usize)?;
            let relation = cursor.u32()?;
            let semantics = cursor.u32()?;
            let from = cursor.u32()?;
            let to = cursor.u32()?;
            let state = cursor.u8()?;
            edge_state(state)?;
            let confidence = cursor.f64()?;
            let fact_id_count = cursor.u32()?;
            let fact_ids_at = u32::try_from(cursor.at).map_err(|_| ())?;
            let fact_id_bytes = (fact_id_count as usize).checked_mul(4).ok_or(())?;
            let encoded_fact_ids = cursor.raw(fact_id_bytes)?;
            for encoded in encoded_fact_ids.chunks_exact(4) {
                let fact_id = u32::from_le_bytes(encoded.try_into().map_err(|_| ())?);
                let value = self.string(fact_id)?;
                if value.is_empty() {
                    return Err(());
                }
            }
            cursor.skip_u32_list()?;
            cursor.skip_u32_list()?;
            let proof = cursor.u8()?;
            proof_state(proof)?;
            cursor.skip_text()?;
            cursor.skip_text()?;
            cursor.skip_string_list()?;
            let evidence_id_count = cursor.u32()?;
            let evidence_ids_at = u32::try_from(cursor.at).map_err(|_| ())?;
            let evidence_bytes =
                cursor.raw((evidence_id_count as usize).checked_mul(24).ok_or(())?)?;
            for encoded in evidence_bytes.chunks_exact(24) {
                for (field, value) in encoded.chunks_exact(4).enumerate() {
                    let string_id = u32::from_le_bytes(value.try_into().map_err(|_| ())?);
                    // Canonicalization is optional in WGP evidence records;
                    // the all-ones sentinel is not a string-table index.
                    if field != 1 || string_id != u32::MAX {
                        self.string(string_id)?;
                    }
                }
            }
            for _ in 0..cursor.u32()? {
                cursor.u32()?;
                cursor.skip_evidence()?;
            }
            cursor.u32()?;
            cursor.u32()?;
            cursor.skip_text()?;
            let freshness = cursor.u32()?;
            cursor.u32()?;
            cursor.u32()?;
            if expected_end.is_some_and(|end| cursor.at != end) {
                return Err(());
            }
            let end = id_at.checked_add(id_len).ok_or(())? as usize;
            let id = std::str::from_utf8(edge_bytes.get(id_at as usize..end).ok_or(())?)
                .map_err(|_| ())?;
            duplicate_edges |= !seen_edge_ids.insert(id);
            for string_id in [relation, semantics, from, to, freshness] {
                self.string(string_id)?;
            }
            if !["current", "stale", "unknown"].contains(&self.string(freshness)?) {
                return Err(());
            }
            if !confidence.is_finite() || !(0.0..=1.0).contains(&confidence) {
                return Err(());
            }
            query_edges.push(QueryEdgeHead {
                id_at,
                id_len,
                relation,
                semantics,
                from,
                to,
                state,
                confidence,
                fact_ids_at,
                fact_id_count,
                evidence_ids_at,
                evidence_id_count,
                proof,
                freshness,
            });
        }
        let mut node_index = HashMap::with_capacity(query_nodes.len());
        let mut duplicate_nodes = false;
        for (index, row) in query_nodes.iter().enumerate() {
            let id = self.string(row.id)?;
            duplicate_nodes |= node_index.insert(id.to_owned(), index).is_some();
        }
        let mut edge_endpoints = Vec::with_capacity(query_edges.len());
        for row in &query_edges {
            let from = self.string(row.from)?;
            let to = self.string(row.to)?;
            edge_endpoints.push(
                node_index
                    .get(from)
                    .copied()
                    .zip(node_index.get(to).copied()),
            );
        }
        let has_unresolved_endpoints = edge_endpoints.iter().any(Option::is_none);
        let mut edge_order: Vec<usize> = (0..query_edges.len()).collect();
        edge_order.sort_by(|left, right| {
            let id = |index: usize| {
                let row = query_edges[index];
                let start = row.id_at as usize;
                let end = start + row.id_len as usize;
                std::str::from_utf8(&edge_bytes[start..end])
                    .expect("query edge IDs were validated while building the index")
            };
            crate::collate::compare_canonical_key(id(*left), id(*right))
        });
        let mut edge_order_rank = vec![u32::MAX; query_edges.len()];
        for (rank, &source_index) in edge_order.iter().enumerate() {
            edge_order_rank[source_index] = u32::try_from(rank).map_err(|_| ())?;
        }
        // Index immutable packed edges by relation. Relation-filtered queries
        // can then validate only candidate rows instead of scanning every
        // edge. If relation names/cardinality exceed the explicit budget, the
        // query executor retains its correct full-scan path.
        let mut relation_order = Vec::new();
        relation_order
            .try_reserve_exact(query_edges.len())
            .map_err(|_| ())?;
        relation_order.extend((0..query_edges.len()).map(|index| index as u32));
        relation_order.sort_unstable_by(|left, right| {
            let left_row = query_edges[*left as usize];
            let right_row = query_edges[*right as usize];
            left_row.relation.cmp(&right_row.relation)
        });
        let relation_range_count = relation_order
            .iter()
            .enumerate()
            .filter(|(index, edge)| {
                *index == 0
                    || query_edges[**edge as usize].relation
                        != query_edges[relation_order[*index - 1] as usize].relation
            })
            .count();
        let mut relation_index_bytes = relation_order
            .len()
            .checked_mul(std::mem::size_of::<u32>())
            .and_then(|bytes| {
                relation_range_count
                    .checked_mul(std::mem::size_of::<crate::query_traversal::RelationEdgeRange>())
                    .and_then(|range_bytes| bytes.checked_add(range_bytes))
            })
            .ok_or(())?;
        let mut relation_ranges = Vec::new();
        let mut relation_index_fits =
            relation_index_bytes <= crate::query_traversal::MAX_RELATION_INDEX_BYTES;
        if relation_index_fits {
            relation_ranges
                .try_reserve_exact(relation_range_count)
                .map_err(|_| ())?;
        }
        let mut start = 0usize;
        while relation_index_fits && start < relation_order.len() {
            let first_row = query_edges[relation_order[start] as usize];
            let relation = self.string(first_row.relation)?;
            let mut end = start + 1;
            while end < relation_order.len()
                && query_edges[relation_order[end] as usize].relation == first_row.relation
            {
                end += 1;
            }
            relation_index_bytes = match relation_index_bytes.checked_add(relation.len()) {
                Some(bytes) if bytes <= crate::query_traversal::MAX_RELATION_INDEX_BYTES => bytes,
                _ => {
                    relation_index_fits = false;
                    break;
                }
            };
            relation_ranges.push(crate::query_traversal::RelationEdgeRange {
                relation: relation.to_owned(),
                start,
                end,
            });
            start = end;
        }
        relation_ranges.sort_unstable_by(|left, right| left.relation.cmp(&right.relation));
        let relation_index = relation_index_fits.then_some(crate::query_traversal::RelationIndex {
            ranges: relation_ranges,
            edge_indexes: relation_order,
        });
        // A compact rank index avoids scanning every relation candidate when a
        // query requires high proof. Each valid edge is retained in exactly one
        // rank bucket or in the disputed bucket; the index stays below 4 MiB at
        // MAX_EDGES and can be omitted without changing query semantics.
        let mut rank_counts = [0usize; 4];
        let mut disputed_edge_count = 0usize;
        for row in &query_edges {
            if row.state == 2 || row.state == 3 {
                continue;
            }
            if row.state == 1 || row.proof == 3 {
                disputed_edge_count = disputed_edge_count.checked_add(1).ok_or(())?;
                continue;
            }
            let rank = match row.proof {
                0 => 1,
                1 => 2,
                2 => 3,
                4 | 5 => 0,
                _ => return Err(()),
            };
            rank_counts[rank] = rank_counts[rank].checked_add(1).ok_or(())?;
        }
        let ranked_edge_count = rank_counts
            .iter()
            .try_fold(0usize, |total, count| total.checked_add(*count).ok_or(()))?;
        let queryable_edge_count = ranked_edge_count
            .checked_add(disputed_edge_count)
            .ok_or(())?;
        let proof_index_bytes = queryable_edge_count
            .checked_mul(std::mem::size_of::<u32>())
            .and_then(|bytes| {
                bytes.checked_add(std::mem::size_of::<crate::query_traversal::ProofEdgeRange>() * 4)
            })
            .ok_or(())?;
        let proof_index = if proof_index_bytes <= crate::query_traversal::MAX_PROOF_INDEX_BYTES {
            let mut ranked_edges = Vec::new();
            let mut disputed_edge_indexes = Vec::new();
            ranked_edges
                .try_reserve_exact(ranked_edge_count)
                .map_err(|_| ())?;
            ranked_edges.resize(ranked_edge_count, 0);
            disputed_edge_indexes
                .try_reserve_exact(disputed_edge_count)
                .map_err(|_| ())?;
            let mut proof_ranges = Vec::new();
            proof_ranges.try_reserve_exact(4).map_err(|_| ())?;
            let mut rank_cursors = [0usize; 4];
            let mut range_start = 0usize;
            for (rank, count) in rank_counts.iter().enumerate() {
                rank_cursors[rank] = range_start;
                let range_end = range_start.checked_add(*count).ok_or(())?;
                if *count > 0 {
                    proof_ranges.push(crate::query_traversal::ProofEdgeRange {
                        rank: rank as u8,
                        start: range_start,
                        end: range_end,
                    });
                }
                range_start = range_end;
            }
            // Edge order is already canonical, so a counting pass by proof rank
            // yields canonical order within each bucket in linear time.
            for &edge_index in &edge_order {
                let row = query_edges[edge_index];
                if row.state == 2 || row.state == 3 {
                    continue;
                }
                if row.state == 1 || row.proof == 3 {
                    disputed_edge_indexes.push(u32::try_from(edge_index).map_err(|_| ())?);
                    continue;
                }
                let rank = match row.proof {
                    0 => 1usize,
                    1 => 2,
                    2 => 3,
                    // Insufficient and unresolved proofs have rank zero, which
                    // can still be explicitly requested by a rank-zero query.
                    4 | 5 => 0,
                    _ => return Err(()),
                };
                let cursor = rank_cursors.get_mut(rank).ok_or(())?;
                let slot = ranked_edges.get_mut(*cursor).ok_or(())?;
                *slot = u32::try_from(edge_index).map_err(|_| ())?;
                *cursor = cursor.checked_add(1).ok_or(())?;
            }
            Some(crate::query_traversal::ProofIndex {
                ranges: proof_ranges,
                edge_indexes: ranked_edges,
                disputed_edge_indexes,
            })
        } else {
            None
        };
        let mut outgoing_offsets = vec![0u32; node_count.checked_add(1).ok_or(())?];
        let mut incoming_offsets = vec![0u32; node_count.checked_add(1).ok_or(())?];
        for &edge_index in &edge_order {
            if let Some((from, to)) = edge_endpoints[edge_index] {
                outgoing_offsets[from + 1] = outgoing_offsets[from + 1].checked_add(1).ok_or(())?;
                incoming_offsets[to + 1] = incoming_offsets[to + 1].checked_add(1).ok_or(())?;
            }
        }
        for index in 1..=node_count {
            outgoing_offsets[index] = outgoing_offsets[index]
                .checked_add(outgoing_offsets[index - 1])
                .ok_or(())?;
            incoming_offsets[index] = incoming_offsets[index]
                .checked_add(incoming_offsets[index - 1])
                .ok_or(())?;
        }
        let mut outgoing_edges = vec![0u32; *outgoing_offsets.last().ok_or(())? as usize];
        let mut incoming_edges = vec![0u32; *incoming_offsets.last().ok_or(())? as usize];
        let mut outgoing_cursor = outgoing_offsets[..node_count].to_vec();
        let mut incoming_cursor = incoming_offsets[..node_count].to_vec();
        for &edge_index in &edge_order {
            if let Some((from, to)) = edge_endpoints[edge_index] {
                let edge_index_u32 = u32::try_from(edge_index).map_err(|_| ())?;
                let outgoing_slot = outgoing_cursor.get_mut(from).ok_or(())?;
                outgoing_edges[*outgoing_slot as usize] = edge_index_u32;
                *outgoing_slot = outgoing_slot.checked_add(1).ok_or(())?;
                let incoming_slot = incoming_cursor.get_mut(to).ok_or(())?;
                incoming_edges[*incoming_slot as usize] = edge_index_u32;
                *incoming_slot = incoming_slot.checked_add(1).ok_or(())?;
            }
        }
        Ok(QuerySnapshotIndex {
            nodes: query_nodes,
            edges: query_edges,
            topology: crate::query_traversal::QueryTopologyIndex {
                node_index,
                edge_endpoints,
                edge_order,
                edge_order_rank,
                outgoing_offsets,
                outgoing_edges,
                incoming_offsets,
                incoming_edges,
                relation_index,
                proof_index,
                has_unresolved_endpoints,
                duplicate_nodes,
                duplicate_edges,
                scope_masks: std::sync::Mutex::new(std::collections::VecDeque::new()),
            },
        })
    }

    fn execute_graph_query(&self, query_json: &str) -> Result<Vec<u8>, u32> {
        if query_json.is_empty() || query_json.len() > MAX_FRAME as usize {
            return Err(CODE_LIMIT);
        }
        if self.node_len() > crate::query_traversal::MAX_NODES
            || self.edge_len() > crate::query_traversal::MAX_EDGES
        {
            return Err(CODE_LIMIT);
        }
        let query: Value = serde_json::from_str(query_json).map_err(|_| CODE_PROTOCOL)?;
        if self.query_index.get().is_none() {
            let index = self.build_query_index().map_err(|_| CODE_PROTOCOL)?;
            let _ = self.query_index.set(index);
        }
        let index = self.query_index.get().ok_or(CODE_PROTOCOL)?;
        let records = PackedQueryRecords { graph: self, index };
        crate::query_traversal::execute_record_source(&query, &records, Some(&index.topology))
            .map_err(|_| CODE_PROTOCOL)
    }

    fn node_len(&self) -> usize {
        if self.indexed {
            return self
                .nodes
                .as_ref()
                .and_then(|bytes| index_view(bytes.as_slice()).ok())
                .map(|view| view.count as usize)
                .unwrap_or(0);
        }
        self.node_offsets.len()
    }

    fn edge_len(&self) -> usize {
        if self.indexed {
            return self
                .edge_bytes
                .as_ref()
                .and_then(|bytes| index_view(bytes.as_slice()).ok())
                .map(|view| view.count as usize)
                .unwrap_or(0);
        }
        self.edges.len()
    }

    fn unresolved_len(&self) -> usize {
        if self.indexed {
            return self
                .unresolved_bytes
                .as_ref()
                .and_then(|bytes| index_view(bytes.as_slice()).ok())
                .map(|view| view.count as usize)
                .unwrap_or(0);
        }
        self.unresolved_offsets.len()
    }

    fn decision_len(&self) -> usize {
        if self.indexed {
            return self
                .decision_bytes
                .as_ref()
                .and_then(|bytes| index_view(bytes.as_slice()).ok())
                .map(|view| view.count as usize)
                .unwrap_or(0);
        }
        self.decision_offsets.len()
    }

    fn edge_fields(&self, index: usize) -> Result<(usize, u32, u32, u32), ()> {
        if !self.indexed {
            let edge = self.edges.get(index).ok_or(())?;
            return Ok((edge.at, edge.from, edge.to, edge.relation));
        }
        let bytes = region(&self.bytes, self.edge_bytes.as_ref());
        let view = index_view(bytes)?;
        let at = indexed_at(bytes, u32::try_from(index).map_err(|_| ())?)?;
        let count = view.count as usize;
        let read = |array: usize| -> Result<u32, ()> {
            let pos = view.extra_at + (array * count + index) * 4;
            if pos + 4 > bytes.len() {
                return Err(());
            }
            Ok(u32::from_le_bytes(bytes[pos..pos + 4].try_into().unwrap()))
        };
        Ok((at, read(0)?, read(1)?, read(2)?))
    }

    fn orphan_indexes(&self) -> Vec<usize> {
        if self.indexed {
            let bytes = region(&self.bytes, self.nodes.as_ref());
            let Ok(view) = index_view(bytes) else {
                return Vec::new();
            };
            if view.extra_len < 4 {
                return Vec::new();
            }
            let count =
                u32::from_le_bytes(bytes[view.extra_at..view.extra_at + 4].try_into().unwrap())
                    as usize;
            let mut orphans = Vec::with_capacity(count);
            for index in 0..count {
                let at = view.extra_at + 4 + index * 4;
                if at + 4 > bytes.len() {
                    break;
                }
                orphans.push(u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap()) as usize);
            }
            return orphans;
        }
        let mut endpoints = vec![false; self.string_offsets.len()];
        for edge in &self.edges {
            if let Some(flag) = endpoints.get_mut(edge.from as usize) {
                *flag = true;
            }
            if let Some(flag) = endpoints.get_mut(edge.to as usize) {
                *flag = true;
            }
        }
        let mut orphans = Vec::new();
        for (index, offset) in self.node_offsets.iter().enumerate() {
            let mut cursor =
                Cursor::new(region(&self.bytes, self.nodes.as_ref()), *offset as usize);
            let id = cursor.u32().unwrap_or(u32::MAX);
            if endpoints.get(id as usize).copied() != Some(true) {
                orphans.push(index);
            }
        }
        orphans
    }

    fn edge_json(&self, index: usize) -> Result<String, ()> {
        let (at, _, _, _) = self.edge_fields(index)?;
        let mut cursor = Cursor::new(region(&self.bytes, self.edge_bytes.as_ref()), at);
        let id = cursor.text()?;
        let relation = self.string(cursor.u32()?)?;
        let semantics = self.string(cursor.u32()?)?;
        let from = self.string(cursor.u32()?)?;
        let to = self.string(cursor.u32()?)?;
        let state = edge_state(cursor.u8()?)?;
        let confidence = cursor.f64()?;
        let facts = self.string_ids(&mut cursor)?;
        let derivations = self.string_ids(&mut cursor)?;
        let authorities = self.string_ids(&mut cursor)?;
        let proof = proof_state(cursor.u8()?)?;
        let explanation = cursor.text()?;
        let proof_code = cursor.text()?;
        let drivers = self.read_string_list(&mut cursor)?;
        let evidence = self.evidence_json(&mut cursor)?;
        let groups = cursor.u32()?;
        let mut corroboration = String::from("[");
        for group_index in 0..groups {
            if group_index > 0 {
                corroboration.push(',');
            }
            let root = self.string(cursor.u32()?)?;
            let group_evidence = self.evidence_json(&mut cursor)?;
            corroboration.push_str("{\"root\":");
            push_string(&mut corroboration, root);
            corroboration.push_str(",\"evidence\":");
            corroboration.push_str(&group_evidence);
            corroboration.push('}');
        }
        corroboration.push(']');
        let policy_id = self.string(cursor.u32()?)?;
        let policy_version = self.string(cursor.u32()?)?;
        let input_digest = cursor.text()?;
        let freshness = self.string(cursor.u32()?)?;
        let valid_until = cursor.u32()?;
        let evaluated = self.string(cursor.u32()?)?;
        let mut out = String::new();
        out.push('{');
        out.push_str("\"id\":");
        push_string(&mut out, &id);
        out.push_str(",\"relation\":");
        push_string(&mut out, relation);
        out.push_str(",\"semantics\":");
        push_string(&mut out, semantics);
        out.push_str(",\"from\":");
        push_string(&mut out, from);
        out.push_str(",\"to\":");
        push_string(&mut out, to);
        out.push_str(",\"state\":");
        push_string(&mut out, state);
        out.push_str(",\"facts\":");
        push_string_array(&mut out, &facts);
        out.push_str(",\"derivations\":");
        push_string_array(&mut out, &derivations);
        out.push_str(",\"proof\":{\"policy\":{\"id\":");
        push_string(&mut out, policy_id);
        out.push_str(",\"version\":");
        push_string(&mut out, policy_version);
        out.push_str("},\"state\":");
        push_string(&mut out, proof);
        out.push_str(",\"evidence\":");
        out.push_str(&evidence);
        out.push_str(",\"authorities\":");
        push_string_array(&mut out, &authorities);
        out.push_str(",\"corroborationGroups\":");
        out.push_str(&corroboration);
        out.push_str(",\"counterEvidence\":[],\"missingRequirements\":[],\"evaluatedAt\":");
        push_string(&mut out, evaluated);
        out.push_str(
            ",\"inputDigest\":{\"algorithm\":\"sha256\",\"canonicalization\":\"workspai.graph.canonical-json.v1\",\"value\":",
        );
        push_string(&mut out, &input_digest);
        out.push_str("},\"explanationCode\":");
        push_string(&mut out, &proof_code);
        out.push_str("},\"freshness\":{\"status\":");
        push_string(&mut out, freshness);
        if valid_until != NONE {
            out.push_str(",\"validUntil\":");
            push_string(&mut out, self.string(valid_until)?);
        }
        out.push_str("},\"confidence\":");
        out.push_str(&format!("{confidence}"));
        out.push_str(",\"explanation\":{\"code\":");
        push_string(&mut out, &explanation);
        out.push_str(",\"drivers\":");
        push_string_array(&mut out, &drivers);
        out.push_str("}}");
        Ok(out)
    }

    fn proof_record(&self, index: usize) -> Result<String, ()> {
        let edge = self.edge_json(index)?;
        let id_end = edge.find(",\"relation\":").ok_or(())?;
        let proof_at = edge.find(",\"proof\":").ok_or(())?;
        let fresh_at = edge.rfind(",\"freshness\":").ok_or(())?;
        Ok(format!(
            "{{{}}}",
            format!("{},{}", &edge[1..id_end], &edge[proof_at + 1..fresh_at])
        ))
    }

    fn string_ids(&self, cursor: &mut Cursor) -> Result<Vec<String>, ()> {
        let count = cursor.u32()?;
        let mut values = Vec::with_capacity(count as usize);
        for _ in 0..count {
            values.push(self.string(cursor.u32()?)?.to_owned());
        }
        Ok(values)
    }

    fn read_string_list(&self, cursor: &mut Cursor) -> Result<Vec<String>, ()> {
        let count = cursor.u32()?;
        let mut values = Vec::with_capacity(count as usize);
        for _ in 0..count {
            values.push(cursor.text()?);
        }
        Ok(values)
    }

    fn evidence_json(&self, cursor: &mut Cursor) -> Result<String, ()> {
        let count = cursor.u32()?;
        let mut out = String::from("[");
        for index in 0..count {
            if index > 0 {
                out.push(',');
            }
            let algorithm = self.string(cursor.u32()?)?;
            let canonicalization = cursor.u32()?;
            let value = self.string(cursor.u32()?)?;
            let id = self.string(cursor.u32()?)?;
            let locator = self.string(cursor.u32()?)?;
            let source_kind = self.string(cursor.u32()?)?;
            out.push_str("{\"digest\":{\"algorithm\":");
            push_string(&mut out, algorithm);
            if canonicalization != NONE {
                out.push_str(",\"canonicalization\":");
                push_string(&mut out, self.string(canonicalization)?);
            }
            out.push_str(",\"value\":");
            push_string(&mut out, value);
            out.push_str("},\"id\":");
            push_string(&mut out, id);
            out.push_str(",\"relativeLocator\":");
            push_string(&mut out, locator);
            out.push_str(",\"sourceKind\":");
            push_string(&mut out, source_kind);
            out.push('}');
        }
        out.push(']');
        Ok(out)
    }

    fn unresolved_json(&self, index: u32) -> Result<String, ()> {
        let bytes = region(&self.bytes, self.unresolved_bytes.as_ref());
        let at = if self.indexed {
            indexed_at(bytes, index)?
        } else {
            *self.unresolved_offsets.get(index as usize).ok_or(())? as usize
        };
        let mut cursor = Cursor::new(region(&self.bytes, self.unresolved_bytes.as_ref()), at);
        let id = cursor.text()?;
        let candidates = self.read_string_list(&mut cursor)?;
        let mut out = String::from("{\"id\":");
        push_string(&mut out, &id);
        out.push_str(",\"candidates\":");
        push_string_array(&mut out, &candidates);
        out.push('}');
        Ok(out)
    }

    fn decision_json(&self, index: u32) -> Result<String, ()> {
        let bytes = region(&self.bytes, self.decision_bytes.as_ref());
        let at = if self.indexed {
            indexed_at(bytes, index)?
        } else {
            *self.decision_offsets.get(index as usize).ok_or(())? as usize
        };
        let mut cursor = Cursor::new(region(&self.bytes, self.decision_bytes.as_ref()), at);
        let edge_key = cursor.text()?;
        let state = edge_state(cursor.u8()?)?;
        let included = cursor.u8()? == 1;
        let fact_ids = self.string_ids(&mut cursor)?;
        let code = cursor.text()?;
        let drivers = self.read_string_list(&mut cursor)?;
        let mut out = String::from("{\"edgeKey\":");
        push_string(&mut out, &edge_key);
        out.push_str(",\"state\":");
        push_string(&mut out, state);
        out.push_str(",\"includedInGraph\":");
        out.push_str(if included { "true" } else { "false" });
        out.push_str(",\"factIds\":");
        push_string_array(&mut out, &fact_ids);
        out.push_str(",\"explanation\":{\"code\":");
        push_string(&mut out, &code);
        out.push_str(",\"drivers\":");
        push_string_array(&mut out, &drivers);
        out.push_str("}}");
        Ok(out)
    }
}

fn push_string_array(out: &mut String, values: &[String]) {
    out.push('[');
    for (index, value) in values.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        push_string(out, value);
    }
    out.push(']');
}

fn edge_state(code: u8) -> Result<&'static str, ()> {
    match code {
        0 => Ok("accepted"),
        1 => Ok("disputed"),
        2 => Ok("rejected"),
        3 => Ok("unresolved"),
        _ => Err(()),
    }
}

fn proof_state(code: u8) -> Result<&'static str, ()> {
    match code {
        0 => Ok("supported"),
        1 => Ok("corroborated"),
        2 => Ok("verified"),
        3 => Ok("disputed"),
        4 => Ok("insufficient"),
        5 => Ok("unresolved"),
        _ => Err(()),
    }
}

struct PageRequest {
    kind: String,
    index: u64,
    extra: String,
    page_size: u32,
    max_bytes: u32,
    deadline: Option<Instant>,
}

fn parse_cursor(
    graph: &PackedGraph,
    cursor: &str,
    requested_kind: &str,
) -> Result<(u64, String), u32> {
    if cursor.is_empty() {
        return Ok((0, String::new()));
    }
    let mut parts = cursor.split('\t');
    let version = parts.next().ok_or(CODE_CURSOR)?;
    let digest = parts.next().ok_or(CODE_CURSOR)?;
    let kind = parts.next().ok_or(CODE_CURSOR)?;
    let index = parts.next().ok_or(CODE_CURSOR)?;
    let extra = parts.next().ok_or(CODE_CURSOR)?;
    if parts.next().is_some() || version != "v1" || digest != graph.digest || kind != requested_kind
    {
        return Err(CODE_CURSOR);
    }
    let index = index.parse::<u64>().map_err(|_| CODE_CURSOR)?;
    Ok((index, extra.to_owned()))
}

fn cursor_text(graph: &PackedGraph, kind: &str, index: u64, extra: &str) -> String {
    format!("v1\t{}\t{kind}\t{index}\t{extra}", graph.digest)
}

fn dependency_match(relation: &str, filter: &str) -> bool {
    if filter.is_empty() {
        return matches!(relation, "imports" | "depends-on" | "references");
    }
    relation == filter
}

fn page(graph: &PackedGraph, request: &PageRequest) -> Result<(String, String, bool), u32> {
    let mut items = Vec::new();
    let mut bytes = 2usize;
    let mut index = request.index;
    let limit = request.page_size as u64;
    let max_bytes = request.max_bytes as usize;
    let kind = request.kind.as_str();
    if kind == "graph-query" {
        let response = graph.execute_graph_query(&request.extra)?;
        let mut json = Vec::with_capacity(response.len().saturating_add(2));
        json.push(b'[');
        json.extend_from_slice(&response);
        json.push(b']');
        if json.len() > request.max_bytes as usize {
            return Err(CODE_LIMIT);
        }
        let text = String::from_utf8(json).map_err(|_| CODE_PROTOCOL)?;
        return Ok((text, cursor_text(graph, kind, 0, ""), true));
    }
    let extra = if request.extra.is_empty() && index == 0 {
        String::new()
    } else {
        request.extra.clone()
    };
    loop {
        if items.len() as u64 >= limit {
            break;
        }
        if request
            .deadline
            .is_some_and(|deadline| Instant::now() >= deadline)
        {
            return Err(CODE_CANCELLED);
        }
        let next = match kind {
            "nodes" => {
                if index >= graph.node_len() as u64 {
                    None
                } else {
                    Some(graph.node_json(index as usize).map_err(|_| CODE_PROTOCOL)?)
                }
            }
            "edges" | "proofs" => {
                if index >= graph.edge_len() as u64 {
                    None
                } else if kind == "proofs" {
                    Some(
                        graph
                            .proof_record(index as usize)
                            .map_err(|_| CODE_PROTOCOL)?,
                    )
                } else {
                    Some(graph.edge_json(index as usize).map_err(|_| CODE_PROTOCOL)?)
                }
            }
            "dependencies" => {
                let mut found = None;
                while (index as usize) < graph.edge_len() {
                    let relation_id = graph
                        .edge_fields(index as usize)
                        .map_err(|_| CODE_PROTOCOL)?
                        .3;
                    let relation = graph.string(relation_id).map_err(|_| CODE_PROTOCOL)?;
                    if dependency_match(relation, &extra) {
                        found = Some(graph.edge_json(index as usize).map_err(|_| CODE_PROTOCOL)?);
                        break;
                    }
                    index += 1;
                }
                found
            }
            "unresolved" => {
                if index >= graph.unresolved_len() as u64 {
                    None
                } else {
                    Some(
                        graph
                            .unresolved_json(index as u32)
                            .map_err(|_| CODE_PROTOCOL)?,
                    )
                }
            }
            "decisions" => {
                if index >= graph.decision_len() as u64 {
                    None
                } else {
                    Some(
                        graph
                            .decision_json(index as u32)
                            .map_err(|_| CODE_PROTOCOL)?,
                    )
                }
            }
            "orphans" => {
                let orphans = graph.orphan_indexes();
                let slot = orphans.get(index as usize).copied();
                slot.map(|node| graph.node_json(node).map_err(|_| CODE_PROTOCOL))
                    .transpose()?
            }
            "traverse" => return Err(CODE_PROTOCOL),
            "export" => {
                return page_export(graph, request);
            }
            _ => return Err(CODE_UNSUPPORTED),
        };
        let Some(record) = next else {
            break;
        };
        let addition = record.len() + usize::from(!items.is_empty());
        if bytes + addition > max_bytes {
            if items.is_empty() {
                return Err(CODE_LIMIT);
            }
            break;
        }
        bytes += addition;
        items.push(record);
        index += 1;
    }
    let exhausted = match kind {
        "nodes" => index >= graph.node_len() as u64,
        "edges" | "proofs" | "dependencies" => index >= graph.edge_len() as u64,
        "unresolved" => index >= graph.unresolved_len() as u64,
        "decisions" => index >= graph.decision_len() as u64,
        "orphans" => index >= graph.orphan_indexes().len() as u64,
        _ => true,
    };
    Ok((
        format!("[{}]", items.join(",")),
        cursor_text(graph, kind, index, &extra),
        exhausted,
    ))
}

fn page_export(graph: &PackedGraph, request: &PageRequest) -> Result<(String, String, bool), u32> {
    let phase = if request.extra.is_empty() {
        "nodes"
    } else {
        request.extra.as_str()
    };
    let forwarded = PageRequest {
        kind: if phase == "edges" {
            "edges".to_owned()
        } else {
            "nodes".to_owned()
        },
        index: request.index,
        extra: String::new(),
        page_size: request.page_size,
        max_bytes: request.max_bytes,
        deadline: request.deadline,
    };
    let (json, inner, exhausted_phase) = page(graph, &forwarded)?;
    let next_index = inner.split('\t').nth(3).unwrap_or("0");
    if phase != "edges" && exhausted_phase {
        if graph.edges.is_empty() {
            return Ok((json, cursor_text(graph, "export", 0, "edges"), true));
        }
        return Ok((json, cursor_text(graph, "export", 0, "edges"), false));
    }
    let exhausted = phase == "edges" && exhausted_phase;
    Ok((
        json,
        cursor_text(graph, "export", next_index.parse().unwrap_or(0), phase),
        exhausted,
    ))
}

const MAX_OPEN_TRAVERSALS: usize = 32;
const MAX_RETAINED_TRAVERSAL_NODES: u32 = 100_000;
const MAX_TRAVERSAL_NEIGHBORS: usize = 50_000;

struct TraverseState {
    depth_limit: u32,
    relation: String,
    direction: String,
    origin: String,
    queue: VecDeque<(u32, u32, usize)>,
    // Only the front node is expanded at a time. Retain its ordered neighbors
    // across records/pages instead of re-decoding/scanning them for every edge.
    active_neighbors: Option<Vec<usize>>,
    #[cfg(test)]
    adjacency_expansions: usize,
    visited: HashSet<u32>,
    emitted: HashSet<usize>,
    nodes_seen: u32,
    edges_seen: u32,
    touched: Instant,
}

fn sweep_traversals(states: &mut HashMap<u64, TraverseState>) {
    let ttl = Duration::from_secs(30);
    states.retain(|_, state| state.touched.elapsed() < ttl);
}

fn traversal_token(graph: &PackedGraph, id: u64, state: &TraverseState) -> String {
    let mut hasher = Sha256::new();
    hasher.update(graph.digest.as_bytes());
    hasher.update(state.origin.as_bytes());
    hasher.update(state.relation.as_bytes());
    hasher.update(state.direction.as_bytes());
    hasher.update(&state.depth_limit.to_le_bytes());
    hasher.update(&id.to_le_bytes());
    let digest = hex32(&hasher.finish());
    format!("state:{id}:{}", &digest[..16])
}

fn drop_traversal(
    states: &mut HashMap<u64, TraverseState>,
    id: u64,
    code: u32,
) -> Result<(String, String, bool), u32> {
    states.remove(&id);
    Err(code)
}

fn relation_keeps(graph: &PackedGraph, edge_index: usize, relation: &str) -> bool {
    if relation == "*" {
        return true;
    }
    graph
        .edge_fields(edge_index)
        .ok()
        .and_then(|(_, _, _, relation_id)| graph.string(relation_id).ok())
        .is_some_and(|name| name == relation)
}

fn adjacent_from_segment(
    graph: &PackedGraph,
    direction: &str,
    node: u32,
    relation: &str,
) -> Result<Option<Vec<usize>>, u32> {
    let Some(segment) = graph.adjacency.as_ref() else {
        return Ok(None);
    };
    let bytes = segment.as_slice();
    let offset = if graph.indexed {
        if bytes.len() < 4 {
            return Err(CODE_PROTOCOL);
        }
        let count = u32::from_le_bytes(bytes[..4].try_into().map_err(|_| CODE_PROTOCOL)?) as usize;
        if node as usize >= count || bytes.len() < 4usize.saturating_add(count.saturating_mul(8)) {
            return Err(CODE_PROTOCOL);
        }
        let at = 4 + node as usize * 8;
        usize::try_from(u64::from_le_bytes(
            bytes[at..at + 8].try_into().map_err(|_| CODE_PROTOCOL)?,
        ))
        .map_err(|_| CODE_PROTOCOL)?
    } else {
        *graph
            .adjacency_offsets
            .get(node as usize)
            .ok_or(CODE_PROTOCOL)? as usize
    };
    let mut cursor = Cursor::new(bytes, offset);
    let out_count = cursor.u32().map_err(|_| CODE_PROTOCOL)? as usize;
    let outgoing_at = cursor.at;
    cursor
        .raw(out_count.saturating_mul(4))
        .map_err(|_| CODE_PROTOCOL)?;
    let in_count = cursor.u32().map_err(|_| CODE_PROTOCOL)? as usize;
    let incoming_at = cursor.at;
    cursor
        .raw(in_count.saturating_mul(4))
        .map_err(|_| CODE_PROTOCOL)?;
    let outgoing = &bytes[outgoing_at..outgoing_at + out_count * 4];
    let incoming = &bytes[incoming_at..incoming_at + in_count * 4];
    let mut indexes = Vec::new();
    let mut seen = HashSet::new();
    for (keep, encoded) in [
        (direction != "in", outgoing),
        (direction != "out", incoming),
    ] {
        if !keep {
            continue;
        }
        for encoded_index in encoded.chunks_exact(4) {
            let index = u32::from_le_bytes(encoded_index.try_into().unwrap()) as usize;
            if index >= graph.edge_len() {
                return Err(CODE_PROTOCOL);
            }
            if relation_keeps(graph, index, relation) && seen.insert(index) {
                if indexes.len() >= MAX_TRAVERSAL_NEIGHBORS {
                    return Err(CODE_LIMIT);
                }
                indexes.push(index);
            }
        }
    }
    Ok(Some(indexes))
}

fn adjacent(
    graph: &PackedGraph,
    direction: &str,
    node: u32,
    relation: &str,
) -> Result<Vec<usize>, u32> {
    if let Some(indexes) = adjacent_from_segment(graph, direction, node, relation)? {
        return Ok(indexes);
    }
    let mut indexes = Vec::new();
    for index in 0..graph.edge_len() {
        let (_, from, to, relation_id) = graph.edge_fields(index).map_err(|_| CODE_PROTOCOL)?;
        let matches_direction = if direction == "in" {
            to == node
        } else if direction == "both" {
            from == node || to == node
        } else {
            from == node
        };
        if !matches_direction {
            continue;
        }
        if relation != "*" {
            let name = graph.string(relation_id).map_err(|_| CODE_PROTOCOL)?;
            if name != relation {
                continue;
            }
        }
        if indexes.len() >= MAX_TRAVERSAL_NEIGHBORS {
            return Err(CODE_LIMIT);
        }
        indexes.push(index);
    }
    Ok(indexes)
}

fn page_traverse(
    graph: &PackedGraph,
    request: &PageRequest,
    states: &mut HashMap<u64, TraverseState>,
    next_state: &mut u64,
) -> Result<(String, String, bool), u32> {
    let state_id = if let Some(rest) = request.extra.strip_prefix("state:") {
        let mut parts = rest.split(':');
        let id = parts
            .next()
            .unwrap_or("")
            .parse::<u64>()
            .map_err(|_| CODE_CURSOR)?;
        let mac = parts.next().unwrap_or("");
        if parts.next().is_some() {
            return Err(CODE_CURSOR);
        }
        let state = states.get(&id).ok_or(CODE_CURSOR)?;
        let expected = traversal_token(graph, id, state);
        let expected_mac = expected.rsplit(':').next().unwrap_or("");
        if mac != expected_mac {
            return Err(CODE_CURSOR);
        }
        id
    } else if request.extra.is_empty() {
        return Err(CODE_CURSOR);
    } else {
        sweep_traversals(states);
        if states.len() >= MAX_OPEN_TRAVERSALS {
            return Err(CODE_LIMIT);
        }
        let retained = states
            .values()
            .fold(0u32, |total, state| total.saturating_add(state.nodes_seen));
        if retained > MAX_RETAINED_TRAVERSAL_NODES {
            return Err(CODE_LIMIT);
        }
        let mut parts = request.extra.split('\n');
        let node_id = parts.next().unwrap_or("");
        let depth_limit = parts
            .next()
            .unwrap_or("1")
            .parse::<u32>()
            .unwrap_or(1)
            .clamp(1, 32);
        let relation = parts.next().unwrap_or("*").to_owned();
        let direction = match parts.next().unwrap_or("out") {
            "in" => "in",
            "both" => "both",
            _ => "out",
        };
        let node_intern = graph.find_string(node_id).map_err(|_| CODE_CURSOR)?;
        let id = *next_state;
        *next_state = next_state.wrapping_add(0x9E37_79B9_7F4A_7C15) | 1;
        let mut visited = HashSet::new();
        visited.insert(node_intern);
        let mut queue = VecDeque::new();
        queue.push_back((node_intern, 0u32, 0usize));
        states.insert(
            id,
            TraverseState {
                depth_limit,
                relation,
                direction: direction.to_owned(),
                origin: node_id.to_owned(),
                queue,
                active_neighbors: None,
                #[cfg(test)]
                adjacency_expansions: 0,
                visited,
                emitted: HashSet::new(),
                nodes_seen: 1,
                edges_seen: 0,
                touched: Instant::now(),
            },
        );
        id
    };
    let state = states.get_mut(&state_id).ok_or(CODE_CURSOR)?;
    state.touched = Instant::now();
    let mut items = Vec::new();
    let mut bytes = 2usize;
    let mut failure: Option<u32> = None;
    while items.len() < request.page_size as usize {
        if request
            .deadline
            .is_some_and(|deadline| Instant::now() >= deadline)
        {
            failure = Some(CODE_CANCELLED);
            break;
        }
        if state.nodes_seen > 10_000 || state.edges_seen > 50_000 {
            failure = Some(CODE_LIMIT);
            break;
        }
        let Some((node, depth, slot)) = state.queue.front().copied() else {
            break;
        };
        if depth >= state.depth_limit {
            state.queue.pop_front();
            state.active_neighbors = None;
            continue;
        }
        if state.active_neighbors.is_none() {
            #[cfg(test)]
            {
                state.adjacency_expansions += 1;
            }
            match adjacent(graph, &state.direction, node, &state.relation) {
                Ok(neighbors) => state.active_neighbors = Some(neighbors),
                Err(code) => {
                    failure = Some(code);
                    break;
                }
            }
        }
        let Some(edge_index) = state
            .active_neighbors
            .as_ref()
            .and_then(|neighbors| neighbors.get(slot))
            .copied()
        else {
            state.queue.pop_front();
            state.active_neighbors = None;
            continue;
        };
        state.queue.front_mut().map(|entry| entry.2 = slot + 1);
        let (_, from, to, relation_id) =
            graph.edge_fields(edge_index).map_err(|_| CODE_PROTOCOL)?;
        let relation = graph.string(relation_id).map_err(|_| CODE_PROTOCOL)?;
        if state.relation != "*" && state.relation != relation {
            continue;
        }
        let destination = if state.direction == "in" {
            from
        } else if state.direction == "both" {
            if to == node {
                from
            } else {
                to
            }
        } else {
            to
        };
        if depth + 1 < state.depth_limit && state.visited.insert(destination) {
            state.nodes_seen = state.nodes_seen.saturating_add(1);
            state.queue.push_back((destination, depth + 1, 0));
        }
        if !state.emitted.insert(edge_index) {
            continue;
        }
        let record = graph.edge_json(edge_index).map_err(|_| CODE_PROTOCOL)?;
        let addition = record.len() + usize::from(!items.is_empty());
        if bytes + addition > request.max_bytes as usize {
            state.emitted.remove(&edge_index);
            if items.is_empty() {
                failure = Some(CODE_LIMIT);
                break;
            }
            if let Some(entry) = state.queue.front_mut() {
                entry.2 = slot;
            }
            break;
        }
        bytes += addition;
        items.push(record);
        state.edges_seen = state.edges_seen.saturating_add(1);
    }
    if let Some(code) = failure {
        return drop_traversal(states, state_id, code);
    }
    let token = traversal_token(graph, state_id, states.get(&state_id).ok_or(CODE_CURSOR)?);
    let exhausted = states
        .get(&state_id)
        .map(|state| state.queue.is_empty())
        .unwrap_or(true);
    if exhausted {
        states.remove(&state_id);
    }
    Ok((
        format!("[{}]", items.join(",")),
        cursor_text(graph, "traverse", 0, &token),
        exhausted,
    ))
}

fn read_u32(input: &mut impl Read) -> io::Result<u32> {
    let mut bytes = [0u8; 4];
    input.read_exact(&mut bytes)?;
    Ok(u32::from_le_bytes(bytes))
}

fn write_frame(payload: &[u8]) -> Result<(), ()> {
    let mut stdout = io::stdout().lock();
    let length = u32::try_from(payload.len()).map_err(|_| ())?;
    stdout.write_all(&length.to_le_bytes()).map_err(|_| ())?;
    stdout.write_all(payload).map_err(|_| ())?;
    stdout.flush().map_err(|_| ())
}

fn write_response(
    status: u32,
    code: u32,
    exhausted: bool,
    cursor: &str,
    json: &str,
) -> Result<(), ()> {
    let mut payload = Vec::new();
    payload.extend_from_slice(&status.to_le_bytes());
    payload.extend_from_slice(&code.to_le_bytes());
    payload.extend_from_slice(&(u32::from(exhausted)).to_le_bytes());
    let cursor_bytes = cursor.as_bytes();
    payload.extend_from_slice(&(cursor_bytes.len() as u32).to_le_bytes());
    payload.extend_from_slice(cursor_bytes);
    let json_bytes = json.as_bytes();
    payload.extend_from_slice(&(json_bytes.len() as u32).to_le_bytes());
    payload.extend_from_slice(json_bytes);
    write_frame(&payload)
}

fn query_kind(code: u8) -> Result<&'static str, u32> {
    match code {
        1 => Ok("nodes"),
        2 => Ok("edges"),
        3 => Ok("dependencies"),
        4 => Ok("proofs"),
        5 => Ok("unresolved"),
        6 => Ok("decisions"),
        7 => Ok("traverse"),
        8 => Ok("export"),
        9 => Ok("orphans"),
        10 => Ok("graph-query"),
        _ => Err(CODE_UNSUPPORTED),
    }
}

struct OpenedQuery {
    graph: PackedGraph,
    path: String,
    len: u64,
    modified: SystemTime,
}

fn snapshot_stamp(path: &str) -> Result<(u64, SystemTime), u32> {
    let meta = std::fs::metadata(path).map_err(|_| CODE_IO)?;
    Ok((
        meta.len(),
        meta.modified().unwrap_or(SystemTime::UNIX_EPOCH),
    ))
}

pub fn serve_packed_queries() -> Result<(), ()> {
    let stdin = io::stdin();
    let mut input = stdin.lock();
    let mut opened: Option<OpenedQuery> = None;
    let mut closed = false;
    let mut traversals: HashMap<u64, TraverseState> = HashMap::new();
    let mut next_traversal = (std::process::id() as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1;
    loop {
        let length = match read_u32(&mut input) {
            Ok(value) => value,
            Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => return Ok(()),
            Err(_) => return Err(()),
        };
        if length == 0 || length > MAX_FRAME {
            let _ = write_response(1, CODE_PROTOCOL, true, "", "");
            return Err(());
        }
        let mut payload = vec![0u8; length as usize];
        if input.read_exact(&mut payload).is_err() {
            return Err(());
        }
        let kind = *payload.first().ok_or(())?;
        let body = &payload[1..];
        match kind {
            KIND_OPEN => {
                if closed {
                    let _ = write_response(1, CODE_CLOSED, true, "", "");
                    continue;
                }
                if body.len() < 4 {
                    let _ = write_response(1, CODE_PROTOCOL, true, "", "");
                    continue;
                }
                let path_len = u32::from_le_bytes(body[0..4].try_into().unwrap()) as usize;
                if body.len() != 4 + path_len {
                    let _ = write_response(1, CODE_PROTOCOL, true, "", "");
                    continue;
                }
                let path = std::str::from_utf8(&body[4..]).map_err(|_| ())?;
                let file_name = Path::new(path)
                    .file_name()
                    .and_then(|value| value.to_str())
                    .unwrap_or("");
                // Mapped pages replace an anonymous copy of the file. The node,
                // edge, and adjacency indexes built below are still resident for
                // the whole snapshot.
                let bytes = map_snapshot(path).map_err(|_| ())?;
                let (len, modified) = snapshot_stamp(path).map_err(|_| ())?;
                let graph = if bytes.as_slice().starts_with(b"WGP2") {
                    open_segmented(path, bytes).map_err(|_| ())?
                } else {
                    open_packed(bytes).map_err(|_| ())?
                };
                if file_name != graph.digest {
                    let _ = write_response(1, CODE_MISMATCH, true, "", "");
                    continue;
                }
                let digest = graph.digest.clone();
                traversals.clear();
                opened = Some(OpenedQuery {
                    graph,
                    path: path.to_owned(),
                    len,
                    modified,
                });
                let mut response = Vec::new();
                response.extend_from_slice(&0u32.to_le_bytes());
                response.extend_from_slice(&CODE_OK.to_le_bytes());
                response.extend_from_slice(digest.as_bytes());
                write_frame(&response)?;
            }
            KIND_QUERY => {
                let Some(opened_query) = opened.as_ref() else {
                    let _ = write_response(1, CODE_NOT_OPEN, true, "", "");
                    continue;
                };
                if closed {
                    let _ = write_response(1, CODE_CLOSED, true, "", "");
                    continue;
                }
                match snapshot_stamp(&opened_query.path) {
                    Ok((len, modified))
                        if len == opened_query.len && modified == opened_query.modified => {}
                    Ok(_) => {
                        let _ = write_response(1, CODE_STALE, true, "", "");
                        continue;
                    }
                    Err(code) => {
                        let _ = write_response(1, code, true, "", "");
                        continue;
                    }
                }
                let graph = &opened_query.graph;
                match decode_query(graph, body) {
                    Ok(request) if request.kind == "traverse" => {
                        match page_traverse(graph, &request, &mut traversals, &mut next_traversal) {
                            Ok((json, cursor, exhausted)) => {
                                write_response(0, CODE_OK, exhausted, &cursor, &json)?;
                            }
                            Err(code) => {
                                let _ = write_response(1, code, true, "", "");
                            }
                        }
                    }
                    Ok(request) => match page(graph, &request) {
                        Ok((json, cursor, exhausted)) => {
                            write_response(0, CODE_OK, exhausted, &cursor, &json)?;
                        }
                        Err(code) => {
                            let _ = write_response(1, code, true, "", "");
                        }
                    },
                    Err(code) => {
                        let _ = write_response(1, code, true, "", "");
                    }
                }
            }
            KIND_CLOSE => {
                closed = true;
                opened = None;
                traversals.clear();
                write_response(0, CODE_OK, true, "", "")?;
            }
            _ => {
                let _ = write_response(1, CODE_UNSUPPORTED, true, "", "");
            }
        }
    }
}

fn decode_query(graph: &PackedGraph, mut body: &[u8]) -> Result<PageRequest, u32> {
    if body.len() < 17 {
        return Err(CODE_PROTOCOL);
    }
    let kind = query_kind(body[0])?;
    body = &body[1..];
    let page_size = read_body_u32(&mut body)?;
    let max_bytes = read_body_u32(&mut body)?;
    let deadline_ms = read_body_u32(&mut body)?;
    let response_limit = if kind == "graph-query" {
        MAX_FRAME
    } else {
        MAX_RESPONSE_BYTES
    };
    if page_size == 0 || page_size > MAX_PAGE || max_bytes < 64 || max_bytes > response_limit {
        return Err(CODE_PROTOCOL);
    }
    let cursor = read_body_text(&mut body)?;
    let extra = read_body_text(&mut body)?;
    if !body.is_empty() {
        return Err(CODE_PROTOCOL);
    }
    let (index, cursor_extra) = parse_cursor(graph, &cursor, kind)?;
    if !cursor.is_empty() && !extra.is_empty() && extra != cursor_extra && kind != "dependencies" {
        return Err(CODE_CURSOR);
    }
    let stored_extra = if cursor.is_empty() {
        extra
    } else {
        cursor_extra
    };
    Ok(PageRequest {
        kind: kind.to_owned(),
        index,
        extra: stored_extra,
        page_size,
        max_bytes,
        deadline: deadline(deadline_ms),
    })
}

fn deadline(milliseconds: u32) -> Option<Instant> {
    if milliseconds == 0 {
        None
    } else {
        Some(Instant::now() + Duration::from_millis(u64::from(milliseconds)))
    }
}

fn read_body_u32(body: &mut &[u8]) -> Result<u32, u32> {
    if body.len() < 4 {
        return Err(CODE_PROTOCOL);
    }
    let value = u32::from_le_bytes(body[0..4].try_into().unwrap());
    *body = &body[4..];
    Ok(value)
}

fn read_body_text(body: &mut &[u8]) -> Result<String, u32> {
    let length = read_body_u32(body)? as usize;
    if body.len() < length {
        return Err(CODE_PROTOCOL);
    }
    let text = std::str::from_utf8(&body[..length])
        .map_err(|_| CODE_PROTOCOL)?
        .to_owned();
    *body = &body[length..];
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture_graph(endpoints: &[(u32, u32)]) -> PackedGraph {
        fixture_graph_with_alternating_relations(endpoints, false)
    }

    fn fixture_graph_with_alternating_relations(
        endpoints: &[(u32, u32)],
        alternating_relations: bool,
    ) -> PackedGraph {
        fixture_graph_with_edge_states(
            endpoints,
            alternating_relations,
            &vec![0; endpoints.len()],
            &vec![0; endpoints.len()],
        )
    }

    fn fixture_graph_with_proof_states(
        endpoints: &[(u32, u32)],
        alternating_relations: bool,
        proof_states: &[u8],
    ) -> PackedGraph {
        fixture_graph_with_edge_states(
            endpoints,
            alternating_relations,
            &vec![0; endpoints.len()],
            proof_states,
        )
    }

    fn fixture_graph_with_edge_states(
        endpoints: &[(u32, u32)],
        alternating_relations: bool,
        edge_states: &[u8],
        proof_states: &[u8],
    ) -> PackedGraph {
        assert_eq!(endpoints.len(), edge_states.len());
        assert_eq!(endpoints.len(), proof_states.len());
        let count = endpoints
            .iter()
            .flat_map(|(from, to)| [*from, *to])
            .max()
            .unwrap_or(0)
            + 1;
        let mut bytes = Vec::new();
        bytes.extend_from_slice(b"WGP1");
        bytes.extend_from_slice(&1u32.to_le_bytes());
        bytes.extend_from_slice(&(count + 15).to_le_bytes());
        for id in 0..count {
            let text = format!("n{id}");
            bytes.extend_from_slice(&(text.len() as u32).to_le_bytes());
            bytes.extend_from_slice(text.as_bytes());
        }
        for text in [
            "imports",
            "structural",
            "service",
            "workspai.graph.identity.portable.v1",
            "{}",
            "current",
            "fact:sample",
            "extracted",
            "observed",
            "sha256",
            "abababababababababababababababababababababababababababababababab",
            "evidence:sample",
            "src/sample.ts",
            "source-file",
            "calls",
        ] {
            bytes.extend_from_slice(&(text.len() as u32).to_le_bytes());
            bytes.extend_from_slice(text.as_bytes());
        }
        bytes.extend_from_slice(&u32::try_from(count).unwrap().to_le_bytes());
        for id in 0..count {
            for value in [id, count + 2, count + 3, count + 4, 0] {
                bytes.extend_from_slice(&u32::try_from(value).unwrap().to_le_bytes());
            }
        }
        bytes.extend_from_slice(&(endpoints.len() as u32).to_le_bytes());
        for (index, (((from, to), edge_state), proof_state)) in endpoints
            .iter()
            .zip(edge_states)
            .zip(proof_states)
            .enumerate()
        {
            let id = format!("e{index}");
            bytes.extend_from_slice(&(id.len() as u32).to_le_bytes());
            bytes.extend_from_slice(id.as_bytes());
            let relation = if alternating_relations && index % 2 == 1 {
                count + 14
            } else {
                count
            };
            for value in [relation, count + 1, *from, *to] {
                bytes.extend_from_slice(&value.to_le_bytes());
            }
            bytes.push(*edge_state); // resolution state
            bytes.extend_from_slice(&1.0f64.to_le_bytes());
            for string_id in [count + 6, count + 7, count + 8] {
                bytes.extend_from_slice(&1u32.to_le_bytes());
                bytes.extend_from_slice(&string_id.to_le_bytes());
            }
            bytes.push(*proof_state); // proof state
            bytes.extend_from_slice(&0u32.to_le_bytes()); // explanation
            bytes.extend_from_slice(&0u32.to_le_bytes()); // proof explanation code
            bytes.extend_from_slice(&1u32.to_le_bytes()); // proof drivers
            let driver = b"query-driver";
            bytes.extend_from_slice(&(driver.len() as u32).to_le_bytes());
            bytes.extend_from_slice(driver);
            bytes.extend_from_slice(&1u32.to_le_bytes()); // evidence
            for string_id in [
                count + 9,
                NONE,
                count + 10,
                count + 11,
                count + 12,
                count + 13,
            ] {
                bytes.extend_from_slice(&string_id.to_le_bytes());
            }
            bytes.extend_from_slice(&0u32.to_le_bytes()); // corroboration groups
            bytes.extend_from_slice(&[0; 12]); // policy id, version, digest
            bytes.extend_from_slice(&u32::try_from(count + 5).unwrap().to_le_bytes());
            bytes.extend_from_slice(&NONE.to_le_bytes());
            bytes.extend_from_slice(&0u32.to_le_bytes()); // evaluated-at id
        }
        bytes.extend_from_slice(&[0; 8]); // unresolved and decisions
        open_packed(SnapshotBytes::Owned(bytes)).expect("fixture")
    }

    fn traverse_request(extra: String, page_size: u32) -> PageRequest {
        PageRequest {
            kind: "traverse".to_owned(),
            index: 0,
            extra,
            page_size,
            max_bytes: MAX_RESPONSE_BYTES,
            deadline: None,
        }
    }

    #[test]
    fn resident_graph_query_matches_the_stateless_rust_contract() {
        let graph = fixture_graph(&[(0, 1), (1, 2)]);
        assert!(graph.query_index.get().is_none());
        let query = json!({
            "kind": "path",
            "subject": "n0",
            "target": "n2",
            "direction": "outgoing",
            "relations": [],
            "minimumProof": "supported",
            "includeDisputed": false,
            "disputeFactIds": [["fact:sample"], ["fact:missing"]],
            "unresolvedCandidateIds": [["n1"], ["outside"]],
            "budget": { "maxDepth": 4, "maxNodes": 16, "maxEdges": 16 },
            "page": { "offset": 0, "size": 100 }
        });
        let resident = graph
            .execute_graph_query(&query.to_string())
            .expect("resident query");
        let request = json!({
            "nodes": (0..graph.node_len())
                .map(|index| serde_json::from_str::<Value>(&graph.node_json(index).expect("node json")).expect("node"))
                .collect::<Vec<_>>(),
            "edges": (0..graph.edge_len())
                .map(|index| {
                    let edge: Value = serde_json::from_str(
                        &graph.edge_json(index).expect("edge json"),
                    )
                    .expect("edge");
                    json!({
                        "id": edge["id"],
                        "from": edge["from"],
                        "to": edge["to"],
                        "relation": edge["relation"],
                        "semantics": edge["semantics"],
                        "state": edge["state"],
                        "proof": edge["proof"]["state"],
                        "confidence": edge["confidence"],
                        "freshness": edge["freshness"]["status"],
                        "facts": edge["facts"],
                        "evidence": edge["proof"]["evidence"],
                    })
                })
                .collect::<Vec<_>>(),
            "query": query,
        });
        let stateless = crate::query_traversal::execute(request.to_string().as_bytes())
            .expect("stateless query");
        assert_eq!(resident, stateless);
        let result: Value = serde_json::from_slice(&resident).expect("response JSON");
        assert_eq!(result["paths"][0]["nodes"], json!(["n0", "n1", "n2"]));
        assert_eq!(result["paths"][0]["edges"], json!(["e0", "e1"]));
        assert_eq!(result["relevantDisputeIndexes"], json!([0]));
        assert_eq!(result["relevantUnresolvedIndexes"], json!([0]));

        let (page_json, _, exhausted) = page(
            &graph,
            &PageRequest {
                kind: "graph-query".to_owned(),
                index: 0,
                extra: query.to_string(),
                page_size: 1,
                max_bytes: MAX_RESPONSE_BYTES,
                deadline: None,
            },
        )
        .expect("resident query page");
        let page_records: Value = serde_json::from_str(&page_json).expect("page JSON");
        assert!(exhausted);
        assert_eq!(page_records.as_array().map(Vec::len), Some(1));
        assert_eq!(page_records[0], result);
    }

    #[test]
    fn repeated_resident_queries_reuse_snapshot_row_heads() {
        let graph = fixture_graph(&[(0, 1), (1, 2)]);
        let query = json!({
            "kind": "related",
            "subject": "n0",
            "direction": "outgoing",
            "relations": ["imports"],
            "minimumProof": "supported",
            "includeDisputed": false,
            "budget": { "maxDepth": 2, "maxNodes": 16, "maxEdges": 16 },
            "page": { "offset": 0, "size": 100 }
        })
        .to_string();
        let first = graph.execute_graph_query(&query).expect("first query");
        let index = graph.query_index.get().expect("resident query index");
        let node_heads = index.nodes.as_ptr();
        let edge_heads = index.edges.as_ptr();
        let second = graph.execute_graph_query(&query).expect("second query");

        assert_eq!(first, second);
        let reused = graph.query_index.get().expect("reused query index");
        assert_eq!(reused.nodes.as_ptr(), node_heads);
        assert_eq!(reused.edges.as_ptr(), edge_heads);
    }

    #[test]
    fn resident_query_scope_masks_are_reused_and_bounded() {
        let graph = fixture_graph(&[(0, 1)]);
        let make_query = |project: String| {
            json!({
                "kind": "related",
                "subject": "n0",
                "direction": "outgoing",
                "relations": ["imports"],
                "minimumProof": "supported",
                "includeDisputed": false,
                "scope": { "kind": "project", "projectIds": [project] },
                "budget": { "maxDepth": 1, "maxNodes": 16, "maxEdges": 16 },
                "page": { "offset": 0, "size": 100 }
            })
        };

        let first_query = make_query("scope-0".to_owned()).to_string();
        graph
            .execute_graph_query(&first_query)
            .expect("scoped resident query");
        let index = graph.query_index.get().expect("query index");
        let (cached_key, cached_ptr) = {
            let cache = index.topology.scope_masks.lock().expect("scope cache");
            assert_eq!(cache.len(), 1);
            (cache[0].0.clone(), cache[0].1.as_ptr())
        };
        graph
            .execute_graph_query(&first_query)
            .expect("repeated scoped query");
        {
            let cache = index.topology.scope_masks.lock().expect("scope cache");
            assert_eq!(cache.len(), 1);
            assert_eq!(cache[0].0, cached_key);
            assert_eq!(cache[0].1.as_ptr(), cached_ptr);
        }

        for project in 1..=8 {
            graph
                .execute_graph_query(&make_query(format!("scope-{project}")).to_string())
                .expect("bounded cached scope query");
        }
        assert_eq!(
            index
                .topology
                .scope_masks
                .lock()
                .expect("scope cache")
                .len(),
            super::super::query_traversal::MAX_SCOPE_MASK_CACHE_ENTRIES
        );

        let unscoped = json!({
            "kind": "related",
            "subject": "n0",
            "direction": "outgoing",
            "relations": ["imports"],
            "minimumProof": "supported",
            "includeDisputed": false,
            "budget": { "maxDepth": 1, "maxNodes": 16, "maxEdges": 16 },
            "page": { "offset": 0, "size": 100 }
        });
        graph
            .execute_graph_query(&unscoped.to_string())
            .expect("unscoped query");
        assert_eq!(
            index
                .topology
                .scope_masks
                .lock()
                .expect("scope cache")
                .len(),
            super::super::query_traversal::MAX_SCOPE_MASK_CACHE_ENTRIES
        );
    }

    #[test]
    fn resident_relation_index_limits_candidate_scan_and_preserves_query_result() {
        let graph =
            fixture_graph_with_alternating_relations(&[(0, 1), (1, 2), (2, 3), (3, 4)], true);
        let index = graph.build_query_index().expect("query index");
        let relations = std::collections::HashSet::from(["calls"]);
        let candidates = index
            .topology
            .relation_candidates(&relations)
            .expect("relation candidates")
            .expect("selective relation index");
        assert_eq!(candidates, vec![1, 3]);

        let query = json!({
            "kind": "path",
            "subject": "n1",
            "target": "n2",
            "direction": "outgoing",
            "relations": ["calls"],
            "minimumProof": "supported",
            "includeDisputed": false,
            "budget": { "maxDepth": 4, "maxNodes": 16, "maxEdges": 16 },
            "page": { "offset": 0, "size": 100 }
        });
        let response = graph
            .execute_graph_query(&query.to_string())
            .expect("resident relation-filtered query");
        let response: Value = serde_json::from_slice(&response).expect("query result JSON");
        assert_eq!(response["totalPaths"], 1);
        assert_eq!(response["paths"][0]["edges"], json!(["e1"]));
    }

    #[test]
    fn resident_proof_index_limits_candidate_scan_and_preserves_query_result() {
        let graph = fixture_graph_with_proof_states(
            &[(0, 1), (1, 2), (2, 3), (3, 4), (4, 5), (5, 6)],
            false,
            &[0, 1, 2, 4, 3, 0], // supported, corroborated, verified, insufficient, disputed
        );
        let mut index = graph.build_query_index().expect("query index");
        let relations = std::collections::HashSet::from(["imports"]);
        let candidates = index
            .topology
            .proof_candidates(3, false)
            .expect("proof candidates")
            .expect("selective proof index");
        assert_eq!(candidates, vec![2]);
        assert_eq!(
            index
                .topology
                .proof_candidates(3, true)
                .expect("disputed proof candidates")
                .expect("selective disputed proof index"),
            vec![2, 4]
        );
        assert_eq!(
            index
                .topology
                .query_candidates(&relations, 3, false)
                .expect("most-selective candidates"),
            Some(vec![2])
        );
        index.topology.has_unresolved_endpoints = true;
        assert_eq!(
            index
                .topology
                .query_candidates(&relations, 3, false)
                .expect("malformed graph uses validating scan"),
            None
        );

        let query = json!({
            "kind": "path",
            "subject": "n2",
            "target": "n3",
            "direction": "outgoing",
            "relations": ["imports"],
            "minimumProof": "verified",
            "includeDisputed": false,
            "budget": { "maxDepth": 4, "maxNodes": 16, "maxEdges": 16 },
            "page": { "offset": 0, "size": 100 }
        });
        let response = graph
            .execute_graph_query(&query.to_string())
            .expect("resident proof-filtered query");
        let response: Value = serde_json::from_slice(&response).expect("query result JSON");
        assert_eq!(response["totalPaths"], 1);
        assert_eq!(response["paths"][0]["edges"], json!(["e2"]));

        let disputed_graph = fixture_graph_with_edge_states(
            &[(0, 1), (1, 2), (2, 3)],
            false,
            &[0, 1, 0],
            &[0, 0, 2],
        );
        let disputed_index = disputed_graph
            .build_query_index()
            .expect("disputed query index");
        assert_eq!(
            disputed_index
                .topology
                .proof_candidates(3, true)
                .expect("disputed edge candidates")
                .expect("disputed edge index"),
            vec![1, 2]
        );
    }

    #[test]
    fn ordinary_snapshot_pages_do_not_allocate_graph_query_indexes() {
        let graph = fixture_graph(&[(0, 1)]);
        assert!(graph.query_index.get().is_none());

        let request = PageRequest {
            kind: "nodes".to_owned(),
            index: 0,
            extra: String::new(),
            page_size: 1,
            max_bytes: MAX_RESPONSE_BYTES,
            deadline: None,
        };
        let (json, _, _) = page(&graph, &request).expect("ordinary node page");
        let nodes: Value = serde_json::from_str(&json).expect("node page JSON");
        assert_eq!(nodes.as_array().map(Vec::len), Some(1));
        assert!(graph.query_index.get().is_none());
    }

    #[test]
    fn query_head_open_rejects_non_json_node_scope() {
        let mut graph = fixture_graph(&[(0, 1)]);
        let scope_string = graph.node_len() as u32 + 4;
        let offset = graph.string_offsets[scope_string as usize] as usize + 4;
        let SnapshotBytes::Owned(bytes) = &mut graph.bytes else {
            panic!("test fixture uses owned bytes");
        };
        bytes[offset..offset + 2].copy_from_slice(b"{ ");

        assert!(graph.build_query_index().is_err());
    }

    #[test]
    fn resident_query_index_caches_duplicate_edge_validation() {
        let mut graph = fixture_graph(&[(0, 1), (1, 2)]);
        let second_edge_at = graph.edges[1].at;
        let SnapshotBytes::Owned(bytes) = &mut graph.bytes else {
            panic!("test fixture uses owned bytes");
        };
        let id_start = second_edge_at + 4;
        bytes[id_start..id_start + 2].copy_from_slice(b"e0");

        let query = json!({
            "kind": "related",
            "subject": "n0",
            "direction": "outgoing",
            "relations": ["imports"],
            "minimumProof": "supported",
            "includeDisputed": false,
            "budget": { "maxDepth": 2, "maxNodes": 16, "maxEdges": 16 },
            "page": { "offset": 0, "size": 100 }
        });
        let first = graph
            .execute_graph_query(&query.to_string())
            .expect("duplicate query response");
        let decoded: Value = serde_json::from_slice(&first).expect("response JSON");
        assert_eq!(decoded["issue"], "GRAPH_QUERY_GRAPH_EDGE_DUPLICATE");
        let index = graph.query_index.get().expect("resident query index");
        assert!(index.topology.duplicate_edges);

        let second = graph
            .execute_graph_query(&query.to_string())
            .expect("repeated duplicate query response");
        assert_eq!(second, first);
    }

    #[test]
    fn resident_query_index_visits_evidence_id_slots_in_wire_order() {
        let graph = fixture_graph(&[(0, 1)]);
        let index = graph.build_query_index().expect("query index");
        let edge_json: Value =
            serde_json::from_str(&graph.edge_json(0).expect("edge json")).expect("edge");
        let expected = edge_json["proof"]["evidence"]
            .as_array()
            .expect("evidence")
            .iter()
            .map(|item| item["id"].as_str().expect("evidence id").to_owned())
            .collect::<Vec<_>>();
        let mut actual = Vec::new();
        graph
            .visit_query_edge_evidence_ids(&index, 0, &mut |position, id| {
                actual.push((position, id.to_owned()));
                Ok(())
            })
            .expect("evidence id slots");
        assert_eq!(
            actual,
            expected
                .into_iter()
                .enumerate()
                .map(|(position, id)| (position, id))
                .collect::<Vec<_>>()
        );
    }

    #[test]
    fn resident_query_index_caches_canonical_edge_order() {
        let mut graph = fixture_graph(&[(0, 1), (1, 2)]);
        let edge_offsets = graph
            .edges
            .iter()
            .map(|edge| edge.at + 4)
            .collect::<Vec<_>>();
        let SnapshotBytes::Owned(bytes) = &mut graph.bytes else {
            panic!("test fixture uses owned bytes");
        };
        bytes[edge_offsets[0]..edge_offsets[0] + 2].copy_from_slice(b"z0");
        bytes[edge_offsets[1]..edge_offsets[1] + 2].copy_from_slice(b"a1");

        let index = graph.build_query_index().expect("query index");
        assert_eq!(index.topology.edge_order, vec![1, 0]);
    }

    #[test]
    fn resident_query_index_builds_bounded_csr_adjacency_in_canonical_order() {
        let graph = fixture_graph(&[(0, 1), (0, 2), (2, 1)]);
        let index = graph.build_query_index().expect("query index");
        assert_eq!(index.topology.outgoing_offsets, vec![0, 2, 2, 3]);
        assert_eq!(index.topology.outgoing_edges, vec![0, 1, 2]);
        assert_eq!(index.topology.incoming_offsets, vec![0, 0, 2, 3]);
        assert_eq!(index.topology.incoming_edges, vec![0, 2, 1]);
    }

    #[test]
    fn resident_query_csr_matches_stateless_incoming_and_bidirectional_walks() {
        let graph = fixture_graph(&[(0, 1), (1, 2)]);
        for direction in ["incoming", "both"] {
            let query = json!({
                "kind": "related",
                "subject": "n1",
                "direction": direction,
                "relations": ["imports"],
                "minimumProof": "supported",
                "includeDisputed": false,
                "budget": { "maxDepth": 1, "maxNodes": 16, "maxEdges": 16 },
                "page": { "offset": 0, "size": 100 }
            });
            let resident = graph
                .execute_graph_query(&query.to_string())
                .expect("resident query");
            let index = graph.query_index.get().expect("resident index");
            let nodes = (0..graph.node_len())
                .map(|node| graph.query_node(index, node).expect("node"))
                .collect::<Vec<_>>();
            let edges = (0..graph.edge_len())
                .map(|edge| graph.query_edge(index, edge).expect("edge"))
                .collect::<Vec<_>>();
            let stateless = crate::query_traversal::execute_records(&query, &nodes, &edges)
                .expect("stateless query");
            let mut resident_value: Value = serde_json::from_slice(&resident).expect("resident");
            let mut stateless_value: Value = serde_json::from_slice(&stateless).expect("stateless");
            resident_value
                .as_object_mut()
                .unwrap()
                .remove("evidenceReferences");
            resident_value
                .as_object_mut()
                .unwrap()
                .remove("evidenceTruncated");
            stateless_value
                .as_object_mut()
                .unwrap()
                .remove("evidenceReferences");
            stateless_value
                .as_object_mut()
                .unwrap()
                .remove("evidenceTruncated");
            assert_eq!(resident_value, stateless_value);
            let decoded: Value = serde_json::from_slice(&resident).expect("response");
            let paths = decoded["paths"].as_array().expect("paths");
            let path_nodes = paths
                .iter()
                .map(|path| path["nodes"].clone())
                .collect::<Vec<_>>();
            assert!(path_nodes.contains(&json!(["n1", "n0"])));
            if direction == "both" {
                assert!(path_nodes.contains(&json!(["n1", "n2"])));
            } else {
                assert_eq!(path_nodes.len(), 1);
            }
        }
    }

    #[test]
    fn resident_bidirectional_csr_merges_by_canonical_edge_order() {
        let mut graph = fixture_graph(&[(0, 1), (1, 2)]);
        let edge_offsets = graph
            .edges
            .iter()
            .map(|edge| edge.at + 4)
            .collect::<Vec<_>>();
        let SnapshotBytes::Owned(bytes) = &mut graph.bytes else {
            panic!("test fixture uses owned bytes");
        };
        bytes[edge_offsets[0]..edge_offsets[0] + 2].copy_from_slice(b"z0");
        bytes[edge_offsets[1]..edge_offsets[1] + 2].copy_from_slice(b"a1");

        let query = json!({
            "kind": "related",
            "subject": "n1",
            "direction": "both",
            "relations": ["imports"],
            "minimumProof": "supported",
            "includeDisputed": false,
            "budget": { "maxDepth": 1, "maxNodes": 16, "maxEdges": 1 },
            "page": { "offset": 0, "size": 100 }
        });
        let resident = graph
            .execute_graph_query(&query.to_string())
            .expect("resident query");
        let index = graph.query_index.get().expect("resident query index");
        let nodes = (0..graph.node_len())
            .map(|node| graph.query_node(index, node).expect("node"))
            .collect::<Vec<_>>();
        let edges = (0..graph.edge_len())
            .map(|edge| graph.query_edge(index, edge).expect("edge"))
            .collect::<Vec<_>>();
        let stateless = crate::query_traversal::execute_records(&query, &nodes, &edges)
            .expect("stateless query");
        let mut resident_value: Value = serde_json::from_slice(&resident).expect("resident");
        let mut stateless_value: Value = serde_json::from_slice(&stateless).expect("stateless");
        resident_value
            .as_object_mut()
            .unwrap()
            .remove("evidenceReferences");
        resident_value
            .as_object_mut()
            .unwrap()
            .remove("evidenceTruncated");
        stateless_value
            .as_object_mut()
            .unwrap()
            .remove("evidenceReferences");
        stateless_value
            .as_object_mut()
            .unwrap()
            .remove("evidenceTruncated");
        assert_eq!(resident_value, stateless_value);
        let result: Value = serde_json::from_slice(&resident).expect("response");
        assert_eq!(result["paths"][0]["edges"][0], "a1");
        assert_eq!(result["truncationReasons"], json!(["edges"]));
    }

    #[test]
    fn resident_graph_query_rejects_malformed_query_payload() {
        let graph = fixture_graph(&[(0, 1)]);
        assert_eq!(graph.execute_graph_query("{broken"), Err(CODE_PROTOCOL));
    }

    #[test]
    fn traversal_retains_one_adjacency_expansion_across_pages() {
        let graph = fixture_graph(&(1..129).map(|to| (0, to)).collect::<Vec<_>>());
        let mut states = HashMap::new();
        let mut next_state = 1;
        let mut request = traverse_request("n0\n1\n*\nout".to_owned(), 1);
        let mut ids = Vec::new();
        loop {
            let (json, cursor, exhausted) =
                page_traverse(&graph, &request, &mut states, &mut next_state).expect("page");
            let page: Vec<serde_json::Value> = serde_json::from_str(&json).expect("json");
            ids.extend(
                page.iter()
                    .map(|edge| edge["id"].as_str().unwrap().to_owned()),
            );
            if exhausted {
                break;
            }
            let state = states.values().next().unwrap();
            assert_eq!(state.adjacency_expansions, 1);
            assert_eq!(state.active_neighbors.as_ref().unwrap().len(), 128);
            request.extra = parse_cursor(&graph, &cursor, "traverse").unwrap().1;
        }
        assert_eq!(
            ids,
            (0..128)
                .map(|index| format!("e{index}"))
                .collect::<Vec<_>>()
        );
        assert!(states.is_empty());
    }

    #[test]
    fn traversal_adjacency_deduplicates_self_edges_and_rejects_invalid_indexes() {
        let mut graph = fixture_graph(&[(0, 0), (0, 1), (1, 0)]);
        // Segmented adjacency retains outgoing order then unseen incoming order.
        let mut adjacency = Vec::new();
        for values in [&[0u32, 1][..], &[0u32, 2][..]] {
            adjacency.extend_from_slice(&(values.len() as u32).to_le_bytes());
            for value in values {
                adjacency.extend_from_slice(&value.to_le_bytes());
            }
        }
        graph.adjacency_offsets = vec![0];
        graph.adjacency = Some(SnapshotBytes::Owned(adjacency));
        assert_eq!(adjacent(&graph, "both", 0, "*").unwrap(), vec![0, 1, 2]);
        graph.adjacency = Some(SnapshotBytes::Owned(vec![
            1, 0, 0, 0, 255, 0, 0, 0, 0, 0, 0, 0,
        ]));
        assert_eq!(adjacent(&graph, "both", 0, "*"), Err(CODE_PROTOCOL));
        graph.adjacency = Some(SnapshotBytes::Owned(vec![255, 255, 255, 255]));
        assert_eq!(adjacent(&graph, "both", 0, "*"), Err(CODE_PROTOCOL));
    }

    #[test]
    fn traversal_neighbor_cap_fails_closed_and_releases_state() {
        let graph = fixture_graph(&vec![(0, 0); MAX_TRAVERSAL_NEIGHBORS + 1]);
        let mut states = HashMap::new();
        let mut next_state = 1;
        let request = traverse_request("n0\n1\n*\nout".to_owned(), 1);
        assert_eq!(
            page_traverse(&graph, &request, &mut states, &mut next_state),
            Err(CODE_LIMIT)
        );
        assert!(states.is_empty());
    }

    #[test]
    fn cursor_rejects_unbound_trailing_fields() {
        let graph = fixture_graph(&[(0, 1)]);
        let cursor = cursor_text(&graph, "nodes", 1, "");
        assert!(parse_cursor(&graph, &(cursor + "\tignored"), "nodes").is_err());
    }

    #[test]
    fn empty_snapshot_has_no_pages() {
        let mut bytes = Vec::new();
        bytes.extend_from_slice(b"WGP1");
        bytes.extend_from_slice(&1u32.to_le_bytes());
        bytes.extend_from_slice(&1u32.to_le_bytes());
        bytes.extend_from_slice(&0u32.to_le_bytes());
        bytes.extend_from_slice(&0u32.to_le_bytes());
        bytes.extend_from_slice(&0u32.to_le_bytes());
        bytes.extend_from_slice(&0u32.to_le_bytes());
        bytes.extend_from_slice(&0u32.to_le_bytes());
        let graph = open_packed(SnapshotBytes::Owned(bytes)).expect("packed");
        assert!(graph.node_offsets.is_empty());
        assert!(graph.edges.is_empty());
        assert!(graph.orphan_indexes().is_empty());
    }
}
