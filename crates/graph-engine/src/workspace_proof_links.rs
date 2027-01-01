//! Deduplicate compatibility evidence links in expected linear time. The host
//! owns record objects; this session accepts and returns only opaque ordinals.
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};
use std::sync::Mutex;

const MAX_BYTES: usize = 128 * 1024 * 1024;
struct Session {
    owner: String,
    links: Vec<HashSet<u32>>,
    charged: usize,
    poisoned: bool,
}
static SESSION: Mutex<Option<Session>> = Mutex::new(None);
fn owner(request: &Value) -> Result<&str, ()> {
    request
        .get("ownerKey")
        .and_then(Value::as_str)
        .filter(|owner| !owner.is_empty() && owner.len() <= 128)
        .ok_or(())
}

pub(crate) fn begin(request: &Value) -> Result<Vec<u8>, ()> {
    let owner = owner(request)?;
    let count = request
        .get("entityCount")
        .and_then(Value::as_u64)
        .filter(|&count| count <= crate::MAX_NODES as u64)
        .ok_or(())? as usize;
    let charged = count
        .checked_mul(std::mem::size_of::<HashSet<u32>>())
        .ok_or(())?;
    if charged > MAX_BYTES {
        return Err(());
    }
    let mut sessions = SESSION.lock().map_err(|_| ())?;
    if sessions.is_some() {
        return Err(());
    }
    *sessions = Some(Session {
        owner: owner.to_owned(),
        links: (0..count).map(|_| HashSet::new()).collect(),
        charged,
        poisoned: false,
    });
    Ok(b"{\"accepted\":true}".to_vec())
}

#[derive(Deserialize)]
struct Append<'a> {
    #[serde(rename = "ownerKey")]
    owner: &'a str,
    links: Vec<(u32, u32, Vec<u32>)>,
}
pub(crate) fn append(input: &[u8]) -> Result<Vec<u8>, ()> {
    if input.len() > crate::compose::MAX_COMPACT_INPUT_BYTES {
        return Err(());
    }
    let request: Append<'_> = serde_json::from_slice(input).map_err(|_| ())?;
    let mut sessions = SESSION.lock().map_err(|_| ())?;
    let session = sessions
        .as_mut()
        .filter(|session| session.owner == request.owner && !session.poisoned)
        .ok_or(())?;
    for &(from, to, ref proofs) in &request.links {
        if from as usize >= session.links.len()
            || to as usize >= session.links.len()
            || proofs
                .iter()
                .any(|&id| id as usize >= crate::workspace_merge::MAX_STREAMED_RECORDS)
        {
            return Err(());
        }
    }
    session.poisoned = true;
    let mut updates: BTreeMap<u32, Vec<u32>> = BTreeMap::new();
    for (from, to, proofs) in request.links {
        for entity in [Some(from), (to != from).then_some(to)]
            .into_iter()
            .flatten()
        {
            let seen = &mut session.links[entity as usize];
            for &proof in &proofs {
                if !seen.contains(&proof) {
                    // Covers the key/control bytes and allocation slack even
                    // for sparse sets. Charge before insertion or publication.
                    session.charged = session
                        .charged
                        .checked_add(32)
                        .filter(|&n| n <= MAX_BYTES)
                        .ok_or(())?;
                    seen.insert(proof);
                    updates.entry(entity).or_default().push(proof);
                }
            }
        }
    }
    let result = serde_json::to_vec(&json!({"accepted":true,"updates":updates.into_iter().collect::<Vec<_>>(),"retainedBytes":session.charged})).map_err(|_| ())?;
    if result.len() > crate::compose::MAX_COMPACT_INPUT_BYTES {
        return Err(());
    }
    session.poisoned = false;
    Ok(result)
}
pub(crate) fn end(request: &Value) -> Result<Vec<u8>, ()> {
    let owner = owner(request)?;
    let mut sessions = SESSION.lock().map_err(|_| ())?;
    if sessions
        .as_ref()
        .is_some_and(|session| session.owner == owner)
    {
        *sessions = None;
    }
    Ok(b"{\"released\":true}".to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn high_degree_evidence_retains_insertion_order_across_frames_without_duplicate_links() {
        let owner = "proof-link-test";
        begin(&json!({"ownerKey":owner,"entityCount":3})).unwrap();
        for batch in 0..100 {
            let proofs: Vec<u32> = (batch * 1000..(batch + 1) * 1000).collect();
            let input =
                serde_json::to_vec(&json!({"ownerKey":owner,"links":[[0,1,proofs],[0,0,proofs]]}))
                    .unwrap();
            let result: Value = serde_json::from_slice(&append(&input).unwrap()).unwrap();
            assert_eq!(result["updates"], json!([[0, proofs], [1, proofs]]));
            assert!(result["retainedBytes"].as_u64().unwrap() < 8 * 1024 * 1024);
        }
        let repeated =
            serde_json::to_vec(&json!({"ownerKey":owner,"links":[[0,1,[0,99_999]]]})).unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&append(&repeated).unwrap()).unwrap()["updates"],
            json!([])
        );
        assert!(append(br#"{"ownerKey":"foreign","links":[[0,1,[100000]]]}"#).is_err());
        assert!(append(br#"{"ownerKey":"proof-link-test","links":[[0,99,[100000]]]}"#).is_err());
        end(&json!({"ownerKey":"foreign"})).unwrap();
        assert!(begin(&json!({"ownerKey":"foreign","entityCount":0})).is_err());
        end(&json!({"ownerKey":owner})).unwrap();
        begin(&json!({"ownerKey":owner,"entityCount":0})).unwrap();
        end(&json!({"ownerKey":owner})).unwrap();
    }
}
