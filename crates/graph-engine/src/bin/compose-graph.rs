//! Full-composition session.
//!
//! Framed stdin, one fixed response frame, and two artifact files named by
//! the header. Canonical fact strings are spilled and removed. A panic still
//! writes a rejection frame when the runtime can unwind.

use std::io::{self, Read, Write};
use std::panic;
use std::process::exit;

use workspai_graph_engine::{
    diag_build_wall_begin, diag_build_wall_end, diag_emit_stderr_line, diag_record_bucket_ms,
    diag_session_reset, diag_time, hex32, read_build_membership_table, ComposeFailure,
    ComposeOutput, ComposeRequest, Composer, LineageSpec, RelationSpec, ResidentEngine,
    ResidentFact, ResidentPartition, RustDiagBucket, SessionPartitionWal, Sha256,
};

const KIND_HEADER: u8 = 1;
const KIND_COMPACT: u8 = 2;
const KIND_CANONICAL: u8 = 3;
const KIND_VALID_UNTIL: u8 = 4;
const KIND_FINISH: u8 = 5;
const RESPONSE_BYTES: u32 = 248;
const MAX_FRAME: u32 = 32 * 1024 * 1024;
const MAX_INPUT: u64 = 512 * 1024 * 1024;
const BUILD_IDENTITY: &str = concat!(
    "workspai.graph.compose-build.v1\t",
    env!("WORKSPAI_GRAPH_BUILD_RUSTC"),
    "\t",
    env!("WORKSPAI_GRAPH_BUILD_TARGET"),
    "\t",
    env!("WORKSPAI_GRAPH_NATIVE_SOURCE_DIGEST"),
    "\t2\tworkspai.graph.partition-journal.v1\tworkspai.graph.native-snapshot.v1",
    "\nworkspai.graph.compose-build.end.v1"
);

fn main() {
    let mut args = std::env::args();
    let _argv0 = args.next();
    let command = args.next();
    if command.as_deref() == Some("snapshot-read") {
        let Some(spool_root) = args.next() else {
            exit(2)
        };
        if args.next().is_some() {
            exit(2);
        }
        let result = workspai_graph_engine::serve_snapshot_json_stream(
            io::stdin().lock(),
            io::BufWriter::new(io::stdout().lock()),
            std::path::Path::new(&spool_root),
        );
        exit(match result {
            Ok(()) => 0,
            Err(
                workspai_graph_engine::SnapshotStreamError::Input
                | workspai_graph_engine::SnapshotStreamError::Limit,
            ) => 1,
            Err(workspai_graph_engine::SnapshotStreamError::Io) => 2,
        });
    }
    if command.as_deref() == Some("snapshot-hash") {
        let mut bytes = Vec::new();
        let mut chunk = [0u8; 65536];
        let mut input = io::stdin().lock();
        let result = (|| {
            loop {
                let count = input.read(&mut chunk).map_err(|_| ())?;
                if count == 0 {
                    break;
                }
                if bytes.len() + count > workspai_graph_engine::MAX_SNAPSHOT_BYTES {
                    return Err(());
                }
                bytes.extend_from_slice(&chunk[..count]);
            }
            workspai_graph_engine::hash_workspace_snapshot(&bytes)
        })();
        match result {
            Ok(digest) => {
                println!("workspai.graph.snapshot-hash.v1\t{digest}");
                exit(0);
            }
            Err(()) => exit(1),
        }
    }
    if command.as_deref() == Some("identity") {
        println!("{}", BUILD_IDENTITY.lines().next().unwrap_or_default());
        exit(0);
    }
    if command.as_deref() == Some("query") {
        let code = match workspai_graph_engine::serve_packed_queries() {
            Ok(()) => 0,
            Err(()) => 1,
        };
        exit(code);
    }
    if command.as_deref() == Some("session") {
        let code = match serve_partition_session() {
            Ok(()) => 0,
            Err(()) => 1,
        };
        exit(code);
    }
    let result = panic::catch_unwind(run);
    match result {
        Ok(Ok(())) => exit(0),
        Ok(Err(code)) => {
            let _ = write_response(1, code, &empty_output(), 0, 0);
            exit(0);
        }
        Err(_) => {
            let _ = write_response(1, 14, &empty_output(), 0, 0);
            exit(0);
        }
    }
}

fn run() -> Result<(), u32> {
    let stdin = io::stdin();
    let mut input = stdin.lock();
    let mut total = 0u64;
    let mut header: Option<ComposeRequest> = None;
    let mut composer: Option<Composer> = None;
    let mut saw_finish = false;
    let mut ack_seq = 0u32;
    loop {
        let length = match read_u32(&mut input) {
            Ok(value) => value,
            Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => break,
            Err(_) => return Err(1),
        };
        if length == 0 || length > MAX_FRAME {
            return Err(2);
        }
        total = total.saturating_add(length as u64);
        if total > MAX_INPUT {
            return Err(8);
        }
        let mut payload = vec![0u8; length as usize];
        input.read_exact(&mut payload).map_err(|_| 3u32)?;
        let kind = *payload.first().ok_or(2u32)?;
        let body = &payload[1..];
        if saw_finish {
            return Err(6);
        }
        match kind {
            KIND_HEADER => {
                if header.is_some() {
                    return Err(7);
                }
                let request = read_header(body)?;
                composer = Some(Composer::new(request.fact_count).map_err(failure_code)?);
                header = Some(request);
                write_ack(ack_seq, 0, 2)?;
                ack_seq = ack_seq.saturating_add(1);
            }
            KIND_COMPACT => {
                let composer = composer.as_mut().ok_or(13u32)?;
                if body.len() < 4 {
                    return Err(4);
                }
                let base = u32::from_le_bytes(body[0..4].try_into().map_err(|_| 4u32)?);
                let facts = composer
                    .ingest_compact(base, &body[4..])
                    .map_err(failure_code)?;
                write_ack(ack_seq, facts, 2)?;
                ack_seq = ack_seq.saturating_add(1);
            }
            KIND_CANONICAL => {
                let composer = composer.as_mut().ok_or(13u32)?;
                let (index, text) = read_indexed_string(body)?;
                composer
                    .ingest_canonical(index, &text)
                    .map_err(failure_code)?;
                write_ack(ack_seq, 1, 2)?;
                ack_seq = ack_seq.saturating_add(1);
            }
            KIND_VALID_UNTIL => {
                let composer = composer.as_mut().ok_or(13u32)?;
                let (index, text) = read_indexed_string(body)?;
                composer
                    .set_valid_until(index, &text)
                    .map_err(failure_code)?;
                write_ack(ack_seq, 0, 2)?;
                ack_seq = ack_seq.saturating_add(1);
            }
            KIND_FINISH => {
                if header.is_none() || !body.is_empty() {
                    return Err(13);
                }
                saw_finish = true;
            }
            _ => return Err(13),
        }
        if saw_finish {
            break;
        }
    }
    if !saw_finish {
        return Err(5);
    }
    match read_u32(&mut input) {
        Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => {}
        Ok(_) => return Err(6),
        Err(_) => return Err(1),
    }
    let request = header.ok_or(13u32)?;
    let composer = composer.ok_or(13u32)?;
    let output = composer.finish(&request).map_err(failure_code)?;
    let packed_digest = hash_file(&request.packed_path).map_err(|_| 1u32)?;
    let (rss, known) = peak_rss();
    write_response(0, 0, &output, rss, known).map_err(|_| 1u32)?;
    write_quality(&output, &packed_digest).map_err(|_| 1u32)?;
    Ok(())
}

fn write_ack(seq: u32, facts: u32, stage: u32) -> Result<(), u32> {
    let mut payload = Vec::with_capacity(13);
    payload.push(0xA1);
    payload.extend_from_slice(&seq.to_le_bytes());
    payload.extend_from_slice(&facts.to_le_bytes());
    payload.extend_from_slice(&stage.to_le_bytes());
    write_frame(&payload).map_err(|_| 1u32)
}

fn write_quality(output: &ComposeOutput, packed_digest: &str) -> Result<(), ()> {
    let mut payload = Vec::with_capacity(4 + 12 * 4 + 64);
    payload.extend_from_slice(b"WQRY");
    for value in [
        output.proof_supported,
        output.proof_corroborated,
        output.proof_verified,
        output.proof_disputed,
        output.proof_insufficient,
        output.proof_unresolved,
        output.decisions_accepted,
        output.decisions_rejected,
        output.decisions_disputed,
        output.decisions_unresolved,
        output.orphans,
        output.stale_facts,
    ] {
        payload.extend_from_slice(&value.to_le_bytes());
    }
    payload.extend_from_slice(packed_digest.as_bytes());
    payload.extend_from_slice(&output.orphan_truncated.to_le_bytes());
    let record_len = u32::try_from(output.orphan_records.len()).map_err(|_| ())?;
    payload.extend_from_slice(&record_len.to_le_bytes());
    payload.extend_from_slice(&output.orphan_records);
    write_frame(&payload)
}

fn hash_file(path: &str) -> io::Result<String> {
    let mut file = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 1024 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hex32(&hasher.finish()))
}

fn failure_code(error: ComposeFailure) -> u32 {
    match error {
        ComposeFailure::Limit => 8,
        ComposeFailure::Index => 4,
        ComposeFailure::Parse => 10,
        ComposeFailure::Io => 1,
        ComposeFailure::Protocol => 13,
    }
}

fn empty_output() -> ComposeOutput {
    ComposeOutput {
        fact_digest: "0".repeat(64),
        content_digest: "0".repeat(64),
        facts: 0,
        nodes: 0,
        edges: 0,
        packed_bytes: 0,
        canonical_bytes: 0,
        spill_bytes: 0,
        retained_canonical_bytes: 0,
        decisions: 0,
        unresolved: 0,
        proof_supported: 0,
        proof_corroborated: 0,
        proof_verified: 0,
        proof_disputed: 0,
        proof_insufficient: 0,
        proof_unresolved: 0,
        decisions_accepted: 0,
        decisions_rejected: 0,
        decisions_disputed: 0,
        decisions_unresolved: 0,
        orphans: 0,
        orphan_truncated: 0,
        orphan_records: Vec::new(),
        stale_facts: 0,
        ingest_ms: 0,
        digest_ms: 0,
        edge_ms: 0,
        publish_ms: 0,
        affected_facts: 0,
        parsed_facts: 0,
    }
}

fn write_response(
    status: u32,
    code: u32,
    output: &ComposeOutput,
    rss: u64,
    rss_known: u32,
) -> Result<(), ()> {
    let mut payload = Vec::with_capacity(RESPONSE_BYTES as usize);
    payload.extend_from_slice(&status.to_le_bytes());
    payload.extend_from_slice(&code.to_le_bytes());
    payload.extend_from_slice(&digest_bytes(&output.fact_digest));
    payload.extend_from_slice(&digest_bytes(&output.content_digest));
    for value in [
        output.facts,
        output.nodes,
        output.edges,
        output.packed_bytes,
        output.canonical_bytes,
        output.spill_bytes,
        output.retained_canonical_bytes,
        rss,
        output.ingest_ms,
        output.digest_ms,
        output.edge_ms,
        output.publish_ms,
    ] {
        payload.extend_from_slice(&value.to_le_bytes());
    }
    payload.extend_from_slice(&rss_known.to_le_bytes());
    payload.extend_from_slice(&output.decisions.to_le_bytes());
    payload.extend_from_slice(&output.unresolved.to_le_bytes());
    payload.extend_from_slice(&0u32.to_le_bytes());
    if payload.len() != RESPONSE_BYTES as usize {
        return Err(());
    }
    write_frame(&payload)
}

fn digest_bytes(value: &str) -> [u8; 64] {
    let mut bytes = [b'0'; 64];
    let source = value.as_bytes();
    if source.len() == 64 && source.iter().all(|byte| byte.is_ascii_hexdigit()) {
        bytes.copy_from_slice(source);
    }
    bytes
}

fn write_frame(payload: &[u8]) -> Result<(), ()> {
    let mut stdout = io::stdout().lock();
    let length = u32::try_from(payload.len()).map_err(|_| ())?;
    stdout.write_all(&length.to_le_bytes()).map_err(|_| ())?;
    stdout.write_all(payload).map_err(|_| ())?;
    stdout.flush().map_err(|_| ())
}

fn read_header(mut body: &[u8]) -> Result<ComposeRequest, u32> {
    let protocol = read_body_u32(&mut body)?;
    if protocol != 2 {
        return Err(3);
    }
    let fact_count = read_body_u32(&mut body)?;
    let range_count = read_body_u32(&mut body)?;
    let mut ranges = Vec::with_capacity(range_count as usize);
    for _ in 0..range_count {
        ranges.push((read_body_u32(&mut body)?, read_body_u32(&mut body)?));
    }
    if body.len() < 8 {
        return Err(13);
    }
    let mut confidence_bytes = [0u8; 8];
    confidence_bytes.copy_from_slice(&body[..8]);
    body = &body[8..];
    let minimum_confidence = f64::from_le_bytes(confidence_bytes);
    if body.len() < 2 {
        return Err(13);
    }
    let inferred_reject = body[0] == 1;
    let unknown_freshness_reject = body[1] == 1;
    body = &body[2..];
    let max_edges = read_body_u32(&mut body)?;
    let evaluated_at = read_body_string(&mut body)?;
    let architecture_epoch = read_body_string(&mut body)?;
    let graph_version = read_body_string(&mut body)?;
    let schema_id = read_body_string(&mut body)?;
    let schema_version = read_body_string(&mut body)?;
    let ontology_id = read_body_string(&mut body)?;
    let ontology_version = read_body_string(&mut body)?;
    let canonical_path = read_body_string(&mut body)?;
    let packed_path = read_body_string(&mut body)?;
    let entity_count = read_body_u32(&mut body)?;
    let mut entities = Vec::with_capacity(entity_count as usize);
    for _ in 0..entity_count {
        entities.push((read_body_string(&mut body)?, read_body_string(&mut body)?));
    }
    let relation_count = read_body_u32(&mut body)?;
    let mut relations = Vec::with_capacity(relation_count as usize);
    for _ in 0..relation_count {
        relations.push(RelationSpec {
            kind: read_body_string(&mut body)?,
            semantics: read_body_string(&mut body)?,
            subject_families: read_string_list(&mut body)?,
            object_families: read_string_list(&mut body)?,
            authorities: read_string_list(&mut body)?,
            policy_id: read_body_string(&mut body)?,
            policy_version: read_body_string(&mut body)?,
        });
    }
    let functional = read_string_list(&mut body)?;
    if body.len() < 64 * 5 {
        return Err(13);
    }
    let mut digests = [
        String::new(),
        String::new(),
        String::new(),
        String::new(),
        String::new(),
    ];
    for digest in &mut digests {
        let text = std::str::from_utf8(&body[..64]).map_err(|_| 13u32)?;
        if text.len() != 64 || !text.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(13);
        }
        *digest = text.to_owned();
        body = &body[64..];
    }
    let lineage_count = read_body_u32(&mut body)?;
    let mut lineages = Vec::with_capacity(lineage_count as usize);
    for _ in 0..lineage_count {
        lineages.push(LineageSpec {
            fact_id: read_body_string(&mut body)?,
            derivation: read_body_string(&mut body)?,
            roots: read_string_list(&mut body)?,
            parents: read_string_list(&mut body)?,
        });
    }
    if !body.is_empty() {
        return Err(6);
    }
    Ok(ComposeRequest {
        fact_count,
        ranges,
        minimum_confidence,
        inferred_reject,
        unknown_freshness_reject,
        max_edges,
        evaluated_at,
        architecture_epoch,
        graph_version,
        schema_id,
        schema_version,
        ontology_id,
        ontology_version,
        entities,
        relations,
        functional,
        digests,
        lineages,
        canonical_path,
        packed_path,
    })
}

const SESSION_BEGIN: u8 = 1;
const SESSION_UPSERT: u8 = 2;
const SESSION_REMOVE: u8 = 3;
const SESSION_COMMIT: u8 = 4;
const SESSION_ABORT: u8 = 5;
const SESSION_GEN_BEGIN: u8 = 10;
const SESSION_GEN_UPSERT: u8 = 11;
const SESSION_GEN_REMOVE: u8 = 12;
const SESSION_GEN_COMMIT: u8 = 13;
const SESSION_GEN_ABORT: u8 = 14;
const SESSION_BUILD_BEGIN: u8 = 20;
const SESSION_BUILD_ABORT: u8 = 21;
const SESSION_BUILD_PREPARE: u8 = 22;
const SESSION_BUILD_FINALIZE: u8 = 23;
const SESSION_TRANSPORT_FLUSH: u8 = 24;
const SESSION_BUILD_MEMBERSHIP: u8 = 25;
/// Host is recovering from the Node journal. Rust WAL must not append.
const SESSION_REPLAY_BEGIN: u8 = 26;
/// Journal replay finished. Checkpoint/reset WAL, then resume durable appends.
const SESSION_REPLAY_END: u8 = 27;

#[derive(Clone)]
struct SessionFact {
    compact: Option<Vec<u8>>,
    canonical: Option<String>,
    valid_until: Option<String>,
}

#[derive(Clone)]
struct SessionPartition {
    sequence: u64,
    facts: Vec<SessionFact>,
    digest: [u8; 32],
    dirty: bool,
    provider_id: String,
    source_identity: String,
    source_digest: String,
    metadata: String,
}

struct SessionUpsert {
    id: String,
    provider_id: String,
    source_identity: String,
    source_digest: String,
    metadata: String,
    facts: Vec<SessionFact>,
}

struct ActiveGeneration {
    id: String,
    source_scope_key: String,
    provider_id: String,
    previous_digest: String,
    members: std::collections::BTreeMap<String, SessionPartition>,
    removes: Vec<String>,
}

fn anonymous_staging_generation() -> ActiveGeneration {
    ActiveGeneration {
        id: String::new(),
        source_scope_key: String::new(),
        provider_id: String::new(),
        previous_digest: String::new(),
        members: std::collections::BTreeMap::new(),
        removes: Vec::new(),
    }
}

fn build_staging_allowed(build_overlay: &Option<BuildOverlay>, build_prepared: bool) -> bool {
    build_overlay.is_some() && !build_prepared
}

/// Copy-on-write build delta. Committed partitions are untouched until a successful
/// session commit applies this overlay.
struct BuildOverlay {
    upserts: std::collections::BTreeMap<String, SessionPartition>,
    removes: std::collections::BTreeSet<String>,
    scopes: std::collections::HashMap<String, Vec<String>>,
}

impl BuildOverlay {
    fn empty() -> Self {
        Self {
            upserts: std::collections::BTreeMap::new(),
            removes: std::collections::BTreeSet::new(),
            scopes: std::collections::HashMap::new(),
        }
    }
}

fn build_overlay_changes_state(
    partitions: &std::collections::BTreeMap<String, SessionPartition>,
    overlay: Option<&BuildOverlay>,
) -> bool {
    let Some(overlay) = overlay else {
        return false;
    };
    if overlay.removes.iter().any(|partition_id| {
        partitions
            .get(partition_id)
            .map(|partition| !partition.facts.is_empty())
            .unwrap_or(false)
    }) {
        return true;
    }
    if overlay.upserts.iter().any(|(partition_id, candidate)| {
        partitions
            .get(partition_id)
            .map(|committed| {
                committed.digest != candidate.digest
                    && (!committed.facts.is_empty() || !candidate.facts.is_empty())
            })
            .unwrap_or(!candidate.facts.is_empty())
    }) {
        return true;
    }
    false
}

fn overlay_partition<'a>(
    committed: &'a std::collections::BTreeMap<String, SessionPartition>,
    overlay: &'a BuildOverlay,
    id: &str,
) -> Option<&'a SessionPartition> {
    if overlay.removes.contains(id) {
        return None;
    }
    if let Some(partition) = overlay.upserts.get(id) {
        return Some(partition);
    }
    committed.get(id)
}

fn overlay_scope_ids<'a>(
    committed: &'a std::collections::HashMap<String, Vec<String>>,
    overlay: &'a BuildOverlay,
    scope_key: &str,
) -> &'a [String] {
    if let Some(ids) = overlay.scopes.get(scope_key) {
        return ids.as_slice();
    }
    committed
        .get(scope_key)
        .map(|ids| ids.as_slice())
        .unwrap_or(&[])
}

fn generation_scope_digest_overlay(
    committed: &std::collections::BTreeMap<String, SessionPartition>,
    overlay: &BuildOverlay,
    ids: &[String],
) -> String {
    let mut ordered: Vec<&String> = ids.iter().collect();
    ordered.sort();
    let mut hasher = Sha256::new();
    for id in ordered {
        if let Some(partition) = overlay_partition(committed, overlay, id) {
            hasher.update(id.as_bytes());
            hasher.update(&[0]);
            hasher.update(&partition.digest);
            hasher.update(&[0]);
        }
    }
    hex32(&hasher.finish())
}

fn ensure_build_overlay(build_overlay: &mut Option<BuildOverlay>) {
    if build_overlay.is_none() {
        *build_overlay = Some(BuildOverlay::empty());
    }
}

fn finalize_active_generation(
    mut active: ActiveGeneration,
    declared_members: Vec<(String, [u8; 32])>,
    partitions: &std::collections::BTreeMap<String, SessionPartition>,
    scope_partitions: &std::collections::HashMap<String, Vec<String>>,
    build_overlay: &mut Option<BuildOverlay>,
    generation_dirty: &mut bool,
) -> Result<(), ()> {
    if !active.previous_digest.is_empty() {
        let prior = if let Some(overlay) = build_overlay.as_ref() {
            let ids = overlay_scope_ids(&scope_partitions, overlay, &active.source_scope_key);
            generation_scope_digest_overlay(partitions, overlay, ids)
        } else {
            scope_partitions
                .get(&active.source_scope_key)
                .map(|ids| generation_scope_digest(partitions, ids))
                .unwrap_or_default()
        };
        if prior != active.previous_digest {
            return reject_session(15);
        }
    }
    let mut final_members: std::collections::BTreeMap<String, SessionPartition> =
        std::collections::BTreeMap::new();
    if declared_members.is_empty() {
        final_members = active.members;
    } else {
        for (id, digest) in declared_members {
            if let Some(member) = active.members.remove(&id) {
                if member.digest != digest {
                    return reject_session(20);
                }
                final_members.insert(id, member);
                continue;
            }
            let existing = if let Some(overlay) = build_overlay.as_ref() {
                overlay_partition(partitions, overlay, &id).cloned()
            } else {
                partitions.get(&id).cloned()
            };
            let Some(existing) = existing else {
                return reject_session(21);
            };
            if existing.digest != digest {
                return reject_session(22);
            }
            if existing.provider_id != active.provider_id {
                return reject_session(32);
            }
            final_members.insert(id, existing);
        }
        if !active.members.is_empty() {
            return reject_session(23);
        }
    }
    ensure_build_overlay(build_overlay);
    let stale_ids: Vec<String> = overlay_scope_ids(
        scope_partitions,
        build_overlay.as_ref().expect("overlay"),
        &active.source_scope_key,
    )
    .to_vec();
    let overlay = build_overlay.as_mut().expect("overlay");
    for stale_id in stale_ids {
        if !final_members.contains_key(&stale_id) {
            overlay_remove(overlay, &stale_id);
            *generation_dirty = true;
        }
    }
    for remove_id in active.removes {
        overlay_remove(overlay, &remove_id);
        *generation_dirty = true;
    }
    let mut committed_ids = Vec::with_capacity(final_members.len());
    for (id, member) in final_members {
        let dirty = overlay_partition(partitions, overlay, &id)
            .map(|partition| partition.digest != member.digest)
            .unwrap_or(true);
        if dirty {
            *generation_dirty = true;
        }
        committed_ids.push(id.clone());
        overlay_insert(overlay, id, member);
    }
    overlay
        .scopes
        .insert(active.source_scope_key, committed_ids);
    Ok(())
}

fn overlay_remove(overlay: &mut BuildOverlay, id: &str) {
    overlay.removes.insert(id.to_string());
    overlay.upserts.remove(id);
}

fn overlay_insert(overlay: &mut BuildOverlay, id: String, partition: SessionPartition) {
    overlay.removes.remove(&id);
    overlay.upserts.insert(id, partition);
}

fn collect_compose_partition_refs<'a>(
    committed: &'a std::collections::BTreeMap<String, SessionPartition>,
    overlay: Option<&'a BuildOverlay>,
) -> Vec<(&'a String, &'a SessionPartition)> {
    let mut ids: std::collections::BTreeSet<String> = committed.keys().cloned().collect();
    if let Some(overlay) = overlay {
        for id in &overlay.removes {
            ids.remove(id);
        }
        for id in overlay.upserts.keys() {
            ids.insert(id.clone());
        }
    }
    let mut ordered = Vec::new();
    for id in ids {
        if let Some(overlay) = overlay {
            if overlay.removes.contains(&id) {
                continue;
            }
            if let Some((key, partition)) = overlay.upserts.get_key_value(&id) {
                ordered.push((key, partition));
                continue;
            }
        }
        if let Some((key, partition)) = committed.get_key_value(&id) {
            ordered.push((key, partition));
        }
    }
    ordered.sort_by_key(|(_, partition)| partition.sequence);
    ordered
}

fn apply_build_overlay(
    partitions: &mut std::collections::BTreeMap<String, SessionPartition>,
    scope_partitions: &mut std::collections::HashMap<String, Vec<String>>,
    overlay: BuildOverlay,
) {
    for id in overlay.removes {
        partitions.remove(&id);
    }
    for (id, partition) in overlay.upserts {
        partitions.insert(id, partition);
    }
    for (scope, ids) in overlay.scopes {
        scope_partitions.insert(scope, ids);
    }
}

fn reject_session(code: u32) -> Result<(), ()> {
    let mut payload = Vec::with_capacity(8);
    payload.extend_from_slice(b"WREJ");
    payload.extend_from_slice(&code.to_le_bytes());
    let _ = write_frame(&payload);
    Err(())
}

enum SessionBuildPhase {
    /// Journal replay for records written before the two-phase build protocol.
    LegacyAtomic,
    Prepare,
}

fn handle_session_build_phase(
    phase: SessionBuildPhase,
    body: &[u8],
    template: &mut Option<ComposeRequest>,
    partitions: &mut std::collections::BTreeMap<String, SessionPartition>,
    scope_partitions: &mut std::collections::HashMap<String, Vec<String>>,
    build_overlay: &mut Option<BuildOverlay>,
    build_prepared: &mut bool,
    generation_dirty: &mut bool,
    last_header: &mut Option<[u8; 32]>,
    // Committed response/quality only. Prepared builds must not overwrite this.
    committed_last: &mut Option<(Vec<u8>, Vec<u8>)>,
    // Response/quality produced by BUILD_PREPARE; promoted on FINALIZE, dropped on ABORT.
    prepared_last: &mut Option<(Vec<u8>, Vec<u8>)>,
    engine: &mut ResidentEngine,
    active_generation: &mut Option<ActiveGeneration>,
    wal: &mut Option<SessionPartitionWal>,
    build_sequence: u64,
    last_snapshot_digest: &mut Option<String>,
) -> Result<(), ()> {
    if let Some(previous) = active_generation.take() {
        finalize_active_generation(
            previous,
            Vec::new(),
            partitions,
            scope_partitions,
            build_overlay,
            generation_dirty,
        )?;
    }
    let apply_partitions = matches!(phase, SessionBuildPhase::LegacyAtomic);
    let prepare_only = matches!(phase, SessionBuildPhase::Prepare);
    let mut header_changed = false;
    if !body.is_empty() {
        let header_digest = semantic_header_digest(body).map_err(|_| ())?;
        if last_header.is_some() && *last_header != Some(header_digest) {
            header_changed = true;
        }
        if *last_header != Some(header_digest) {
            *generation_dirty = true;
        }
        *template = Some(read_header(body).map_err(|_| ())?);
        *last_header = Some(header_digest);
    }
    let overlay_changed = build_overlay_changes_state(partitions, build_overlay.as_ref());
    *generation_dirty = committed_last.is_none() || header_changed || overlay_changed;
    let Some(template) = template.clone() else {
        return reject_session(2);
    };
    let overlay_ref = build_overlay.as_ref();
    let ordered = collect_compose_partition_refs(partitions, overlay_ref);
    diag_build_wall_begin();
    if !*generation_dirty {
        // Warm path may only reuse the last *committed* response. A prepared-only
        // candidate must never be treated as durable output across abort/replay.
        if let Some((response, quality)) = committed_last.as_ref() {
            diag_time(RustDiagBucket::ResponseCache, || -> Result<(), ()> {
                write_frame(response)?;
                write_frame(quality)?;
                write_session_stats(0, ordered.len() as u32, 0, 0, 0, 0, 0)?;
                write_partition_meta_from_refs(&ordered)?;
                Ok(())
            })?;
            if apply_partitions {
                if let Some(overlay) = build_overlay.take() {
                    diag_time(RustDiagBucket::OverlayApply, || {
                        apply_build_overlay(partitions, scope_partitions, overlay);
                    });
                }
                *build_prepared = false;
                *prepared_last = None;
                for partition in partitions.values_mut() {
                    partition.dirty = false;
                }
                *generation_dirty = false;
            } else if prepare_only {
                *build_prepared = true;
                *prepared_last = None;
            }
            let binary_digest =
                std::env::var("WORKSPAI_GRAPH_COMPOSE_DIAG_BINARY_SHA").unwrap_or_default();
            diag_build_wall_end();
            diag_emit_stderr_line(
                &binary_digest,
                build_sequence,
                last_snapshot_digest.as_deref().unwrap_or(""),
            );
            return Ok(());
        }
    }
    let (fact_count, mut request, inputs) = diag_time(
        RustDiagBucket::InputViewBuild,
        || -> Result<(u32, ComposeRequest, Vec<ResidentPartition>), ()> {
            let mut fact_count = 0u32;
            for (_, partition) in &ordered {
                fact_count = fact_count
                    .saturating_add(session_partition_fact_count(partition).map_err(|_| ())?);
            }
            let mut request = template;
            request.fact_count = fact_count;
            request.ranges = if fact_count == 0 {
                Vec::new()
            } else {
                vec![(0, fact_count)]
            };
            let mut inputs = Vec::with_capacity(ordered.len());
            for (id, partition) in &ordered {
                let mut facts = Vec::with_capacity(partition.facts.len());
                for fact in &partition.facts {
                    facts.push(ResidentFact {
                        compact: fact.compact.as_deref(),
                        canonical: fact.canonical.as_deref(),
                        valid_until: fact.valid_until.as_deref(),
                    });
                }
                inputs.push(ResidentPartition {
                    id,
                    digest: partition.digest,
                    facts,
                });
            }
            Ok((fact_count, request, inputs))
        },
    )?;
    let _fact_count = fact_count;
    let output = match engine.commit(&inputs, &request, header_changed) {
        Ok(value) => value,
        Err(_) => {
            *build_overlay = None;
            *build_prepared = false;
            *prepared_last = None;
            engine.reset();
            return reject_session(5);
        }
    };
    diag_record_bucket_ms(RustDiagBucket::WireDecodeIngest, output.ingest_ms);
    diag_record_bucket_ms(RustDiagBucket::Digest, output.digest_ms);
    diag_record_bucket_ms(RustDiagBucket::EdgeConstruction, output.edge_ms);
    diag_record_bucket_ms(RustDiagBucket::SnapshotIoPublication, output.publish_ms);
    let (packed_digest, (rss, known)) = diag_time(
        RustDiagBucket::PackedHashRss,
        || -> Result<(String, (u64, u32)), ()> {
            let packed_digest = hash_file(&request.packed_path).map_err(|_| ())?;
            let (rss, known) = peak_rss();
            Ok((packed_digest, (rss, known)))
        },
    )?;
    let (response, quality) = diag_time(
        RustDiagBucket::ReceiptSerialization,
        || -> Result<(Vec<u8>, Vec<u8>), ()> {
            let mut response = Vec::new();
            let mut quality = Vec::new();
            write_response_to(&mut response, 0, 0, &output, rss, known).map_err(|_| ())?;
            write_quality_to(&mut quality, &output, &packed_digest).map_err(|_| ())?;
            Ok((response, quality))
        },
    )?;
    diag_time(RustDiagBucket::ProtocolAck, || -> Result<(), ()> {
        write_frame(&response)?;
        write_frame(&quality)?;
        Ok(())
    })?;
    if apply_partitions {
        if let Some(overlay) = build_overlay.take() {
            diag_time(RustDiagBucket::OverlayApply, || {
                apply_build_overlay(partitions, scope_partitions, overlay);
            });
        }
        *build_prepared = false;
        *prepared_last = None;
        diag_time(RustDiagBucket::StateFinalize, || -> Result<(), ()> {
            let recomputed = partitions
                .values()
                .filter(|partition| partition.dirty)
                .count() as u32;
            for partition in partitions.values_mut() {
                partition.dirty = false;
            }
            *generation_dirty = false;
            emit_session_stats(
                wal,
                1,
                partitions.len().saturating_sub(recomputed as usize) as u32,
                recomputed,
                output.affected_facts.min(u64::from(u32::MAX)) as u32,
                output.parsed_facts.min(u64::from(u32::MAX)) as u32,
            )?;
            write_partition_meta(partitions)?;
            Ok(())
        })?;
        *last_snapshot_digest = Some(output.content_digest.clone());
        diag_time(RustDiagBucket::ResponseCache, || {
            *committed_last = Some((response, quality));
        });
    } else if prepare_only {
        *build_prepared = true;
        diag_time(RustDiagBucket::StateFinalize, || -> Result<(), ()> {
            emit_session_stats(
                wal,
                1,
                ordered.len() as u32,
                ordered.len() as u32,
                output.affected_facts.min(u64::from(u32::MAX)) as u32,
                output.parsed_facts.min(u64::from(u32::MAX)) as u32,
            )?;
            write_partition_meta_from_refs(&ordered)?;
            Ok(())
        })?;
        // Candidate only: durable committed_last / snapshot remain the prior finalize.
        *prepared_last = Some((response, quality));
        *last_snapshot_digest = Some(output.content_digest.clone());
    }
    let binary_digest = std::env::var("WORKSPAI_GRAPH_COMPOSE_DIAG_BINARY_SHA").unwrap_or_default();
    diag_build_wall_end();
    diag_emit_stderr_line(&binary_digest, build_sequence, &output.content_digest);
    Ok(())
}

fn serve_partition_session() -> Result<(), ()> {
    let stdin = io::stdin();
    let mut input = stdin.lock();
    let mut template: Option<ComposeRequest> = None;
    let mut partitions: std::collections::BTreeMap<String, SessionPartition> =
        std::collections::BTreeMap::new();
    let mut next_sequence = 1u64;
    let mut ack_seq = 0u32;
    let mut generation_dirty = true;
    let mut last_header: Option<[u8; 32]> = None;
    // Durable committed response/quality (after FINALIZE / legacy commit only).
    let mut committed_last: Option<(Vec<u8>, Vec<u8>)> = None;
    // Candidate prepared response; never reused as committed after abort.
    let mut prepared_last: Option<(Vec<u8>, Vec<u8>)> = None;
    // Committed header/template/snapshot restored when a prepared build aborts.
    let mut committed_last_header: Option<[u8; 32]> = None;
    let mut committed_template: Option<ComposeRequest> = None;
    let mut committed_snapshot_digest: Option<String> = None;
    let mut engine = ResidentEngine::new().map_err(|_| ())?;
    let mut scope_partitions: std::collections::HashMap<String, Vec<String>> =
        std::collections::HashMap::new();
    let mut active_generation: Option<ActiveGeneration> = None;
    let mut build_overlay: Option<BuildOverlay> = None;
    let mut build_prepared = false;
    let mut build_sequence = 0u64;
    let mut last_snapshot_digest: Option<String> = None;
    let mut pending_session_acks: Vec<[u8; 32]> = Vec::new();
    let mut wal = SessionPartitionWal::open_from_env()?;
    /// When false, UPSERT/GEN_UPSERT must not append — Node journal is recovery authority.
    let mut wal_recording = true;
    let mut wal_replay_active = false;
    loop {
        let length = match read_u32(&mut input) {
            Ok(value) => value,
            Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => return Ok(()),
            Err(_) => return Err(()),
        };
        if length == 0 || length > MAX_FRAME {
            return reject_session(1);
        }
        let mut payload = vec![0u8; length as usize];
        if input.read_exact(&mut payload).is_err() {
            return Err(());
        }
        let kind = *payload.first().ok_or(())?;
        let body = &payload[1..];
        if kind == SESSION_BUILD_BEGIN {
            if build_overlay.is_some() || build_prepared {
                return reject_session(25);
            }
            diag_session_reset();
            build_sequence = build_sequence.saturating_add(1);
            build_overlay = Some(BuildOverlay::empty());
            prepared_last = None;
            // Snapshot committed derived caches so ABORT can restore them after a
            // prepared candidate mutates working header/template/snapshot fields.
            committed_last_header = last_header;
            committed_template = template.clone();
            committed_snapshot_digest = last_snapshot_digest.clone();
            if let Some(wal) = wal.as_mut() {
                wal.begin_build();
            }
            queue_session_ack(
                &mut ack_seq,
                &mut pending_session_acks,
                hash_bytes(body),
                false,
            )?;
            continue;
        }
        if kind == SESSION_BUILD_ABORT {
            flush_pending_session_acks(&mut ack_seq, &mut pending_session_acks)?;
            active_generation = None;
            let was_prepared = build_prepared;
            if was_prepared {
                engine.reset();
                // Prepared compose may have overwritten the packed snapshot file. The
                // committed response cache is therefore not safe to reuse until the
                // next prepare recomposes from committed partitions.
                committed_last = None;
                generation_dirty = true;
            }
            prepared_last = None;
            build_prepared = false;
            build_overlay = None;
            last_header = committed_last_header;
            template = committed_template.clone();
            last_snapshot_digest = committed_snapshot_digest.clone();
            wal_sync_boundary(&mut wal)?;
            queue_session_ack(
                &mut ack_seq,
                &mut pending_session_acks,
                hash_bytes(body),
                false,
            )?;
            continue;
        }
        if kind == SESSION_BUILD_FINALIZE {
            flush_pending_session_acks(&mut ack_seq, &mut pending_session_acks)?;
            if !build_prepared {
                return reject_session(26);
            }
            if let Some(overlay) = build_overlay.take() {
                apply_build_overlay(&mut partitions, &mut scope_partitions, overlay);
                for partition in partitions.values_mut() {
                    partition.dirty = false;
                }
                generation_dirty = false;
            }
            if let Some(prepared) = prepared_last.take() {
                committed_last = Some(prepared);
            }
            committed_last_header = last_header;
            committed_template = template.clone();
            committed_snapshot_digest = last_snapshot_digest.clone();
            build_prepared = false;
            wal_sync_boundary(&mut wal)?;
            queue_session_ack(
                &mut ack_seq,
                &mut pending_session_acks,
                hash_bytes(body),
                false,
            )?;
            continue;
        }
        if kind == SESSION_TRANSPORT_FLUSH {
            flush_pending_session_acks(&mut ack_seq, &mut pending_session_acks)?;
            continue;
        }
        if kind == SESSION_REPLAY_BEGIN {
            flush_pending_session_acks(&mut ack_seq, &mut pending_session_acks)?;
            if wal_replay_active {
                return reject_session(27);
            }
            wal_replay_active = true;
            wal_recording = false;
            queue_session_ack(
                &mut ack_seq,
                &mut pending_session_acks,
                hash_bytes(body),
                false,
            )?;
            continue;
        }
        if kind == SESSION_REPLAY_END {
            flush_pending_session_acks(&mut ack_seq, &mut pending_session_acks)?;
            if !wal_replay_active {
                return reject_session(28);
            }
            if let Some(wal) = wal.as_mut() {
                // Node journal already carries committed state; reset WAL to that boundary.
                wal.checkpoint_reset()?;
            }
            wal_replay_active = false;
            wal_recording = true;
            queue_session_ack(
                &mut ack_seq,
                &mut pending_session_acks,
                hash_bytes(body),
                false,
            )?;
            continue;
        }
        if kind == SESSION_BUILD_MEMBERSHIP {
            flush_pending_session_acks(&mut ack_seq, &mut pending_session_acks)?;
            if template.is_none() {
                return reject_session(2);
            }
            let mut staging = match active_generation.take() {
                Some(value) => value,
                None if build_staging_allowed(&build_overlay, build_prepared) => {
                    anonymous_staging_generation()
                }
                None => return reject_session(11),
            };
            let scopes = match read_build_membership_table(body) {
                Ok(value) => value,
                Err(code) => return reject_session(code),
            };
            for (generation_id, source_scope_key, provider_id, previous_digest, declared_members) in
                scopes
            {
                let mut scope_active = ActiveGeneration {
                    id: generation_id,
                    source_scope_key,
                    provider_id,
                    previous_digest,
                    members: std::collections::BTreeMap::new(),
                    removes: Vec::new(),
                };
                for (id, digest) in &declared_members {
                    if let Some(member) = staging.members.remove(id) {
                        if member.digest != *digest {
                            active_generation = Some(staging);
                            return reject_session(20);
                        }
                        if member.provider_id != scope_active.provider_id {
                            active_generation = Some(staging);
                            return reject_session(32);
                        }
                        scope_active.members.insert(id.clone(), member);
                    }
                }
                finalize_active_generation(
                    scope_active,
                    declared_members,
                    &partitions,
                    &scope_partitions,
                    &mut build_overlay,
                    &mut generation_dirty,
                )?;
            }
            if !staging.members.is_empty() {
                active_generation = Some(staging);
                return reject_session(23);
            }
            queue_session_ack(
                &mut ack_seq,
                &mut pending_session_acks,
                hash_bytes(body),
                false,
            )?;
            continue;
        }
        match kind {
            SESSION_BEGIN => {
                flush_pending_session_acks(&mut ack_seq, &mut pending_session_acks)?;
                template = Some(read_header(body).map_err(|_| ())?);
                queue_session_ack(
                    &mut ack_seq,
                    &mut pending_session_acks,
                    hash_bytes(body),
                    false,
                )?;
            }
            SESSION_UPSERT => {
                if template.is_none() {
                    return reject_session(2);
                }
                if active_generation.is_some() {
                    return reject_session(8);
                }
                let (upsert, digest) = match read_upsert(body) {
                    Ok(value) => value,
                    Err(_) => return reject_session(3),
                };
                ensure_build_overlay(&mut build_overlay);
                let overlay = build_overlay.as_mut().expect("build overlay");
                let prior = overlay_partition(&partitions, overlay, &upsert.id);
                let dirty = prior
                    .map(|partition| partition.digest != digest)
                    .unwrap_or(true);
                if dirty {
                    generation_dirty = true;
                }
                let sequence = prior
                    .map(|partition| partition.sequence)
                    .unwrap_or_else(|| {
                        next_sequence = next_sequence.saturating_add(1);
                        next_sequence - 1
                    });
                if dirty {
                    overlay_insert(
                        overlay,
                        upsert.id.clone(),
                        SessionPartition {
                            sequence,
                            facts: upsert.facts,
                            digest,
                            dirty: true,
                            provider_id: upsert.provider_id,
                            source_identity: upsert.source_identity,
                            source_digest: upsert.source_digest,
                            metadata: upsert.metadata,
                        },
                    );
                    wal_append_partition(&mut wal, wal_recording, SESSION_UPSERT, body)?;
                }
                queue_session_ack(&mut ack_seq, &mut pending_session_acks, digest, true)?;
            }
            SESSION_REMOVE => {
                flush_pending_session_acks(&mut ack_seq, &mut pending_session_acks)?;
                let mut cursor = body;
                let id = read_body_string(&mut cursor).map_err(|_| ())?;
                if !cursor.is_empty() {
                    return reject_session(4);
                }
                ensure_build_overlay(&mut build_overlay);
                let overlay = build_overlay.as_mut().expect("build overlay");
                if overlay_partition(&partitions, overlay, &id).is_some() {
                    generation_dirty = true;
                }
                overlay_remove(overlay, &id);
                queue_session_ack(
                    &mut ack_seq,
                    &mut pending_session_acks,
                    hash_bytes(body),
                    false,
                )?;
            }
            SESSION_COMMIT => {
                flush_pending_session_acks(&mut ack_seq, &mut pending_session_acks)?;
                handle_session_build_phase(
                    SessionBuildPhase::LegacyAtomic,
                    body,
                    &mut template,
                    &mut partitions,
                    &mut scope_partitions,
                    &mut build_overlay,
                    &mut build_prepared,
                    &mut generation_dirty,
                    &mut last_header,
                    &mut committed_last,
                    &mut prepared_last,
                    &mut engine,
                    &mut active_generation,
                    &mut wal,
                    build_sequence,
                    &mut last_snapshot_digest,
                )?;
                committed_last_header = last_header;
                committed_template = template.clone();
                committed_snapshot_digest = last_snapshot_digest.clone();
            }
            SESSION_BUILD_PREPARE => {
                flush_pending_session_acks(&mut ack_seq, &mut pending_session_acks)?;
                handle_session_build_phase(
                    SessionBuildPhase::Prepare,
                    body,
                    &mut template,
                    &mut partitions,
                    &mut scope_partitions,
                    &mut build_overlay,
                    &mut build_prepared,
                    &mut generation_dirty,
                    &mut last_header,
                    &mut committed_last,
                    &mut prepared_last,
                    &mut engine,
                    &mut active_generation,
                    &mut wal,
                    build_sequence,
                    &mut last_snapshot_digest,
                )?;
            }
            SESSION_ABORT => {
                flush_pending_session_acks(&mut ack_seq, &mut pending_session_acks)?;
                active_generation = None;
                build_prepared = false;
                prepared_last = None;
                build_overlay = None;
                partitions.clear();
                scope_partitions.clear();
                engine.reset();
                committed_last = None;
                committed_last_header = None;
                committed_template = None;
                committed_snapshot_digest = None;
                last_header = None;
                last_snapshot_digest = None;
                template = None;
                next_sequence = 1;
                generation_dirty = true;
                queue_session_ack(
                    &mut ack_seq,
                    &mut pending_session_acks,
                    hash_bytes(body),
                    false,
                )?;
            }
            SESSION_GEN_BEGIN => {
                flush_pending_session_acks(&mut ack_seq, &mut pending_session_acks)?;
                if template.is_none() {
                    return reject_session(2);
                }
                let (generation_id, source_scope_key, provider_id, previous_digest) =
                    read_generation_control(body).map_err(|_| ())?;
                if generation_id.is_empty() || source_scope_key.is_empty() || provider_id.is_empty()
                {
                    return reject_session(10);
                }
                if build_overlay.is_some() && !build_prepared {
                    if let Some(active) = active_generation.as_mut() {
                        active.id = generation_id;
                        active.source_scope_key = source_scope_key;
                        active.provider_id = provider_id;
                        active.previous_digest = previous_digest;
                    } else {
                        active_generation = Some(ActiveGeneration {
                            id: generation_id,
                            source_scope_key,
                            provider_id,
                            previous_digest,
                            members: std::collections::BTreeMap::new(),
                            removes: Vec::new(),
                        });
                    }
                } else {
                    if let Some(previous) = active_generation.take() {
                        finalize_active_generation(
                            previous,
                            Vec::new(),
                            &partitions,
                            &scope_partitions,
                            &mut build_overlay,
                            &mut generation_dirty,
                        )?;
                    }
                    active_generation = Some(ActiveGeneration {
                        id: generation_id,
                        source_scope_key,
                        provider_id,
                        previous_digest,
                        members: std::collections::BTreeMap::new(),
                        removes: Vec::new(),
                    });
                }
                queue_session_ack(
                    &mut ack_seq,
                    &mut pending_session_acks,
                    hash_bytes(body),
                    false,
                )?;
            }
            SESSION_GEN_UPSERT => {
                if active_generation.is_none() {
                    if build_staging_allowed(&build_overlay, build_prepared) {
                        active_generation = Some(anonymous_staging_generation());
                    } else {
                        return reject_session(11);
                    }
                }
                let (upsert, digest) = match read_upsert(body) {
                    Ok(value) => value,
                    Err(_) => return reject_session(3),
                };
                let active = active_generation.as_mut().ok_or(())?;
                if !(build_overlay.is_some() && !build_prepared)
                    && upsert.provider_id != active.provider_id
                {
                    return reject_session(12);
                }
                if let Some(existing) = active.members.get(&upsert.id) {
                    if existing.digest != digest {
                        return reject_session(18);
                    }
                    queue_session_ack(&mut ack_seq, &mut pending_session_acks, digest, true)?;
                    continue;
                }
                let sequence = active
                    .members
                    .get(&upsert.id)
                    .map(|partition| partition.sequence)
                    .unwrap_or_else(|| {
                        let prior = if let Some(overlay) = build_overlay.as_ref() {
                            overlay_partition(&partitions, overlay, &upsert.id)
                        } else {
                            partitions.get(&upsert.id)
                        };
                        prior
                            .map(|partition| partition.sequence)
                            .unwrap_or_else(|| {
                                let sequence = next_sequence;
                                next_sequence = next_sequence.saturating_add(1);
                                sequence
                            })
                    });
                active.members.insert(
                    upsert.id.clone(),
                    SessionPartition {
                        sequence,
                        facts: upsert.facts,
                        digest,
                        dirty: true,
                        provider_id: upsert.provider_id,
                        source_identity: upsert.source_identity,
                        source_digest: upsert.source_digest,
                        metadata: upsert.metadata,
                    },
                );
                wal_append_partition(&mut wal, wal_recording, SESSION_GEN_UPSERT, body)?;
                queue_session_ack(&mut ack_seq, &mut pending_session_acks, digest, true)?;
            }
            SESSION_GEN_REMOVE => {
                flush_pending_session_acks(&mut ack_seq, &mut pending_session_acks)?;
                let active = active_generation.as_mut().ok_or(())?;
                let (generation_id, partition_id) = read_generation_remove(body).map_err(|_| ())?;
                if generation_id != active.id {
                    return reject_session(13);
                }
                active.members.remove(&partition_id);
                active.removes.push(partition_id);
                queue_session_ack(
                    &mut ack_seq,
                    &mut pending_session_acks,
                    hash_bytes(body),
                    false,
                )?;
            }
            SESSION_GEN_COMMIT => {
                flush_pending_session_acks(&mut ack_seq, &mut pending_session_acks)?;
                let Some(active) = active_generation.take() else {
                    return reject_session(11);
                };
                let (generation_id, declared_members) = match read_generation_commit(body) {
                    Ok(value) => value,
                    Err(_) => return reject_session(6),
                };
                if generation_id != active.id {
                    active_generation = Some(active);
                    return reject_session(14);
                }
                finalize_active_generation(
                    active,
                    declared_members,
                    &partitions,
                    &scope_partitions,
                    &mut build_overlay,
                    &mut generation_dirty,
                )?;
                queue_session_ack(
                    &mut ack_seq,
                    &mut pending_session_acks,
                    hash_bytes(body),
                    false,
                )?;
            }
            SESSION_GEN_ABORT => {
                flush_pending_session_acks(&mut ack_seq, &mut pending_session_acks)?;
                let active = active_generation.take().ok_or(())?;
                let (generation_id, declared_members) =
                    read_generation_commit(body).map_err(|_| ())?;
                if !declared_members.is_empty() {
                    return reject_session(24);
                }
                if generation_id != active.id {
                    active_generation = Some(active);
                    return reject_session(16);
                }
                queue_session_ack(
                    &mut ack_seq,
                    &mut pending_session_acks,
                    hash_bytes(body),
                    false,
                )?;
            }
            _ => return reject_session(6),
        }
    }
}

/// Identity of a commit header excluding execution metadata.
/// `evaluatedAt` and the canonical/packed output paths are not part of the
/// fact or content digest, so a later build must not recompute because of them.
fn semantic_header_digest(body: &[u8]) -> Result<[u8; 32], ()> {
    if body.len() < 12 {
        return Err(());
    }
    let range_count = u32::from_le_bytes(body[8..12].try_into().map_err(|_| ())?) as usize;
    let prefix_end = 26usize
        .checked_add(range_count.checked_mul(8).ok_or(())?)
        .ok_or(())?;
    if body.len() < prefix_end {
        return Err(());
    }
    let mut cursor = &body[prefix_end..];
    skip_header_string(&mut cursor)?;
    let middle_start = body.len() - cursor.len();
    for _ in 0..6 {
        skip_header_string(&mut cursor)?;
    }
    let middle_end = body.len() - cursor.len();
    skip_header_string(&mut cursor)?;
    skip_header_string(&mut cursor)?;
    let mut hasher = Sha256::new();
    hasher.update(&body[..prefix_end]);
    hasher.update(&body[middle_start..middle_end]);
    hasher.update(cursor);
    Ok(hasher.finish())
}

fn skip_header_string(body: &mut &[u8]) -> Result<(), ()> {
    if body.len() < 4 {
        return Err(());
    }
    let length = u32::from_le_bytes(body[..4].try_into().map_err(|_| ())?) as usize;
    let next = 4usize.checked_add(length).ok_or(())?;
    if body.len() < next {
        return Err(());
    }
    *body = &body[next..];
    Ok(())
}

fn hash_bytes(bytes: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hasher.finish()
}

fn write_session_ack(seq: u32, digest: &[u8; 32]) -> Result<(), ()> {
    let mut payload = Vec::with_capacity(42);
    payload.push(0xA3);
    payload.push(1);
    payload.extend_from_slice(&2u32.to_le_bytes());
    payload.extend_from_slice(&seq.to_le_bytes());
    payload.extend_from_slice(digest);
    write_frame(&payload)
}

const SESSION_ACK_BATCH_LIMIT: usize = 16;

fn write_session_ack_batch(seq: u32, count: u32, digest: &[u8; 32]) -> Result<(), ()> {
    let mut payload = Vec::with_capacity(46);
    payload.push(0xA3);
    payload.push(2);
    payload.extend_from_slice(&3u32.to_le_bytes());
    payload.extend_from_slice(&seq.to_le_bytes());
    payload.extend_from_slice(&count.to_le_bytes());
    payload.extend_from_slice(digest);
    write_frame(&payload)
}

fn flush_pending_session_acks(ack_seq: &mut u32, pending: &mut Vec<[u8; 32]>) -> Result<(), ()> {
    if pending.is_empty() {
        return Ok(());
    }
    if pending.len() == 1 {
        write_session_ack(*ack_seq, &pending[0])?;
        *ack_seq = ack_seq.saturating_add(1);
    } else {
        let count = pending.len() as u32;
        let last = *pending.last().expect("pending");
        write_session_ack_batch(*ack_seq, count, &last)?;
        *ack_seq = ack_seq.saturating_add(count);
    }
    pending.clear();
    Ok(())
}

fn queue_session_ack(
    ack_seq: &mut u32,
    pending: &mut Vec<[u8; 32]>,
    digest: [u8; 32],
    batchable: bool,
) -> Result<(), ()> {
    if !batchable {
        flush_pending_session_acks(ack_seq, pending)?;
        write_session_ack(*ack_seq, &digest)?;
        *ack_seq = ack_seq.saturating_add(1);
        return Ok(());
    }
    pending.push(digest);
    if pending.len() >= SESSION_ACK_BATCH_LIMIT {
        flush_pending_session_acks(ack_seq, pending)?;
    }
    Ok(())
}

fn wal_append_partition(
    wal: &mut Option<SessionPartitionWal>,
    recording: bool,
    kind: u8,
    body: &[u8],
) -> Result<(), ()> {
    if !recording {
        return Ok(());
    }
    if let Some(wal) = wal.as_mut() {
        wal.append_record(kind, body)?;
    }
    Ok(())
}

fn wal_sync_boundary(wal: &mut Option<SessionPartitionWal>) -> Result<(), ()> {
    if let Some(wal) = wal.as_mut() {
        wal.sync_build_boundary()?;
    }
    Ok(())
}

fn emit_session_stats(
    wal: &mut Option<SessionPartitionWal>,
    recomputed: u32,
    reused: u32,
    touched: u32,
    affected_facts: u32,
    parsed_facts: u32,
) -> Result<(), ()> {
    wal_sync_boundary(wal)?;
    let (wal_write_ms, wal_fsync_ms) = wal
        .as_mut()
        .map(|wal| wal.take_build_metrics())
        .unwrap_or((0, 0));
    write_session_stats(
        recomputed,
        reused,
        touched,
        affected_facts,
        parsed_facts,
        wal_write_ms,
        wal_fsync_ms,
    )
}

fn write_session_stats(
    recomputed: u32,
    reused: u32,
    touched: u32,
    affected_facts: u32,
    parsed_facts: u32,
    wal_write_ms: u32,
    wal_fsync_ms: u32,
) -> Result<(), ()> {
    let mut payload = Vec::with_capacity(32);
    payload.extend_from_slice(b"WSES");
    payload.extend_from_slice(&recomputed.to_le_bytes());
    payload.extend_from_slice(&reused.to_le_bytes());
    payload.extend_from_slice(&touched.to_le_bytes());
    payload.extend_from_slice(&affected_facts.to_le_bytes());
    payload.extend_from_slice(&parsed_facts.to_le_bytes());
    payload.extend_from_slice(&wal_write_ms.to_le_bytes());
    payload.extend_from_slice(&wal_fsync_ms.to_le_bytes());
    write_frame(&payload)
}

fn write_partition_meta(
    partitions: &std::collections::BTreeMap<String, SessionPartition>,
) -> Result<(), ()> {
    let ordered = collect_compose_partition_refs(partitions, None);
    write_partition_meta_from_refs(&ordered)
}

fn write_partition_meta_from_refs(ordered: &[(&String, &SessionPartition)]) -> Result<(), ()> {
    let mut payload = Vec::new();
    payload.extend_from_slice(b"WMET");
    payload.extend_from_slice(&(ordered.len() as u32).to_le_bytes());
    for (id, partition) in ordered {
        write_meta_text(&mut payload, id);
        write_meta_text(&mut payload, &partition.provider_id);
        write_meta_text(&mut payload, &partition.source_identity);
        write_meta_text(&mut payload, &partition.source_digest);
        write_meta_text(&mut payload, &partition.metadata);
    }
    write_frame(&payload)
}

fn write_meta_text(payload: &mut Vec<u8>, value: &str) {
    let bytes = value.as_bytes();
    payload.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
    payload.extend_from_slice(bytes);
}

fn session_fact_wire_count(fact: &SessionFact) -> Result<u32, u32> {
    if let Some(compact) = &fact.compact {
        if compact.starts_with(b"WGF1") {
            workspai_graph_engine::compact_batch_fact_count(compact).map_err(|_| 13)
        } else {
            Ok(1)
        }
    } else if fact.canonical.is_some() {
        Ok(1)
    } else {
        Err(13)
    }
}

fn session_partition_fact_count(partition: &SessionPartition) -> Result<u32, u32> {
    let mut total = 0u32;
    for fact in &partition.facts {
        total = total.saturating_add(session_fact_wire_count(fact)?);
    }
    Ok(total)
}

fn read_upsert(body: &[u8]) -> Result<(SessionUpsert, [u8; 32]), u32> {
    if body.len() >= 4 && &body[..4] == b"PM4\0" {
        return read_upsert_pm4(body);
    }
    read_upsert_pm2(body)
}

fn read_upsert_pm4(mut body: &[u8]) -> Result<(SessionUpsert, [u8; 32]), u32> {
    let digest = hash_bytes(body);
    body = &body[4..];
    let id = read_body_string(&mut body).map_err(|_| 13u32)?;
    let provider_id = read_body_string(&mut body).map_err(|_| 13u32)?;
    let source_identity = read_body_string(&mut body).map_err(|_| 13u32)?;
    let source_digest = read_body_string(&mut body).map_err(|_| 13u32)?;
    let metadata = read_body_string(&mut body).map_err(|_| 13u32)?;
    let count = read_body_u32(&mut body).map_err(|_| 13u32)?;
    if count != 1 {
        return Err(13);
    }
    if body.is_empty() {
        return Err(13);
    }
    let kind = body[0];
    body = &body[1..];
    if kind != 2 {
        return Err(13);
    }
    let batch = read_body_bytes(&mut body).map_err(|_| 13u32)?;
    if body.first() != Some(&0) {
        return Err(13);
    }
    body = &body[1..];
    if !body.is_empty() {
        return Err(6);
    }
    // Preserve WGF1 through the resident boundary. ResidentEngine decodes the
    // batch once into its interned store; expanding here to canonical JSON
    // strings only to parse them again doubled allocation and parse work.
    workspai_graph_engine::compact_batch_fact_count(&batch).map_err(|_| 13u32)?;
    let facts = vec![SessionFact {
        compact: Some(batch),
        canonical: None,
        valid_until: None,
    }];
    Ok((
        SessionUpsert {
            id,
            provider_id,
            source_identity,
            source_digest,
            metadata,
            facts,
        },
        digest,
    ))
}

fn read_upsert_pm2(mut body: &[u8]) -> Result<(SessionUpsert, [u8; 32]), u32> {
    let mut hasher = Sha256::new();
    hasher.update(body);
    let digest = hasher.finish();
    if body.len() < 4 || &body[..4] != b"PM2\0" {
        return Err(13);
    }
    body = &body[4..];
    let id = read_body_string(&mut body)?;
    let provider_id = read_body_string(&mut body)?;
    let source_identity = read_body_string(&mut body)?;
    let source_digest = read_body_string(&mut body)?;
    let metadata = read_body_string(&mut body)?;
    let count = read_body_u32(&mut body)?;
    let mut facts = Vec::with_capacity(count as usize);
    for _ in 0..count {
        if body.is_empty() {
            return Err(13);
        }
        let kind = body[0];
        body = &body[1..];
        let bytes = read_body_bytes(&mut body)?;
        let valid_until = if body.first() == Some(&1) {
            body = &body[1..];
            Some(read_body_string(&mut body)?)
        } else if body.first() == Some(&0) {
            body = &body[1..];
            None
        } else {
            return Err(13);
        };
        facts.push(match kind {
            2 => SessionFact {
                compact: Some(bytes),
                canonical: None,
                valid_until,
            },
            3 => SessionFact {
                compact: None,
                canonical: Some(String::from_utf8(bytes).map_err(|_| 10u32)?),
                valid_until,
            },
            _ => return Err(13),
        });
    }
    if !body.is_empty() {
        return Err(6);
    }
    Ok((
        SessionUpsert {
            id,
            provider_id,
            source_identity,
            source_digest,
            metadata,
            facts,
        },
        digest,
    ))
}

fn read_body_bytes(body: &mut &[u8]) -> Result<Vec<u8>, u32> {
    let length = read_body_u32(body)? as usize;
    if body.len() < length {
        return Err(13);
    }
    let bytes = body[..length].to_vec();
    *body = &body[length..];
    Ok(bytes)
}

fn write_response_to(
    payload: &mut Vec<u8>,
    status: u32,
    code: u32,
    output: &ComposeOutput,
    rss: u64,
    rss_known: u32,
) -> Result<(), ()> {
    payload.extend_from_slice(&status.to_le_bytes());
    payload.extend_from_slice(&code.to_le_bytes());
    payload.extend_from_slice(&digest_bytes(&output.fact_digest));
    payload.extend_from_slice(&digest_bytes(&output.content_digest));
    for value in [
        output.facts,
        output.nodes,
        output.edges,
        output.packed_bytes,
        output.canonical_bytes,
        output.spill_bytes,
        output.retained_canonical_bytes,
        rss,
        output.ingest_ms,
        output.digest_ms,
        output.edge_ms,
        output.publish_ms,
    ] {
        payload.extend_from_slice(&value.to_le_bytes());
    }
    payload.extend_from_slice(&rss_known.to_le_bytes());
    payload.extend_from_slice(&output.decisions.to_le_bytes());
    payload.extend_from_slice(&output.unresolved.to_le_bytes());
    payload.extend_from_slice(&0u32.to_le_bytes());
    if payload.len() != RESPONSE_BYTES as usize {
        return Err(());
    }
    Ok(())
}

fn write_quality_to(
    payload: &mut Vec<u8>,
    output: &ComposeOutput,
    packed_digest: &str,
) -> Result<(), ()> {
    payload.extend_from_slice(b"WQRY");
    for value in [
        output.proof_supported,
        output.proof_corroborated,
        output.proof_verified,
        output.proof_disputed,
        output.proof_insufficient,
        output.proof_unresolved,
        output.decisions_accepted,
        output.decisions_rejected,
        output.decisions_disputed,
        output.decisions_unresolved,
        output.orphans,
        output.stale_facts,
    ] {
        payload.extend_from_slice(&value.to_le_bytes());
    }
    payload.extend_from_slice(packed_digest.as_bytes());
    payload.extend_from_slice(&output.orphan_truncated.to_le_bytes());
    let record_len = u32::try_from(output.orphan_records.len()).map_err(|_| ())?;
    payload.extend_from_slice(&record_len.to_le_bytes());
    payload.extend_from_slice(&output.orphan_records);
    Ok(())
}

fn read_string_list(body: &mut &[u8]) -> Result<Vec<String>, u32> {
    let count = read_body_u32(body)?;
    let mut values = Vec::with_capacity(count as usize);
    for _ in 0..count {
        values.push(read_body_string(body)?);
    }
    Ok(values)
}

fn read_indexed_string(mut body: &[u8]) -> Result<(u32, String), u32> {
    let index = read_body_u32(&mut body)?;
    let text = read_body_string(&mut body)?;
    if !body.is_empty() {
        return Err(6);
    }
    Ok((index, text))
}

fn read_body_u32(body: &mut &[u8]) -> Result<u32, u32> {
    if body.len() < 4 {
        return Err(13);
    }
    let mut bytes = [0u8; 4];
    bytes.copy_from_slice(&body[..4]);
    *body = &body[4..];
    Ok(u32::from_le_bytes(bytes))
}

fn read_body_string(body: &mut &[u8]) -> Result<String, u32> {
    let length = read_body_u32(body)? as usize;
    if length > 16 * 1024 * 1024 || body.len() < length {
        return Err(8);
    }
    let text = std::str::from_utf8(&body[..length])
        .map_err(|_| 10u32)?
        .to_owned();
    *body = &body[length..];
    Ok(text)
}

fn read_u32(input: &mut impl Read) -> io::Result<u32> {
    let mut bytes = [0u8; 4];
    input.read_exact(&mut bytes)?;
    Ok(u32::from_le_bytes(bytes))
}

fn read_generation_control(body: &[u8]) -> Result<(String, String, String, String), u32> {
    let mut cursor = body;
    if cursor.len() < 5 || &cursor[..5] != b"PBG1\0" {
        return Err(13);
    }
    cursor = &cursor[5..];
    let generation_id = read_body_string(&mut cursor)?;
    let source_scope_key = read_body_string(&mut cursor)?;
    let provider_id = read_body_string(&mut cursor)?;
    let previous_digest = read_body_string(&mut cursor)?;
    let protocol = read_body_string(&mut cursor)?;
    if protocol != "workspai.graph.provider-generation.v1" {
        return Err(6);
    }
    if !cursor.is_empty() {
        return Err(6);
    }
    Ok((
        generation_id,
        source_scope_key,
        provider_id,
        previous_digest,
    ))
}

fn read_generation_commit(body: &[u8]) -> Result<(String, Vec<(String, [u8; 32])>), u32> {
    let mut cursor = body;
    if cursor.len() < 5 || &cursor[..5] != b"PBG1\0" {
        return Err(13);
    }
    cursor = &cursor[5..];
    let generation_id = read_body_string(&mut cursor)?;
    let mut declared_members = Vec::new();
    if !cursor.is_empty() {
        if cursor.len() < 4 {
            return Err(6);
        }
        let count = u32::from_le_bytes(cursor[..4].try_into().map_err(|_| 6u32)?) as usize;
        cursor = &cursor[4..];
        for _ in 0..count {
            let id = read_body_string(&mut cursor)?;
            if cursor.len() < 32 {
                return Err(6);
            }
            let digest: [u8; 32] = cursor[..32].try_into().map_err(|_| 6u32)?;
            cursor = &cursor[32..];
            declared_members.push((id, digest));
        }
    }
    if !cursor.is_empty() {
        return Err(6);
    }
    Ok((generation_id, declared_members))
}

fn read_generation_remove(body: &[u8]) -> Result<(String, String), u32> {
    let mut cursor = body;
    if cursor.len() < 5 || &cursor[..5] != b"PBG1\0" {
        return Err(13);
    }
    cursor = &cursor[5..];
    let generation_id = read_body_string(&mut cursor)?;
    let partition_id = read_body_string(&mut cursor)?;
    if !cursor.is_empty() {
        return Err(6);
    }
    Ok((generation_id, partition_id))
}

fn generation_scope_digest(
    partitions: &std::collections::BTreeMap<String, SessionPartition>,
    ids: &[String],
) -> String {
    let mut ordered: Vec<&String> = ids.iter().collect();
    ordered.sort();
    let mut hasher = Sha256::new();
    for id in ordered {
        if let Some(partition) = partitions.get(id) {
            hasher.update(id.as_bytes());
            hasher.update(&[0]);
            hasher.update(&partition.digest);
            hasher.update(&[0]);
        }
    }
    hex32(&hasher.finish())
}

fn peak_rss() -> (u64, u32) {
    #[cfg(target_os = "linux")]
    {
        if let Ok(text) = std::fs::read_to_string("/proc/self/status") {
            for line in text.lines() {
                if let Some(rest) = line.strip_prefix("VmHWM:") {
                    if let Some(kb) = rest.split_whitespace().next() {
                        if let Ok(value) = kb.parse::<u64>() {
                            return (value.saturating_mul(1024), 1);
                        }
                    }
                }
            }
        }
    }
    (0, 0)
}

#[cfg(test)]
mod tests {
    use super::{read_upsert_pm4, session_fact_wire_count};

    fn text(target: &mut Vec<u8>, value: &str) {
        target.extend_from_slice(&(value.len() as u32).to_le_bytes());
        target.extend_from_slice(value.as_bytes());
    }

    #[test]
    fn pm4_preserves_the_compact_batch_until_resident_ingest() {
        let mut compact = Vec::new();
        compact.extend_from_slice(b"WGF1");
        compact.extend_from_slice(&1u32.to_le_bytes());
        compact.extend_from_slice(&0u32.to_le_bytes());
        compact.extend_from_slice(&0u32.to_le_bytes());

        let mut body = Vec::new();
        body.extend_from_slice(b"PM4\0");
        for value in ["partition", "provider", "source", "digest", "{}"] {
            text(&mut body, value);
        }
        body.extend_from_slice(&1u32.to_le_bytes());
        body.push(2);
        body.extend_from_slice(&(compact.len() as u32).to_le_bytes());
        body.extend_from_slice(&compact);
        body.push(0);

        let (upsert, _) = read_upsert_pm4(&body).expect("valid PM4");
        assert_eq!(upsert.facts.len(), 1);
        assert_eq!(upsert.facts[0].compact.as_deref(), Some(compact.as_slice()));
        assert!(upsert.facts[0].canonical.is_none());
        assert_eq!(session_fact_wire_count(&upsert.facts[0]), Ok(0));
    }
}
