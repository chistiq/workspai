//! Env-gated stderr diagnostic for native compose (not product protocol).

use std::cell::RefCell;
use std::env;
use std::io::{self, Write};
use std::sync::OnceLock;
use std::time::Instant;

pub const COMPOSE_DIAG_SCHEMA: &str = "workspai.graph.native-compose-diagnostic.v2";
pub const COMPOSE_DIAG_STDERR_PREFIX: &str = "WORKSPAI_GRAPH_COMPOSE_DIAG=";
pub const COMPOSE_DIAG_MAX_BYTES: usize = 16_384;

static ENABLED: OnceLock<bool> = OnceLock::new();

pub fn compose_diagnostic_enabled() -> bool {
    *ENABLED.get_or_init(|| env::var("WORKSPAI_GRAPH_COMPOSE_DIAG") == Ok("1".into()))
}

#[derive(Clone, Copy, Debug)]
pub enum RustDiagBucket {
    WireDecodeIngest,
    MembershipValidation,
    Prepare,
    OverlayApply,
    AffectedSetClosure,
    IdentityGroupCalculation,
    Digest,
    EdgeConstruction,
    SnapshotEncode,
    SnapshotIoPublication,
    ReceiptSerialization,
    ProtocolAck,
    InputViewBuild,
    ResidentCommitBookkeeping,
    FactDigestMaintenance,
    PackedHashRss,
    StateFinalize,
    ResponseCache,
}

thread_local! {
    static DIAG_BUILD: RefCell<Option<ComposeDiagnosticBuild>> = const { RefCell::new(None) };
}

pub struct ComposeDiagnosticBuild {
    wire_decode_ingest_ns: u64,
    membership_validation_ns: u64,
    prepare_ns: u64,
    overlay_apply_ns: u64,
    affected_set_closure_ns: u64,
    identity_group_calculation_ns: u64,
    digest_ns: u64,
    edge_construction_ns: u64,
    snapshot_encode_ns: u64,
    snapshot_io_publication_ns: u64,
    receipt_serialization_ns: u64,
    protocol_ack_ns: u64,
    input_view_build_ns: u64,
    resident_commit_bookkeeping_ns: u64,
    fact_digest_maintenance_ns: u64,
    packed_hash_rss_ns: u64,
    state_finalize_ns: u64,
    response_cache_ns: u64,
    timed_region_ns: u64,
    build_wall_started: Option<Instant>,
    rust_build_wall_ns: u64,
}

fn ns_from_instant(started: Instant) -> u64 {
    started.elapsed().as_nanos().min(u64::MAX as u128) as u64
}

fn ms_to_ns(ms: u64) -> u64 {
    ms.saturating_mul(1_000_000)
}

fn format_ms_from_ns(ns: u64) -> String {
    format!("{:.3}", (ns as f64) / 1_000_000.0)
}

impl ComposeDiagnosticBuild {
    pub fn new() -> Self {
        Self {
            wire_decode_ingest_ns: 0,
            membership_validation_ns: 0,
            prepare_ns: 0,
            overlay_apply_ns: 0,
            affected_set_closure_ns: 0,
            identity_group_calculation_ns: 0,
            digest_ns: 0,
            edge_construction_ns: 0,
            snapshot_encode_ns: 0,
            snapshot_io_publication_ns: 0,
            receipt_serialization_ns: 0,
            protocol_ack_ns: 0,
            input_view_build_ns: 0,
            resident_commit_bookkeeping_ns: 0,
            fact_digest_maintenance_ns: 0,
            packed_hash_rss_ns: 0,
            state_finalize_ns: 0,
            response_cache_ns: 0,
            timed_region_ns: 0,
            build_wall_started: None,
            rust_build_wall_ns: 0,
        }
    }

    fn add(&mut self, bucket: RustDiagBucket, ns: u64) {
        if ns == 0 {
            return;
        }
        match bucket {
            RustDiagBucket::WireDecodeIngest => self.wire_decode_ingest_ns += ns,
            RustDiagBucket::MembershipValidation => self.membership_validation_ns += ns,
            RustDiagBucket::Prepare => self.prepare_ns += ns,
            RustDiagBucket::OverlayApply => self.overlay_apply_ns += ns,
            RustDiagBucket::AffectedSetClosure => self.affected_set_closure_ns += ns,
            RustDiagBucket::IdentityGroupCalculation => self.identity_group_calculation_ns += ns,
            RustDiagBucket::Digest => self.digest_ns += ns,
            RustDiagBucket::EdgeConstruction => self.edge_construction_ns += ns,
            RustDiagBucket::SnapshotEncode => self.snapshot_encode_ns += ns,
            RustDiagBucket::SnapshotIoPublication => self.snapshot_io_publication_ns += ns,
            RustDiagBucket::ReceiptSerialization => self.receipt_serialization_ns += ns,
            RustDiagBucket::ProtocolAck => self.protocol_ack_ns += ns,
            RustDiagBucket::InputViewBuild => self.input_view_build_ns += ns,
            RustDiagBucket::ResidentCommitBookkeeping => self.resident_commit_bookkeeping_ns += ns,
            RustDiagBucket::FactDigestMaintenance => self.fact_digest_maintenance_ns += ns,
            RustDiagBucket::PackedHashRss => self.packed_hash_rss_ns += ns,
            RustDiagBucket::StateFinalize => self.state_finalize_ns += ns,
            RustDiagBucket::ResponseCache => self.response_cache_ns += ns,
        }
    }

    fn attributed_ns(&self) -> u64 {
        self.wire_decode_ingest_ns
            + self.membership_validation_ns
            + self.prepare_ns
            + self.overlay_apply_ns
            + self.affected_set_closure_ns
            + self.identity_group_calculation_ns
            + self.digest_ns
            + self.edge_construction_ns
            + self.snapshot_encode_ns
            + self.snapshot_io_publication_ns
            + self.receipt_serialization_ns
            + self.protocol_ack_ns
            + self.input_view_build_ns
            + self.resident_commit_bookkeeping_ns
            + self.fact_digest_maintenance_ns
            + self.packed_hash_rss_ns
            + self.state_finalize_ns
            + self.response_cache_ns
    }
}

impl Default for ComposeDiagnosticBuild {
    fn default() -> Self {
        Self::new()
    }
}

pub fn diag_session_reset() {
    if !compose_diagnostic_enabled() {
        return;
    }
    DIAG_BUILD.with(|cell| {
        *cell.borrow_mut() = Some(ComposeDiagnosticBuild::new());
    });
}

pub fn diag_build_wall_begin() {
    if !compose_diagnostic_enabled() {
        return;
    }
    DIAG_BUILD.with(|cell| {
        let mut guard = cell.borrow_mut();
        if guard.is_none() {
            *guard = Some(ComposeDiagnosticBuild::new());
        }
        if let Some(build) = guard.as_mut() {
            build.build_wall_started = Some(Instant::now());
        }
    });
}

pub fn diag_build_wall_end() {
    if !compose_diagnostic_enabled() {
        return;
    }
    DIAG_BUILD.with(|cell| {
        if let Some(build) = cell.borrow_mut().as_mut() {
            if let Some(started) = build.build_wall_started.take() {
                build.rust_build_wall_ns = ns_from_instant(started);
            }
        }
    });
}

pub fn diag_time<R>(bucket: RustDiagBucket, run: impl FnOnce() -> R) -> R {
    if !compose_diagnostic_enabled() {
        return run();
    }
    DIAG_BUILD.with(|cell| {
        let mut guard = cell.borrow_mut();
        if guard.is_none() {
            *guard = Some(ComposeDiagnosticBuild::new());
        }
        let build = guard.as_mut().expect("diag");
        let started = Instant::now();
        let out = run();
        let ns = ns_from_instant(started);
        build.timed_region_ns = build.timed_region_ns.saturating_add(ns);
        build.add(bucket, ns);
        out
    })
}

pub fn diag_record_bucket_ms(bucket: RustDiagBucket, ms: u64) {
    if !compose_diagnostic_enabled() || ms == 0 {
        return;
    }
    diag_record_bucket_ns(bucket, ms_to_ns(ms));
}

pub fn diag_record_bucket_ns(bucket: RustDiagBucket, ns: u64) {
    if !compose_diagnostic_enabled() || ns == 0 {
        return;
    }
    DIAG_BUILD.with(|cell| {
        let mut guard = cell.borrow_mut();
        if guard.is_none() {
            *guard = Some(ComposeDiagnosticBuild::new());
        }
        if let Some(build) = guard.as_mut() {
            build.add(bucket, ns);
        }
    });
}

pub fn diag_emit_stderr_line(binary_digest: &str, build_sequence: u64, snapshot_digest: &str) {
    if !compose_diagnostic_enabled() {
        return;
    }
    let _ = DIAG_BUILD.with(|cell| {
        if let Some(build) = cell.borrow_mut().take() {
            emit_stderr_line(&build, binary_digest, build_sequence, snapshot_digest)
        } else {
            Ok(())
        }
    });
}

fn emit_stderr_line(
    build: &ComposeDiagnosticBuild,
    binary_digest: &str,
    build_sequence: u64,
    snapshot_digest: &str,
) -> io::Result<()> {
    let attributed_ns = build.attributed_ns();
    let wall_ns = build.rust_build_wall_ns;
    let unattributed_ns = wall_ns.saturating_sub(attributed_ns);
    let json = format!(
        concat!(
            "{{\"schema\":\"{schema}\",\"binaryDigest\":\"{binary}\",",
            "\"buildSequence\":{seq},\"snapshotDigest\":\"{snap}\",",
            "\"timedRegionMs\":{timed},",
            "\"rust\":{{",
            "\"wireDecodeIngestMs\":{wire},",
            "\"membershipValidationMs\":{mem},",
            "\"prepareMs\":{prep},",
            "\"overlayApplyMs\":{overlay},",
            "\"affectedSetClosureMs\":{aff},",
            "\"identityGroupCalculationMs\":{id},",
            "\"digestMs\":{dig},",
            "\"edgeConstructionMs\":{edge},",
            "\"snapshotEncodeMs\":{enc},",
            "\"snapshotIoPublicationMs\":{io},",
            "\"receiptSerializationMs\":{rec},",
            "\"protocolAckMs\":{ack},",
            "\"inputViewBuildMs\":{input},",
            "\"residentCommitBookkeepingMs\":{book},",
            "\"factDigestMaintenanceMs\":{fact},",
            "\"packedHashRssMs\":{packed},",
            "\"stateFinalizeMs\":{state},",
            "\"responseCacheMs\":{cache},",
            "\"unattributedRemainderMs\":{unacc},",
            "\"rustBuildWallMs\":{wall}",
            "}}}}"
        ),
        schema = COMPOSE_DIAG_SCHEMA,
        binary = binary_digest,
        seq = build_sequence,
        snap = snapshot_digest,
        timed = format_ms_from_ns(build.timed_region_ns),
        wire = format_ms_from_ns(build.wire_decode_ingest_ns),
        mem = format_ms_from_ns(build.membership_validation_ns),
        prep = format_ms_from_ns(build.prepare_ns),
        overlay = format_ms_from_ns(build.overlay_apply_ns),
        aff = format_ms_from_ns(build.affected_set_closure_ns),
        id = format_ms_from_ns(build.identity_group_calculation_ns),
        dig = format_ms_from_ns(build.digest_ns),
        edge = format_ms_from_ns(build.edge_construction_ns),
        enc = format_ms_from_ns(build.snapshot_encode_ns),
        io = format_ms_from_ns(build.snapshot_io_publication_ns),
        rec = format_ms_from_ns(build.receipt_serialization_ns),
        ack = format_ms_from_ns(build.protocol_ack_ns),
        input = format_ms_from_ns(build.input_view_build_ns),
        book = format_ms_from_ns(build.resident_commit_bookkeeping_ns),
        fact = format_ms_from_ns(build.fact_digest_maintenance_ns),
        packed = format_ms_from_ns(build.packed_hash_rss_ns),
        state = format_ms_from_ns(build.state_finalize_ns),
        cache = format_ms_from_ns(build.response_cache_ns),
        unacc = format_ms_from_ns(unattributed_ns),
        wall = format_ms_from_ns(wall_ns),
    );
    if json.len() > COMPOSE_DIAG_MAX_BYTES {
        return Ok(());
    }
    let mut stderr = io::stderr().lock();
    stderr.write_all(COMPOSE_DIAG_STDERR_PREFIX.as_bytes())?;
    stderr.write_all(json.as_bytes())?;
    stderr.write_all(b"\n")?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn submillisecond_regions_accumulate_before_format() {
        let mut build = ComposeDiagnosticBuild::new();
        build.add(RustDiagBucket::ProtocolAck, 500_000);
        build.add(RustDiagBucket::ProtocolAck, 600_000);
        assert_eq!(build.protocol_ack_ns, 1_100_000);
        assert_eq!(format_ms_from_ns(build.protocol_ack_ns), "1.100");
    }

    #[test]
    fn remainder_uses_wall_not_stage_sum() {
        let mut build = ComposeDiagnosticBuild::new();
        build.rust_build_wall_ns = ms_to_ns(100);
        build.wire_decode_ingest_ns = ms_to_ns(30);
        build.digest_ns = ms_to_ns(20);
        let unattributed = build
            .rust_build_wall_ns
            .saturating_sub(build.attributed_ns());
        assert_eq!(format_ms_from_ns(unattributed), "50.000");
    }
}
