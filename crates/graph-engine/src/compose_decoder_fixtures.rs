//! Decoder contract tests driven by TypeScript encoder goldens.

pub(crate) const MANIFEST_SCHEMA: &str = "workspai.graph.compact-fact-decoder-fixtures.v1";
pub(crate) const ENCODER_MODULE: &str = "packages/graph/src/application/compact-fact-ir.ts";
pub(crate) const CANONICAL_REFERENCE: &str =
    "packages/graph/src/application/compose-graph.ts#semanticFactCanonical";

pub(crate) fn fixture_root() -> std::path::PathBuf {
    std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../packages/graph/fixtures/compact-fact-decoder")
}

pub(crate) fn read_fixture(relative: &str) -> Vec<u8> {
    std::fs::read(fixture_root().join(relative)).unwrap_or_else(|error| {
        panic!("fixture read {}: {error}", fixture_root().display());
    })
}

#[derive(serde::Deserialize)]
pub(crate) struct WireFile {
    pub file: String,
    pub sha256: String,
}

#[derive(serde::Deserialize)]
pub(crate) struct FixtureCase {
    pub id: String,
    #[serde(rename = "factCount")]
    pub fact_count: usize,
    pub canonical: Vec<String>,
    pub wire: WireCase,
}

#[derive(serde::Deserialize)]
pub(crate) struct WireCase {
    pub v1: WireFile,
    pub v2: WireFile,
}

#[derive(serde::Deserialize)]
struct ManifestEncoder {
    module: String,
    canonical: String,
}

#[derive(serde::Deserialize)]
struct ManifestBody {
    schema: String,
    encoder: ManifestEncoder,
    cases: Vec<FixtureCase>,
}

pub(crate) struct ValidatedManifest {
    pub cases: Vec<FixtureCase>,
}

pub(crate) fn load_validated_manifest() -> Result<ValidatedManifest, String> {
    let path = fixture_root().join("manifest.v1.json");
    let text = std::fs::read_to_string(&path)
        .map_err(|error| format!("read manifest {}: {error}", path.display()))?;
    let body: ManifestBody =
        serde_json::from_str(&text).map_err(|error| format!("parse manifest: {error}"))?;
    if body.schema != MANIFEST_SCHEMA {
        return Err(format!(
            "unexpected manifest schema {} (expected {MANIFEST_SCHEMA})",
            body.schema
        ));
    }
    if body.encoder.module != ENCODER_MODULE {
        return Err(format!(
            "unexpected encoder module {} (expected {ENCODER_MODULE})",
            body.encoder.module
        ));
    }
    if body.encoder.canonical != CANONICAL_REFERENCE {
        return Err(format!(
            "unexpected canonical reference {} (expected {CANONICAL_REFERENCE})",
            body.encoder.canonical
        ));
    }
    Ok(ValidatedManifest { cases: body.cases })
}

#[cfg(test)]
mod tests {
    use crate::compose::{compose_fact_canonical, ComposeError};
    use crate::graph_compose::{
        test_decode_compact_batch, test_decode_compact_batch_canonical_keys, ComposeFailure,
    };
    use crate::sha256;

    use super::*;

    fn sha256_hex(bytes: &[u8]) -> String {
        sha256::hex32(&sha256::sha256(bytes))
    }

    fn assert_wire_matches(case: &FixtureCase, wire: &WireFile, label: &str) {
        let bytes = read_fixture(&wire.file);
        assert_eq!(
            sha256_hex(&bytes),
            wire.sha256,
            "{} {} sha256",
            case.id,
            label
        );
        let canonical = compose_fact_canonical(&bytes).unwrap_or_else(|error| {
            panic!("{} {} compose_fact_canonical: {error:?}", case.id, label)
        });
        assert_eq!(
            canonical.len(),
            case.fact_count,
            "{} {} fact count",
            case.id,
            label
        );
        assert_eq!(canonical, case.canonical, "{} {} canonical", case.id, label);
    }

    #[test]
    fn manifest_contract_is_valid() {
        load_validated_manifest().expect("manifest contract");
    }

    #[test]
    fn typescript_encoder_goldens_match_v1_and_v2_wire() {
        let manifest = load_validated_manifest().expect("manifest");
        assert!(
            manifest.cases.len() >= 6,
            "expected a broad decoder matrix, got {}",
            manifest.cases.len()
        );
        for case in &manifest.cases {
            assert_wire_matches(case, &case.wire.v1, "v1");
            assert_wire_matches(case, &case.wire.v2, "v2");
            let v1 = compose_fact_canonical(&read_fixture(&case.wire.v1.file)).expect("v1");
            let v2 = compose_fact_canonical(&read_fixture(&case.wire.v2.file)).expect("v2");
            assert_eq!(v1, v2, "{} v1/v2 parity", case.id);
        }
    }

    #[test]
    fn b1_ingest_sink_matches_manifest_on_v1_and_v2() {
        let manifest = load_validated_manifest().expect("manifest");
        for case in &manifest.cases {
            for (label, wire) in [("v1", &case.wire.v1), ("v2", &case.wire.v2)] {
                let bytes = read_fixture(&wire.file);
                let sink =
                    test_decode_compact_batch_canonical_keys(&bytes).unwrap_or_else(|error| {
                        panic!("{} {} decode_compact_batch: {error:?}", case.id, label)
                    });
                assert_eq!(
                    sink.len(),
                    case.fact_count,
                    "{} {} sink fact count",
                    case.id,
                    label
                );
                assert_eq!(sink, case.canonical, "{} {} sink canonical", case.id, label);
                let render = compose_fact_canonical(&bytes).unwrap_or_else(|error| {
                    panic!("{} {} compose_fact_canonical: {error:?}", case.id, label)
                });
                assert_eq!(sink, render, "{} {} sink vs render", case.id, label);
            }
        }
    }

    #[test]
    fn rejects_truncated_typescript_v2_batch() {
        let manifest = load_validated_manifest().expect("manifest");
        let case = &manifest.cases[0];
        let bytes = read_fixture(&case.wire.v2.file);
        let truncated = &bytes[..bytes.len().saturating_sub(3)];
        assert_eq!(
            compose_fact_canonical(truncated),
            Err(ComposeError::Truncated)
        );
        assert_eq!(
            test_decode_compact_batch(truncated),
            Err(ComposeFailure::Parse),
            "ingest sink truncated v2 batch"
        );
    }

    #[test]
    fn b1_sink_matches_negative_golden_fixtures() {
        #[derive(serde::Deserialize)]
        struct NegativeCase {
            id: String,
            file: String,
            error: String,
        }
        #[derive(serde::Deserialize)]
        struct NegativeManifest {
            schema: String,
            cases: Vec<NegativeCase>,
        }

        let path = fixture_root().join("negative/manifest.v1.json");
        let text = std::fs::read_to_string(&path)
            .unwrap_or_else(|error| panic!("read {}: {error}", path.display()));
        let body: NegativeManifest = serde_json::from_str(&text).expect("parse negative manifest");
        assert_eq!(
            body.schema,
            "workspai.graph.compact-fact-decoder-negative-fixtures.v1"
        );

        for case in &body.cases {
            let relative = format!("negative/{}", case.file);
            let bytes = read_fixture(&relative);
            let expected = match case.error.as_str() {
                "Limit" => ComposeFailure::Limit,
                _ => ComposeFailure::Parse,
            };
            assert_eq!(
                test_decode_compact_batch(&bytes),
                Err(expected),
                "negative golden {}",
                case.id
            );
        }
    }
}
