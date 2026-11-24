//! Programmatic invalid WGF batches for decoder contract tests.

#[cfg(test)]
pub(crate) mod wire {
    use super::super::compose::{
        COMPACT_FACT_MAGIC, COMPACT_FACT_VARINT_VERSION, COMPACT_FACT_VERSION,
    };

    pub struct BatchBuilder {
        varint: bool,
        pub(crate) strings: Vec<Vec<u8>>,
        pub(crate) facts: Vec<(u32, Vec<u32>)>,
    }

    impl BatchBuilder {
        pub fn v1() -> Self {
            Self {
                varint: false,
                strings: vec![Vec::new()],
                facts: Vec::new(),
            }
        }

        pub fn v2() -> Self {
            Self {
                varint: true,
                strings: vec![Vec::new()],
                facts: Vec::new(),
            }
        }

        pub fn intern(&mut self, value: &str) -> u32 {
            let id = self.strings.len() as u32;
            self.strings.push(value.as_bytes().to_vec());
            id
        }

        pub fn intern_bytes(&mut self, value: &[u8]) -> u32 {
            let id = self.strings.len() as u32;
            self.strings.push(value.to_vec());
            id
        }

        pub fn push_fact(&mut self, flags: u32, words: &[u32]) {
            self.facts.push((flags, words.to_vec()));
        }

        pub fn string_count(&self) -> usize {
            self.strings.len()
        }

        pub fn build(&self) -> Vec<u8> {
            let mut bytes = Vec::new();
            bytes.extend_from_slice(COMPACT_FACT_MAGIC);
            push_u32(
                &mut bytes,
                if self.varint {
                    COMPACT_FACT_VARINT_VERSION
                } else {
                    COMPACT_FACT_VERSION
                },
            );
            write_count(self.varint, &mut bytes, self.facts.len() as u32);
            write_count(self.varint, &mut bytes, self.strings.len() as u32);
            for value in &self.strings {
                write_count(self.varint, &mut bytes, value.len() as u32);
                bytes.extend_from_slice(value);
            }
            for (flags, words) in &self.facts {
                write_count(self.varint, &mut bytes, *flags);
                for word in words {
                    write_count(self.varint, &mut bytes, *word);
                }
            }
            bytes
        }

        pub fn build_with_trailing(&self, trailing: u8) -> Vec<u8> {
            let mut bytes = self.build();
            bytes.push(trailing);
            bytes
        }
    }

    fn push_u32(bytes: &mut Vec<u8>, value: u32) {
        bytes.extend_from_slice(&value.to_le_bytes());
    }

    fn write_count(varint: bool, bytes: &mut Vec<u8>, value: u32) {
        if varint {
            push_varint(bytes, value);
        } else {
            push_u32(bytes, value);
        }
    }

    pub fn push_varint(bytes: &mut Vec<u8>, mut value: u32) {
        loop {
            let mut byte = (value & 0x7f) as u8;
            value >>= 7;
            if value != 0 {
                byte |= 0x80;
            }
            bytes.push(byte);
            if value == 0 {
                break;
            }
        }
    }

    pub fn push_minimal_entity_fact(builder: &mut BatchBuilder) {
        let scheme = builder.intern(r#"{"id":"workspai.graph.portable-entity","version":"1"}"#);
        let scope = builder.intern(r#"{"kind":"project","projectIds":["app"]}"#);
        let input_digest = builder.intern(r#"{"algorithm":"sha256","value":"ab"}"#);
        let authority = builder.intern("observed");
        let confidence = builder.intern("1");
        let derivation = builder.intern("extracted");
        let fact_id = builder.intern("fact:1");
        let fact_type = builder.intern("source.static-import");
        let freshness = builder.intern("current");
        let object_id = builder.intern("module:left");
        let object_kind = builder.intern("module");
        let predicate = builder.intern("imports");
        let provider = builder.intern("workspai.graph.provider.ecmascript-imports");
        let version = builder.intern("1");
        let subject_id = builder.intern("file:src/a.ts");
        let subject_kind = builder.intern("file");
        builder.push_fact(
            0,
            &[
                authority,
                confidence,
                derivation,
                0,
                fact_id,
                fact_type,
                freshness,
                input_digest,
                object_id,
                scheme,
                object_kind,
                scope,
                predicate,
                provider,
                version,
                scope,
                subject_id,
                scheme,
                subject_kind,
                scope,
                0,
            ],
        );
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::wire::{push_minimal_entity_fact, push_varint, BatchBuilder};
    use crate::compose::{
        compact_batch_fact_count, compose_fact_canonical, ComposeError, COMPACT_FACT_MAGIC,
        MAX_COMPACT_EVIDENCE, MAX_COMPACT_EXTENSIONS, MAX_COMPACT_FACTS, MAX_COMPACT_INPUT_BYTES,
        MAX_COMPACT_LIFECYCLE, MAX_COMPACT_STRINGS, MAX_COMPACT_STRING_BYTES,
    };
    use crate::compose_decoder_fixtures::{
        fixture_root, load_validated_manifest, read_fixture, MANIFEST_SCHEMA,
    };
    use crate::graph_compose::{test_decode_compact_batch, ComposeFailure};

    fn sink_failure_from_render(error: ComposeError) -> ComposeFailure {
        match error {
            ComposeError::Limit => ComposeFailure::Limit,
            ComposeError::Truncated | ComposeError::Invalid => ComposeFailure::Parse,
        }
    }

    fn assert_err(bytes: &[u8], expected: ComposeError) {
        assert_eq!(
            compose_fact_canonical(bytes),
            Err(expected),
            "batch len {}",
            bytes.len()
        );
        assert_eq!(
            test_decode_compact_batch(bytes),
            Err(sink_failure_from_render(expected)),
            "ingest sink batch len {}",
            bytes.len()
        );
    }

    fn assert_err_both<F>(build: F, expected: ComposeError)
    where
        F: Fn(bool) -> Vec<u8>,
    {
        assert_err(&build(false), expected);
        assert_err(&build(true), expected);
    }

    #[test]
    fn rejects_trailing_bytes_after_facts() {
        assert_err_both(
            |varint| {
                let mut builder = if varint {
                    BatchBuilder::v2()
                } else {
                    BatchBuilder::v1()
                };
                push_minimal_entity_fact(&mut builder);
                builder.build_with_trailing(0xff)
            },
            ComposeError::Invalid,
        );
    }

    #[test]
    fn rejects_truncated_header_and_body() {
        let valid = {
            let mut builder = BatchBuilder::v2();
            push_minimal_entity_fact(&mut builder);
            builder.build()
        };
        assert_err(
            &valid[..valid.len().saturating_sub(4)],
            ComposeError::Truncated,
        );
        assert_err(b"WGF", ComposeError::Truncated);
    }

    #[test]
    fn rejects_unterminated_varint_in_header() {
        let mut bytes = Vec::from(*COMPACT_FACT_MAGIC);
        push_varint(&mut bytes, 2);
        bytes.extend_from_slice(&[0x80, 0x80, 0x80, 0x80, 0x80, 0x80]);
        assert_err(&bytes, ComposeError::Invalid);
    }

    #[test]
    fn rejects_varint_overflow() {
        let mut bytes = Vec::from(*COMPACT_FACT_MAGIC);
        push_varint(&mut bytes, 2);
        // u32 overflow on fifth continuation byte
        bytes.extend_from_slice(&[0x80, 0x80, 0x80, 0x80, 0x10]);
        assert_err(&bytes, ComposeError::Invalid);
    }

    #[test]
    fn rejects_invalid_utf8_in_string_table() {
        let mut builder = BatchBuilder::v1();
        builder.intern_bytes(&[0xff]);
        builder.push_fact(
            0,
            &[
                1, 1, 1, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0,
            ],
        );
        assert_err(&builder.build(), ComposeError::Invalid);
    }

    #[test]
    fn rejects_empty_required_string_fields() {
        let mut broken = BatchBuilder::v2();
        let scheme = broken.intern(r#"{"id":"workspai.graph.portable-entity","version":"1"}"#);
        let scope = broken.intern(r#"{"kind":"project","projectIds":["app"]}"#);
        let input_digest = broken.intern(r#"{"algorithm":"sha256","value":"ab"}"#);
        let authority = broken.intern("observed");
        let confidence = broken.intern("1");
        let derivation = broken.intern("extracted");
        let fact_type = broken.intern("t");
        let freshness = broken.intern("current");
        let object_id = broken.intern("module:left");
        let object_kind = broken.intern("module");
        let predicate = broken.intern("imports");
        let provider = broken.intern("provider");
        let version = broken.intern("1");
        let subject_id = broken.intern("file:src/a.ts");
        let subject_kind = broken.intern("file");
        broken.push_fact(
            0,
            &[
                authority,
                confidence,
                derivation,
                0,
                0,
                fact_type,
                freshness,
                input_digest,
                object_id,
                scheme,
                object_kind,
                scope,
                predicate,
                provider,
                version,
                scope,
                subject_id,
                scheme,
                subject_kind,
                scope,
                0,
            ],
        );
        assert_err(&broken.build(), ComposeError::Invalid);
    }

    #[test]
    fn rejects_out_of_range_string_index_in_fact_body() {
        let mut builder = BatchBuilder::v2();
        push_minimal_entity_fact(&mut builder);
        let mut words = builder.facts[0].1.clone();
        words[0] = 99_999;
        builder.facts[0].1 = words;
        assert_err(&builder.build(), ComposeError::Invalid);
    }

    #[test]
    fn rejects_out_of_range_index_in_evidence_extensions_and_lifecycle() {
        let mut evidence = BatchBuilder::v2();
        let scheme = evidence.intern(r#"{"id":"workspai.graph.portable-entity","version":"1"}"#);
        let scope = evidence.intern(r#"{"kind":"project","projectIds":["app"]}"#);
        let input_digest = evidence.intern(r#"{"algorithm":"sha256","value":"ab"}"#);
        let authority = evidence.intern("observed");
        let confidence = evidence.intern("1");
        let derivation = evidence.intern("extracted");
        let fact_id = evidence.intern("fact:1");
        let fact_type = evidence.intern("t");
        let freshness = evidence.intern("current");
        let object_id = evidence.intern("module:left");
        let object_kind = evidence.intern("module");
        let predicate = evidence.intern("imports");
        let provider = evidence.intern("provider");
        let version = evidence.intern("1");
        let subject_id = evidence.intern("file:src/a.ts");
        let subject_kind = evidence.intern("file");
        let digest_value = evidence.intern("ab");
        let evidence_id = evidence.intern("evidence:1");
        let locator = evidence.intern("loc");
        let source_kind = evidence.intern("source-file");
        evidence.push_fact(
            0,
            &[
                authority,
                confidence,
                derivation,
                1,
                0,
                99_999,
                digest_value,
                evidence_id,
                locator,
                source_kind,
                fact_id,
                fact_type,
                freshness,
                input_digest,
                object_id,
                scheme,
                object_kind,
                scope,
                predicate,
                provider,
                version,
                scope,
                subject_id,
                scheme,
                subject_kind,
                scope,
                1,
                99_999,
            ],
        );
        assert_err(&evidence.build(), ComposeError::Invalid);

        let mut extensions = BatchBuilder::v2();
        let scheme = extensions.intern(r#"{"id":"workspai.graph.portable-entity","version":"1"}"#);
        let scope = extensions.intern(r#"{"kind":"project","projectIds":["app"]}"#);
        let input_digest = extensions.intern(r#"{"algorithm":"sha256","value":"ab"}"#);
        let authority = extensions.intern("observed");
        let confidence = extensions.intern("1");
        let derivation = extensions.intern("extracted");
        let fact_id = extensions.intern("fact:1");
        let fact_type = extensions.intern("t");
        let freshness = extensions.intern("current");
        let object_id = extensions.intern("module:left");
        let object_kind = extensions.intern("module");
        let predicate = extensions.intern("imports");
        let provider = extensions.intern("provider");
        let version = extensions.intern("1");
        let subject_id = extensions.intern("file:src/a.ts");
        let subject_kind = extensions.intern("file");
        let extension_value = extensions.intern("value");
        extensions.push_fact(
            1,
            &[
                authority,
                confidence,
                derivation,
                0,
                1,
                99_999,
                extension_value,
                fact_id,
                fact_type,
                freshness,
                input_digest,
                object_id,
                scheme,
                object_kind,
                scope,
                predicate,
                provider,
                version,
                scope,
                subject_id,
                scheme,
                subject_kind,
                scope,
                0,
            ],
        );
        assert_err(&extensions.build(), ComposeError::Invalid);
    }

    #[test]
    fn rejects_invalid_confidence_token_and_input_digest_object() {
        let mut bad_token = BatchBuilder::v2();
        let scheme = bad_token.intern(r#"{"id":"workspai.graph.portable-entity","version":"1"}"#);
        let scope = bad_token.intern(r#"{"kind":"project","projectIds":["app"]}"#);
        let authority = bad_token.intern("observed");
        let confidence = bad_token.intern("not-json-token");
        let derivation = bad_token.intern("extracted");
        let fact_id = bad_token.intern("fact:1");
        let fact_type = bad_token.intern("t");
        let freshness = bad_token.intern("current");
        let bad_object = bad_token.intern("not-an-object");
        let object_id = bad_token.intern("module:left");
        let object_kind = bad_token.intern("module");
        let predicate = bad_token.intern("imports");
        let provider = bad_token.intern("provider");
        let version = bad_token.intern("1");
        let subject_id = bad_token.intern("file:src/a.ts");
        let subject_kind = bad_token.intern("file");
        bad_token.push_fact(
            0,
            &[
                authority,
                confidence,
                derivation,
                0,
                fact_id,
                fact_type,
                freshness,
                bad_object,
                object_id,
                scheme,
                object_kind,
                scope,
                predicate,
                provider,
                version,
                scope,
                subject_id,
                scheme,
                subject_kind,
                scope,
                0,
            ],
        );
        assert_err(&bad_token.build(), ComposeError::Invalid);
    }

    #[test]
    fn rejects_header_and_table_limits() {
        let mut bytes = {
            let mut builder = BatchBuilder::v1();
            push_minimal_entity_fact(&mut builder);
            builder.build()
        };
        bytes[8..12].copy_from_slice(&(MAX_COMPACT_FACTS as u32 + 1).to_le_bytes());
        assert_err(&bytes, ComposeError::Limit);

        let mut bytes = {
            let mut builder = BatchBuilder::v1();
            push_minimal_entity_fact(&mut builder);
            builder.build()
        };
        bytes[12..16].copy_from_slice(&(MAX_COMPACT_STRINGS as u32 + 1).to_le_bytes());
        assert_err(&bytes, ComposeError::Limit);

        let mut bytes = {
            let mut builder = BatchBuilder::v1();
            push_minimal_entity_fact(&mut builder);
            builder.build()
        };
        bytes[12..16].copy_from_slice(&0u32.to_le_bytes());
        assert_err(&bytes, ComposeError::Limit);
    }

    #[test]
    fn rejects_string_table_byte_budget() {
        let mut builder = BatchBuilder::v1();
        push_minimal_entity_fact(&mut builder);
        let mut bytes = builder.build();
        bytes[16..20].copy_from_slice(&(MAX_COMPACT_STRING_BYTES as u32 + 1).to_le_bytes());
        assert_err(&bytes, ComposeError::Limit);
    }

    #[test]
    fn rejects_evidence_extensions_and_lifecycle_count_limits() {
        let mut evidence = BatchBuilder::v2();
        let scheme = evidence.intern(r#"{"id":"workspai.graph.portable-entity","version":"1"}"#);
        let scope = evidence.intern(r#"{"kind":"project","projectIds":["app"]}"#);
        let input_digest = evidence.intern(r#"{"algorithm":"sha256","value":"ab"}"#);
        let mut words = vec![
            evidence.intern("observed"),
            evidence.intern("1"),
            evidence.intern("extracted"),
            MAX_COMPACT_EVIDENCE as u32 + 1,
        ];
        words.extend_from_slice(&[
            evidence.intern("fact:1"),
            evidence.intern("t"),
            evidence.intern("current"),
            input_digest,
            evidence.intern("module:left"),
            scheme,
            evidence.intern("module"),
            scope,
            evidence.intern("imports"),
            evidence.intern("provider"),
            evidence.intern("1"),
            scope,
            evidence.intern("file:src/a.ts"),
            scheme,
            evidence.intern("file"),
            scope,
            0,
        ]);
        evidence.push_fact(0, &words);
        assert_err(&evidence.build(), ComposeError::Limit);

        let mut extensions = BatchBuilder::v2();
        let scheme = extensions.intern(r#"{"id":"workspai.graph.portable-entity","version":"1"}"#);
        let scope = extensions.intern(r#"{"kind":"project","projectIds":["app"]}"#);
        let input_digest = extensions.intern(r#"{"algorithm":"sha256","value":"ab"}"#);
        let mut words = vec![
            extensions.intern("observed"),
            extensions.intern("1"),
            extensions.intern("extracted"),
            0,
            MAX_COMPACT_EXTENSIONS as u32 + 1,
        ];
        words.extend_from_slice(&[
            extensions.intern("fact:1"),
            extensions.intern("t"),
            extensions.intern("current"),
            input_digest,
            extensions.intern("module:left"),
            scheme,
            extensions.intern("module"),
            scope,
            extensions.intern("imports"),
            extensions.intern("provider"),
            extensions.intern("1"),
            scope,
            extensions.intern("file:src/a.ts"),
            scheme,
            extensions.intern("file"),
            scope,
            0,
        ]);
        extensions.push_fact(1, &words);
        assert_err(&extensions.build(), ComposeError::Limit);

        let mut extensions_zero = BatchBuilder::v2();
        push_minimal_entity_fact(&mut extensions_zero);
        let mut words = extensions_zero.facts[0].1.clone();
        words.insert(4, 0);
        extensions_zero.facts[0].0 = 1;
        extensions_zero.facts[0].1 = words;
        assert_err(&extensions_zero.build(), ComposeError::Limit);

        let mut lifecycle = BatchBuilder::v2();
        let scheme = lifecycle.intern(r#"{"id":"workspai.graph.portable-entity","version":"1"}"#);
        let scope = lifecycle.intern(r#"{"kind":"project","projectIds":["app"]}"#);
        let input_digest = lifecycle.intern(r#"{"algorithm":"sha256","value":"ab"}"#);
        let mut words = vec![
            lifecycle.intern("observed"),
            lifecycle.intern("1"),
            lifecycle.intern("extracted"),
            0,
            lifecycle.intern("fact:1"),
            lifecycle.intern("t"),
            lifecycle.intern("current"),
            input_digest,
            lifecycle.intern("module:left"),
            scheme,
            lifecycle.intern("module"),
            scope,
            lifecycle.intern("imports"),
            lifecycle.intern("provider"),
            lifecycle.intern("1"),
            scope,
            lifecycle.intern("file:src/a.ts"),
            scheme,
            lifecycle.intern("file"),
            scope,
            MAX_COMPACT_LIFECYCLE as u32 + 1,
        ];
        lifecycle.push_fact(0, &words);
        assert_err(&lifecycle.build(), ComposeError::Limit);
    }

    #[test]
    fn rejects_input_larger_than_kernel_budget() {
        let oversized = vec![0u8; MAX_COMPACT_INPUT_BYTES + 1];
        assert_err(&oversized, ComposeError::Limit);
        assert_eq!(
            compact_batch_fact_count(&oversized),
            Err(ComposeError::Limit)
        );
    }

    #[test]
    fn minimal_entity_batch_is_valid() {
        let mut builder = BatchBuilder::v2();
        push_minimal_entity_fact(&mut builder);
        assert!(compose_fact_canonical(&builder.build()).is_ok());
    }

    #[test]
    fn rejects_unknown_fact_flags() {
        let mut builder = BatchBuilder::v2();
        push_minimal_entity_fact(&mut builder);
        builder.facts[0].0 = 1 << 16;
        assert_err(&builder.build(), ComposeError::Invalid);
    }

    #[test]
    fn targeted_corruption_of_typescript_v2_golden() {
        let manifest = load_validated_manifest().expect("manifest");
        let case = manifest
            .cases
            .iter()
            .find(|item| item.id == "entity-import-rich")
            .expect("golden case");
        let mut bytes = read_fixture(&case.wire.v2.file);
        let needle = b"observed";
        let offset = bytes
            .windows(needle.len())
            .position(|window| window == needle)
            .expect("authority string in golden batch");
        bytes[offset] = 0xff;
        assert_err(&bytes, ComposeError::Invalid);
    }

    #[test]
    fn rejects_malformed_json_fragments_in_wire() {
        for (confidence, input_digest) in [
            ("{garbage}", r#"{"algorithm":"sha256","value":"ab"}"#),
            ("0.9", "{garbage}"),
            ("\"unterminated", r#"{"algorithm":"sha256","value":"ab"}"#),
            ("null-extra", r#"{"algorithm":"sha256","value":"ab"}"#),
        ] {
            let mut batch = BatchBuilder::v2();
            let scheme = batch.intern(r#"{"id":"workspai.graph.portable-entity","version":"1"}"#);
            let scope = batch.intern(r#"{"kind":"project","projectIds":["app"]}"#);
            let authority = batch.intern("observed");
            let derivation = batch.intern("extracted");
            let fact_id = batch.intern("fact:1");
            let fact_type = batch.intern("t");
            let freshness = batch.intern("current");
            let confidence = batch.intern(confidence);
            let input_digest = batch.intern(input_digest);
            let object_id = batch.intern("module:left");
            let object_kind = batch.intern("module");
            let predicate = batch.intern("imports");
            let provider = batch.intern("provider");
            let version = batch.intern("1");
            let subject_id = batch.intern("file:src/a.ts");
            let subject_kind = batch.intern("file");
            batch.push_fact(
                0,
                &[
                    authority,
                    confidence,
                    derivation,
                    0,
                    fact_id,
                    fact_type,
                    freshness,
                    input_digest,
                    object_id,
                    scheme,
                    object_kind,
                    scope,
                    predicate,
                    provider,
                    version,
                    scope,
                    subject_id,
                    scheme,
                    subject_kind,
                    scope,
                    0,
                ],
            );
            assert_err(&batch.build(), ComposeError::Invalid);
        }
    }

    #[test]
    fn write_negative_fixture_files_for_node() {
        if std::env::var("WRITE_COMPACT_FACT_DECODER_FIXTURES") != Ok("1".into()) {
            return;
        }
        let root = fixture_root().join("negative");
        fs::create_dir_all(&root).expect("negative dir");
        let samples: [(&str, fn() -> Vec<u8>); 4] = [
            ("trailing-byte.v2.wgf", || {
                let mut builder = BatchBuilder::v2();
                push_minimal_entity_fact(&mut builder);
                builder.build_with_trailing(0xff)
            }),
            ("bad-string-index.v2.wgf", || {
                let mut builder = BatchBuilder::v2();
                push_minimal_entity_fact(&mut builder);
                builder.facts[0].1[0] = 50_000;
                builder.build()
            }),
            ("invalid-utf8-string-table.v1.wgf", || {
                let mut builder = BatchBuilder::v1();
                builder.intern_bytes(&[0xff]);
                builder.push_fact(
                    0,
                    &[
                        1, 1, 1, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0,
                    ],
                );
                builder.build()
            }),
            ("unterminated-varint.v2.wgf", || {
                let mut bytes = Vec::from(*COMPACT_FACT_MAGIC);
                push_varint(&mut bytes, 2);
                bytes.extend_from_slice(&[0x80, 0x80, 0x80, 0x80, 0x80]);
                bytes
            }),
        ];
        let mut entries = Vec::new();
        for (file, build) in samples {
            let bytes = build();
            fs::write(root.join(file), &bytes).expect("write negative");
            entries.push(serde_json::json!({
                "id": file.trim_end_matches(".v1.wgf").trim_end_matches(".v2.wgf"),
                "file": file,
                "error": "Invalid",
            }));
        }
        let negative_manifest = serde_json::json!({
            "schema": "workspai.graph.compact-fact-decoder-negative-fixtures.v1",
            "parentSchema": MANIFEST_SCHEMA,
            "cases": entries,
        });
        fs::write(
            root.join("manifest.v1.json"),
            format!("{negative_manifest}\n"),
        )
        .expect("write negative manifest");
    }
}
