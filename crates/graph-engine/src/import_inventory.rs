//! Provider input classification and balanced sampling. Input order is supplied
//! by the host locale contract; no second Unicode collation is introduced here.
use crate::compose::ComposeError;
use crate::source_pipeline_session::MAX_PIPELINE_ANALYSES;
use std::collections::{BTreeMap, BTreeSet, HashSet};

pub(crate) fn profile_language(profile: u32, locator: &str) -> Option<&'static str> {
    profile_language_name(profile, crate::source_language::language(locator)?)
}
pub(crate) fn profile_extension(profile: u32, extension: &str) -> Option<&'static str> {
    profile_language_name(
        profile,
        crate::source_language::language_from_extension(extension)?,
    )
}
fn profile_language_name(profile: u32, language: &'static str) -> Option<&'static str> {
    match (profile, language) {
        (0 | 2, "javascript" | "typescript") => Some("node"),
        (1 | 2, "c" | "cpp") => Some("c-cpp"),
        (1 | 2, "csharp") => Some("dotnet"),
        (1 | 2, "objective-c") => Some("objective-c-matlab"),
        (
            1 | 2,
            "python" | "go" | "java" | "rust" | "php" | "ruby" | "swift" | "elixir" | "kotlin",
        ) => Some(language),
        _ => None,
    }
}
fn extraction_budget(profile: u32, eligible: usize) -> usize {
    // Keep the admitted source set within the SP1 session's 20,000 unique
    // analysis bound. The caller reports eligible vs selected as partial
    // coverage instead of allowing a later session-limit rejection to fail the
    // entire provider request.
    let maximum = if profile == 2 {
        MAX_PIPELINE_ANALYSES
    } else {
        20_000
    };
    let deep = eligible.div_ceil(5).clamp(5_000, maximum);
    eligible.min(deep).clamp(2_000, maximum)
}
/// PIN1: eligible, selected, matched-language count; matched strings then rows
/// (original inventory index, language). Every index has one request-local owner.
pub(crate) fn select(
    profile: u32,
    sample: bool,
    locators: &[&str],
) -> Result<Vec<u8>, ComposeError> {
    if profile > 2 || locators.len() > 100_000 {
        return Err(ComposeError::Limit);
    }
    let eligible: Vec<_> = locators
        .iter()
        .enumerate()
        .filter_map(|(index, locator)| {
            profile_language(profile, locator).map(|language| (index, language))
        })
        .collect();
    let matched: BTreeSet<_> = eligible.iter().map(|(_, language)| *language).collect();
    let limit = extraction_budget(profile, eligible.len());
    let mut seen = HashSet::new();
    let unique: Vec<_> = eligible
        .iter()
        .copied()
        .filter(|(index, _)| seen.insert(locators[*index]))
        .collect();
    let selected_locators = if profile != 0 && sample && unique.len() > limit {
        let mut buckets: BTreeMap<&str, Vec<usize>> = BTreeMap::new();
        for (index, language) in unique {
            buckets.entry(language).or_default().push(index);
        }
        let mut selected = HashSet::new();
        for offset in 0..eligible.len() {
            let before = selected.len();
            for values in buckets.values() {
                if let Some(index) = values.get(offset) {
                    selected.insert(locators[*index]);
                }
                if selected.len() == limit {
                    break;
                }
            }
            if selected.len() == limit || selected.len() == before {
                break;
            }
        }
        Some(selected)
    } else {
        None
    };
    let rows: Vec<_> = eligible
        .iter()
        .copied()
        .filter(|(index, _)| {
            selected_locators
                .as_ref()
                .is_none_or(|selected| selected.contains(locators[*index]))
        })
        .collect();
    let mut out = b"PIN1".to_vec();
    for count in [eligible.len(), rows.len(), matched.len()] {
        out.extend_from_slice(&(count as u32).to_le_bytes());
    }
    fn string(out: &mut Vec<u8>, value: &str) {
        out.extend_from_slice(&(value.len() as u32).to_le_bytes());
        out.extend_from_slice(value.as_bytes());
    }
    for language in matched {
        string(&mut out, language);
    }
    for (index, language) in rows {
        out.extend_from_slice(&(index as u32).to_le_bytes());
        string(&mut out, language);
    }
    Ok(out)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn classifies_profiles_and_keeps_binary_unrelated_inputs_out() {
        let locators = ["README.md", "a.CS", "a.h", "a.M", "a.cts", "a.rs", ".rs"];
        let esm = select(0, false, &locators).unwrap();
        assert_eq!(u32::from_le_bytes(esm[4..8].try_into().unwrap()), 1);
        let languages = select(1, true, &locators).unwrap();
        assert_eq!(u32::from_le_bytes(languages[4..8].try_into().unwrap()), 4);
        assert!(select(3, false, &[]).is_err());
        assert_eq!(extraction_budget(1, 10_001), 5_000);
        assert_eq!(extraction_budget(1, 25_001), 5_001);
        assert_eq!(extraction_budget(1, 100_000), 20_000);
        assert_eq!(extraction_budget(2, 100_000), 20_000);
    }

    #[test]
    fn large_sample_never_exceeds_source_pipeline_unique_analysis_bound() {
        let locators = (0..100_000)
            .map(|index| format!("src/file-{index}.ts"))
            .collect::<Vec<_>>();
        let references = locators.iter().map(String::as_str).collect::<Vec<_>>();
        let wire = select(2, true, &references).unwrap();
        let eligible = u32::from_le_bytes(wire[4..8].try_into().unwrap());
        let selected = u32::from_le_bytes(wire[8..12].try_into().unwrap());
        assert_eq!(eligible, 100_000);
        assert_eq!(selected, 20_000);
    }
}
