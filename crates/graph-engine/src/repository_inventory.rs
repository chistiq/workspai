//! Repository inventory profile; no host language classifier or URI identity law.
use crate::compose::{ComposeError, MAX_COMPACT_INPUT_BYTES};
pub(crate) fn select(locators: &[&str]) -> Result<Vec<u8>, ComposeError> {
    if locators.len() > 100_000 {
        return Err(ComposeError::Limit);
    }
    let mut rows = Vec::new();
    let mut recognized = 0u32;
    let mut supported = 0u32;
    let mut needed = 16usize;
    for (index, locator) in locators.iter().enumerate() {
        if locator.starts_with(".git/") || *locator == "workspai.workspace-identity" {
            continue;
        }
        let name = locator.rsplit('/').next().unwrap_or(locator);
        let extension = name
            .rfind('.')
            .filter(|p| *p > 0)
            .map(|p| name[p..].to_lowercase())
            .unwrap_or_default();
        let supported_here = crate::import_inventory::profile_extension(2, &extension).is_some();
        let known = supported_here
            || matches!(
                extension.as_str(),
                ".clj"
                    | ".cljs"
                    | ".dart"
                    | ".fs"
                    | ".fsx"
                    | ".groovy"
                    | ".hs"
                    | ".lua"
                    | ".mlx"
                    | ".mlapp"
                    | ".p"
                    | ".scala"
                    | ".sol"
                    | ".zig"
            )
            || extension.strip_prefix(".mex").is_some_and(|tail| {
                tail.bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
            });
        recognized += u32::from(known);
        supported += u32::from(supported_here);
        needed = needed
            .checked_add(12 + extension.len())
            .ok_or(ComposeError::Limit)?;
        if needed > MAX_COMPACT_INPUT_BYTES {
            return Err(ComposeError::Limit);
        }
        rows.push((
            index as u32,
            u32::from(known) | u32::from(supported_here) * 2,
            extension,
        ));
    }
    let mut out = Vec::with_capacity(needed);
    out.extend_from_slice(b"RFI1");
    out.extend_from_slice(&(rows.len() as u32).to_le_bytes());
    out.extend_from_slice(&recognized.to_le_bytes());
    out.extend_from_slice(&supported.to_le_bytes());
    for (index, flags, extension) in rows {
        out.extend_from_slice(&index.to_le_bytes());
        out.extend_from_slice(&flags.to_le_bytes());
        out.extend_from_slice(&(extension.len() as u32).to_le_bytes());
        out.extend_from_slice(extension.as_bytes());
    }
    Ok(out)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn supported_known_opaque_and_excluded() {
        let out = select(&[
            "a.ts",
            "a.MEXW64",
            ".m",
            "foo/a.m",
            "a.mlx",
            "a.mat",
            ".git/HEAD",
            "workspai.workspace-identity",
            "nested/.git/HEAD",
        ])
        .unwrap();
        assert_eq!(&out[..4], b"RFI1");
        assert_eq!(u32::from_le_bytes(out[4..8].try_into().unwrap()), 7);
        assert_eq!(u32::from_le_bytes(out[8..12].try_into().unwrap()), 4);
        assert_eq!(u32::from_le_bytes(out[12..16].try_into().unwrap()), 2);
    }
}
