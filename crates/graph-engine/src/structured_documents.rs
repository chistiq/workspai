//! Bounded JSON/YAML document decoding shared by repository providers.
use crate::compose::{ComposeError, MAX_COMPACT_INPUT_BYTES};
use saphyr::{LoadableYamlNode, Scalar, Yaml};
use serde_json::{Map, Number, Value};

pub const MAX_STRUCTURED_DOCUMENT_BYTES: usize = 4 * 1024 * 1024;
const MAX_DOCUMENTS: usize = 256;
const MAX_NODES: usize = 500_000;
const MAX_DEPTH: usize = 128;

fn yaml_json(node: &Yaml<'_>, depth: usize, budget: &mut usize) -> Result<Value, ComposeError> {
    if depth > MAX_DEPTH || *budget == 0 {
        return Err(ComposeError::Limit);
    }
    *budget -= 1;
    match node {
        Yaml::Value(Scalar::Null) => Ok(Value::Null),
        Yaml::Value(Scalar::Boolean(value)) => Ok(Value::Bool(*value)),
        Yaml::Value(Scalar::Integer(value)) => Ok(Value::Number((*value).into())),
        Yaml::Value(Scalar::FloatingPoint(value)) => Number::from_f64(value.into_inner())
            .map(Value::Number)
            .ok_or(ComposeError::Invalid),
        Yaml::Value(Scalar::String(value)) | Yaml::Representation(value, _, _) => {
            Ok(Value::String(value.to_string()))
        }
        Yaml::Sequence(items) => items
            .iter()
            .map(|item| yaml_json(item, depth + 1, budget))
            .collect::<Result<Vec<_>, _>>()
            .map(Value::Array),
        Yaml::Mapping(items) => {
            let mut output = Map::new();
            for (key, value) in items {
                let Some(key) = key.as_str() else {
                    return Err(ComposeError::Invalid);
                };
                if output.contains_key(key) {
                    return Err(ComposeError::Invalid);
                }
                output.insert(key.to_owned(), yaml_json(value, depth + 1, budget)?);
            }
            Ok(Value::Object(output))
        }
        Yaml::Tagged(_, value) => yaml_json(value, depth + 1, budget),
        Yaml::Alias(_) | Yaml::BadValue => Err(ComposeError::Invalid),
    }
}

/// SDJ1 contains a length-delimited JSON array. Duplicate YAML keys,
/// non-string mapping keys and oversized/deep documents fail closed.
pub fn documents(locator: &str, source: &[u8]) -> Result<Vec<Value>, ComposeError> {
    if source.len() > MAX_STRUCTURED_DOCUMENT_BYTES {
        return Err(ComposeError::Limit);
    }
    let text = std::str::from_utf8(source).map_err(|_| ComposeError::Invalid)?;
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let docs = if locator.to_ascii_lowercase().ends_with(".json") {
        vec![serde_json::from_str::<Value>(text).map_err(|_| ComposeError::Invalid)?]
    } else {
        let yaml = Yaml::load_from_str(text).map_err(|_| ComposeError::Invalid)?;
        if yaml.len() > MAX_DOCUMENTS {
            return Err(ComposeError::Limit);
        }
        let mut budget = MAX_NODES;
        yaml.iter()
            .map(|doc| yaml_json(doc, 0, &mut budget))
            .collect::<Result<Vec<_>, _>>()?
    };
    Ok(docs
        .into_iter()
        .filter(|value| !value.is_null())
        .collect::<Vec<_>>())
}

/// Strict one-document core-YAML boundary for configuration formats such as
/// Compose. A second YAML document is rejected even when it contains null.
pub fn single_document(source: &[u8]) -> Result<Value, ComposeError> {
    single_document_with_order(source).map(|(_, value)| value)
}

/// Retain native mapping order for formats whose established ordinals depend
/// on stable locale sorting (canonically equivalent keys can compare equal).
pub fn single_document_with_order(source: &[u8]) -> Result<(Yaml<'_>, Value), ComposeError> {
    if source.len() > MAX_STRUCTURED_DOCUMENT_BYTES {
        return Err(ComposeError::Limit);
    }
    let text = std::str::from_utf8(source).map_err(|_| ComposeError::Invalid)?;
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut documents = Yaml::load_from_str(text).map_err(|_| ComposeError::Invalid)?;
    if documents.len() > 1 {
        return Err(ComposeError::Invalid);
    }
    let mut budget = MAX_NODES;
    let yaml = if documents.is_empty() {
        Yaml::Value(Scalar::Null)
    } else {
        documents.remove(0)
    };
    let value = yaml_json(&yaml, 0, &mut budget)?;
    Ok((yaml, value))
}

pub fn parse(locator: &str, source: &[u8]) -> Result<Vec<u8>, ComposeError> {
    let docs = documents(locator, source)?;
    let json = serde_json::to_vec(&docs).map_err(|_| ComposeError::Invalid)?;
    if json.len() > MAX_COMPACT_INPUT_BYTES {
        return Err(ComposeError::Limit);
    }
    let mut result = Vec::with_capacity(8 + json.len());
    result.extend_from_slice(b"SDJ1");
    result.extend_from_slice(&(json.len() as u32).to_le_bytes());
    result.extend_from_slice(&json);
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_multiple_yaml_documents_and_json() {
        let yaml = parse("manifest.yaml", b"kind: Service\n---\nkind: Deployment\n").unwrap();
        assert_eq!(&yaml[..4], b"SDJ1");
        assert_eq!(
            serde_json::from_slice::<Value>(&yaml[8..])
                .unwrap()
                .as_array()
                .unwrap()
                .len(),
            2
        );
        let json = parse("workflow.json", br#"{"jobs":{"test":{}}}"#).unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&json[8..]).unwrap()[0]["jobs"]["test"].is_object(),
            true
        );
    }

    #[test]
    fn rejects_duplicate_keys_invalid_utf8_and_oversize() {
        assert!(parse("x.yaml", b"a: 1\na: 2\n").is_err());
        assert!(parse("x.yaml", &[0xff]).is_err());
        assert!(parse("x.yaml", &vec![b'x'; MAX_STRUCTURED_DOCUMENT_BYTES + 1]).is_err());
    }
}
