//! Compact WGF2 encoder for the bounded `source.file` (repository contains file)
//! family. The SF5 product decoder resolves identities in Rust and calls this
//! shared encoder; resolved-fragment compatibility uses the same encoder.
//! Native ingest does not require GraphWorkspaceFact trees on the host.
//!
//! Product wiring is gated (`WORKSPAI_GRAPH_NATIVE_SOURCE_FILE`), default off.
//!
//! All decoder limits are enforced **before** owning large string/wire buffers.

use crate::compose::{ComposeError, MAX_COMPACT_FACTS};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SourceFileEntityRef<'a> {
    pub id: &'a str,
    pub kind: &'a str,
    pub identity_scheme_json: &'a str,
    pub scope_json: &'a str,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SourceFileInventoryRow<'a> {
    pub fact_id: &'a str,
    pub evidence_id: &'a str,
    pub locator: &'a str,
    pub digest_algorithm: &'a str,
    pub digest_value: &'a str,
    pub input_digest_json: &'a str,
    pub object: SourceFileEntityRef<'a>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SourceFileProjectionRequest<'a> {
    pub subject: SourceFileEntityRef<'a>,
    pub scope_json: &'a str,
    pub provider_id: &'a str,
    pub provider_version: &'a str,
    pub rows: &'a [SourceFileInventoryRow<'a>],
}

/// source.file uses the same bounded encoder as the other observed edges.
pub fn encode_source_file_compact(
    request: &SourceFileProjectionRequest<'_>,
) -> Result<Vec<u8>, ComposeError> {
    use crate::observed_edge_compact::{
        encode_observed_edge_compact, CompactEntityRef, ObservedEdgeCompactRequest,
        ObservedEdgeCompactRow,
    };
    if request.rows.is_empty() || request.rows.len() > MAX_COMPACT_FACTS {
        return Err(ComposeError::Limit);
    }
    let rows: Vec<_> = request
        .rows
        .iter()
        .map(|row| ObservedEdgeCompactRow {
            semantics: None,
            fact_id: row.fact_id,
            evidence_id: row.evidence_id,
            locator: row.locator,
            digest_algorithm: row.digest_algorithm,
            digest_value: row.digest_value,
            input_digest_json: row.input_digest_json,
            object: CompactEntityRef {
                id: row.object.id,
                kind: row.object.kind,
                identity_scheme_json: row.object.identity_scheme_json,
                scope_json: row.object.scope_json,
            },
            extension: None,
            second_extension: None,
        })
        .collect();
    encode_observed_edge_compact(&ObservedEdgeCompactRequest {
        subject: CompactEntityRef {
            id: request.subject.id,
            kind: request.subject.kind,
            identity_scheme_json: request.subject.identity_scheme_json,
            scope_json: request.subject.scope_json,
        },
        scope_json: request.scope_json,
        provider_id: request.provider_id,
        provider_version: request.provider_version,
        fact_type: "source.file",
        predicate: "contains",
        derivation: "observed",
        authority: "observed",
        confidence_json: "1",
        rows: &rows,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::compose::MAX_COMPACT_STRING_BYTES;
    use crate::compose::{compact_batch_fact_count, compose_fact_canonical};
    use crate::observed_edge_compact::StringTable;

    fn sample_request<'a>(
        locator: &'a str,
        digest_value: &'a str,
        input_digest_json: &'a str,
        scheme: &'a str,
        scope: &'a str,
    ) -> (SourceFileEntityRef<'a>, SourceFileInventoryRow<'a>) {
        let subject = SourceFileEntityRef {
            id: "repository:demo",
            kind: "repository",
            identity_scheme_json: scheme,
            scope_json: scope,
        };
        let object = SourceFileEntityRef {
            id: "file:src/a.ts",
            kind: "file",
            identity_scheme_json: scheme,
            scope_json: scope,
        };
        let row = SourceFileInventoryRow {
            fact_id: "fact:repository-file:00000000:deadbeef",
            evidence_id: "evidence:repository-file:00000000",
            locator,
            digest_algorithm: "sha256",
            digest_value,
            input_digest_json,
            object,
        };
        (subject, row)
    }

    #[test]
    fn encodes_single_source_file_fact_roundtrip_count() {
        let scheme = r#"{"id":"workspai.graph.portable-entity","version":"1"}"#;
        let scope = r#"{"kind":"project","projectIds":["demo"]}"#;
        let digest_value = "ab".repeat(32);
        let input_digest_json = format!(r#"{{"algorithm":"sha256","value":"{digest_value}"}}"#);
        let (subject, row) =
            sample_request("src/a.ts", &digest_value, &input_digest_json, scheme, scope);
        let bytes = encode_source_file_compact(&SourceFileProjectionRequest {
            subject,
            scope_json: scope,
            provider_id: "workspai.graph.provider.repository-files",
            provider_version: "0.1.0-candidate",
            rows: std::slice::from_ref(&row),
        })
        .expect("encode");
        assert!(bytes.starts_with(b"WGF1"));
        assert_eq!(compact_batch_fact_count(&bytes).ok(), Some(1));
        let canonical = compose_fact_canonical(&bytes).expect("canonical");
        assert_eq!(canonical.len(), 1);
        assert!(canonical[0].contains("source.file"));
        assert!(canonical[0].contains("contains"));
        assert!(canonical[0].contains("src/a.ts"));
    }

    #[test]
    fn rejects_oversized_string_before_building_wire_bytes() {
        let scheme = r#"{"id":"workspai.graph.portable-entity","version":"1"}"#;
        let scope = r#"{"kind":"project","projectIds":["demo"]}"#;
        let digest_value = "ab".repeat(32);
        let input_digest_json = format!(r#"{{"algorithm":"sha256","value":"{digest_value}"}}"#);
        let oversized = "x".repeat(MAX_COMPACT_STRING_BYTES + 1);
        let (subject, row) =
            sample_request(&oversized, &digest_value, &input_digest_json, scheme, scope);
        let err = encode_source_file_compact(&SourceFileProjectionRequest {
            subject,
            scope_json: scope,
            provider_id: "workspai.graph.provider.repository-files",
            provider_version: "0.1.0-candidate",
            rows: std::slice::from_ref(&row),
        });
        assert_eq!(err, Err(ComposeError::Limit));
    }

    #[test]
    fn accepts_exact_cumulative_string_budget_then_rejects_next_unique() {
        let mut table = StringTable::new();
        let fill = "x".repeat(MAX_COMPACT_STRING_BYTES);
        assert_eq!(table.id(&fill).ok(), Some(1));
        assert_eq!(table.table_bytes, MAX_COMPACT_STRING_BYTES);
        assert_eq!(table.id("y"), Err(ComposeError::Limit));
    }

    #[test]
    fn rejects_cumulative_unique_bytes_under_per_string_cap() {
        // Review probe shape: each string < 16MiB, sum > 16MiB.
        let mut table = StringTable::new();
        let half = MAX_COMPACT_STRING_BYTES / 2 + 1;
        assert!(half <= MAX_COMPACT_STRING_BYTES);
        let left = "L".repeat(half);
        let right = "R".repeat(half);
        assert!(table.id(&left).is_ok());
        assert_eq!(table.id(&right), Err(ComposeError::Limit));
        assert!(table.table_bytes <= MAX_COMPACT_STRING_BYTES);
    }

    #[test]
    fn deduplicated_string_does_not_consume_budget_twice() {
        let mut table = StringTable::new();
        let shared = "Z".repeat(MAX_COMPACT_STRING_BYTES);
        let first = table.id(&shared).expect("first insert");
        let second = table.id(&shared).expect("dedupe");
        assert_eq!(first, second);
        assert_eq!(table.table_bytes, MAX_COMPACT_STRING_BYTES);
    }

    #[test]
    fn rejects_two_large_unique_locators_before_decoder_limit() {
        let scheme = r#"{"id":"workspai.graph.portable-entity","version":"1"}"#;
        let scope = r#"{"kind":"project","projectIds":["demo"]}"#;
        let digest_value = "ab".repeat(32);
        let input_digest_json = format!(r#"{{"algorithm":"sha256","value":"{digest_value}"}}"#);
        let nine_mib = 9 * 1024 * 1024;
        let left_locator = "L".repeat(nine_mib);
        let right_locator = "R".repeat(nine_mib);
        let (subject, left) = sample_request(
            &left_locator,
            &digest_value,
            &input_digest_json,
            scheme,
            scope,
        );
        let right = SourceFileInventoryRow {
            fact_id: "fact:repository-file:00000001:deadbeef",
            evidence_id: "evidence:repository-file:00000001",
            locator: &right_locator,
            digest_algorithm: "sha256",
            digest_value: &digest_value,
            input_digest_json: &input_digest_json,
            object: SourceFileEntityRef {
                id: "file:src/b.ts",
                kind: "file",
                identity_scheme_json: scheme,
                scope_json: scope,
            },
        };
        let err = encode_source_file_compact(&SourceFileProjectionRequest {
            subject,
            scope_json: scope,
            provider_id: "workspai.graph.provider.repository-files",
            provider_version: "0.1.0-candidate",
            rows: &[left, right],
        });
        assert_eq!(err, Err(ComposeError::Limit));
    }
}
