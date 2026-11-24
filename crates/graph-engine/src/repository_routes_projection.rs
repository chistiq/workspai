//! Complete route observation -> portable identity -> compact projection.
//! No route observation or entity/fact object is reconstructed by the host.
use crate::compose::{ComposeError, MAX_COMPACT_FACTS, MAX_COMPACT_INPUT_BYTES};
use crate::observed_edge_compact::{
    encode_observed_edge_compact, CompactEntityRef, ObservedEdgeCompactRequest,
    ObservedEdgeCompactRow,
};
use crate::portable_identity::{resolve, uri_encode, IdentityResult};
use crate::repository_routes::{
    may_contain_route_token, observe_routes, syntax_view, RouteObservation,
};
use crate::repository_routes_batch::ExtensionCode;

pub struct RouteProjectionContext<'a> {
    pub locator: &'a str,
    pub source: &'a str,
    pub extension: &'a str,
    pub scope_json: &'a str,
    pub provider_id: &'a str,
    pub provider_version: &'a str,
    pub input_index: u32,
    pub digest_algorithm: &'a str,
    pub digest_value: &'a str,
    pub input_digest_json: &'a str,
    pub remaining: u32,
}
const SCHEME: &str = r#"{"id":"workspai.graph.portable-entity","version":"1"}"#;

pub fn project(c: &RouteProjectionContext<'_>) -> Result<Vec<u8>, ComposeError> {
    if c.source.len() > 4 * 1024 * 1024
        || c.remaining > 100_000
        || ExtensionCode::from_extension(c.extension).is_none()
    {
        return Err(ComposeError::Limit);
    }
    crate::json_strict::validate_object_fragment(c.scope_json)?;
    let observation = if may_contain_route_token(c.source) {
        observe_routes(&syntax_view(c.source, c.extension), c.extension)
    } else {
        RouteObservation {
            routes: vec![],
            proven_dynamic: 0,
            unproven_route_shaped: 0,
            extra_candidates: 0,
        }
    };
    let IdentityResult::Accepted { id: subject, .. } =
        resolve("workspai", "file", c.locator, false)
    else {
        return Err(ComposeError::Invalid);
    };
    let evidence = format!("evidence:literal-route:{:08}", c.input_index);
    let mut ids = Vec::new();
    let mut objects = Vec::new();
    let mut accepted = Vec::new();
    let mut identity_rejected = 0u32;
    let mut truncated = 0u32;
    for (index, route) in observation.routes.iter().enumerate() {
        if ids.len() >= c.remaining as usize {
            truncated = 1;
            break;
        }
        let locator = format!(
            "encoded/{}",
            uri_encode(&format!(
                "{} {}",
                route.method,
                if route.path.is_empty() {
                    "/"
                } else {
                    &route.path
                }
            ))
            .replace('.', "%2E")
        );
        let IdentityResult::Accepted { id, .. } = resolve("route", "endpoint", &locator, false)
        else {
            identity_rejected += 1;
            continue;
        };
        ids.push(format!(
            "fact:literal-route:{:08}:{:08}:{}",
            c.input_index, index, c.digest_value
        ));
        objects.push(id);
        accepted.push(route);
    }
    let rows: Vec<_> = accepted
        .iter()
        .enumerate()
        .map(|(i, route)| ObservedEdgeCompactRow {
            semantics: None,
            fact_id: &ids[i],
            evidence_id: &evidence,
            locator: c.locator,
            digest_algorithm: c.digest_algorithm,
            digest_value: c.digest_value,
            input_digest_json: c.input_digest_json,
            object: CompactEntityRef {
                id: &objects[i],
                kind: "endpoint",
                identity_scheme_json: SCHEME,
                scope_json: c.scope_json,
            },
            extension: Some(("httpMethod", &route.method)),
            second_extension: Some(("httpPath", &route.path)),
        })
        .collect();
    let mut compacts = Vec::new();
    let mut compact_total = 0usize;
    for chunk in rows.chunks(MAX_COMPACT_FACTS) {
        let compact = encode_observed_edge_compact(&ObservedEdgeCompactRequest {
            subject: CompactEntityRef {
                id: &subject,
                kind: "file",
                identity_scheme_json: SCHEME,
                scope_json: c.scope_json,
            },
            scope_json: c.scope_json,
            provider_id: c.provider_id,
            provider_version: c.provider_version,
            fact_type: "source.literal-route",
            predicate: "exposes",
            derivation: "extracted",
            authority: "observed",
            confidence_json: "1",
            rows: chunk,
        })?;
        compact_total = compact_total
            .checked_add(compact.len() + 8)
            .ok_or(ComposeError::Limit)?;
        if compact_total > MAX_COMPACT_INPUT_BYTES {
            return Err(ComposeError::Limit);
        }
        compacts.push((chunk.len() as u32, compact));
    }
    let paged = compacts.len() > 1;
    let compact = if paged {
        vec![]
    } else {
        compacts.pop().map(|(_, bytes)| bytes).unwrap_or_default()
    };
    // RCP1 | dynamic | unproven | extra | identity_rejected | truncated |
    // fact_count | length-prefixed ids | compact_length | compact.
    let needed = ids.iter().try_fold(
        32usize + if paged { compact_total } else { compact.len() },
        |n, id| n.checked_add(4 + id.len()).ok_or(ComposeError::Limit),
    )?;
    if needed > MAX_COMPACT_INPUT_BYTES {
        return Err(ComposeError::Limit);
    }
    let mut out = Vec::with_capacity(needed);
    out.extend_from_slice(if paged { b"RCP2" } else { b"RCP1" });
    for v in [
        observation.proven_dynamic,
        observation.unproven_route_shaped,
        observation.extra_candidates,
        identity_rejected,
        truncated,
        ids.len() as u32,
    ] {
        out.extend_from_slice(&v.to_le_bytes());
    }
    for id in ids {
        out.extend_from_slice(&(id.len() as u32).to_le_bytes());
        out.extend_from_slice(id.as_bytes());
    }
    if paged {
        out.extend_from_slice(&(compacts.len() as u32).to_le_bytes());
        for (count, bytes) in compacts {
            out.extend_from_slice(&count.to_le_bytes());
            out.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
            out.extend_from_slice(&bytes);
        }
    } else {
        out.extend_from_slice(&(compact.len() as u32).to_le_bytes());
        out.extend_from_slice(&compact);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn complete_route_projection_has_both_extensions_and_budget() {
        let digest = "a".repeat(64);
        let digest_json = format!(r#"{{"algorithm":"sha256","value":"{digest}"}}"#);
        let mut c = RouteProjectionContext { locator: "src/routes.ts", source: "import express from 'express'; const app=express(); app.get('/café',h); app.post('/x',h);", extension: ".ts", scope_json: r#"{"kind":"project","projectIds":["demo"]}"#, provider_id: "workspai.graph.provider.repository-routes", provider_version: "0.1.0-candidate", input_index: 2, digest_algorithm: "sha256", digest_value: &digest, input_digest_json: &digest_json, remaining: 1 };
        let out = project(&c).unwrap();
        assert_eq!(u32::from_le_bytes(out[20..24].try_into().unwrap()), 1);
        let count = u32::from_le_bytes(out[24..28].try_into().unwrap());
        assert_eq!(count, 1);
        let id_len = u32::from_le_bytes(out[28..32].try_into().unwrap()) as usize;
        let compact_at = 36 + id_len;
        let facts = crate::compose::compose_fact_canonical(&out[compact_at..]).unwrap();
        assert!(facts[0].contains("httpMethod"));
        assert!(facts[0].contains("httpPath"));
        assert!(facts[0].contains("café"));
        c.remaining = 0;
        assert_eq!(
            u32::from_le_bytes(project(&c).unwrap()[24..28].try_into().unwrap()),
            0
        );
        c.locator = "../unsafe";
        assert!(project(&c).is_err());
    }
}
