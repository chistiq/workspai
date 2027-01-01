//! Bounded resident search index for repeated workspace-graph queries.
use serde::de::{self, IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer};
use serde_json::{json, Value};
use std::borrow::Borrow;
use std::borrow::Cow;
use std::collections::{BinaryHeap, HashMap, HashSet};
use std::fmt;
use std::hash::Hash;
use std::mem::size_of;
use std::sync::Mutex;
use unicode_normalization::UnicodeNormalization;

const MAX_SEARCH_DOCUMENTS: usize = crate::MAX_NODES as usize;
const MAX_SEARCH_ARRAY_VALUES: usize = 100_000;
const MAX_SEARCH_ATTRIBUTE_ENTRIES_PER_DOCUMENT: usize = 100_000;
const MAX_SEARCH_TERMS: usize = 256;
const MAX_SEARCH_TERM_BYTES: usize = 64 * 1024;
const MAX_SEARCH_SOURCE_BYTES: usize = 64 * 1024 * 1024;
const MAX_SEARCH_STREAM_BYTES: usize = 128 * 1024 * 1024;
const MAX_SEARCH_TOKEN_REFERENCES: usize = 5_000_000;
const MAX_SEARCH_WORK: usize = 50_000_000;
const MAX_SEARCH_INDEX_MEMORY: usize = 128 * 1024 * 1024;
const MAX_RESIDENT_SEARCH_INDEXES: usize = 8;

type LanguagePostingIndex = HashMap<String, HashMap<String, HashMap<u32, Vec<usize>>>>;

struct SearchDocument {
    kind: String,
    project_id: String,
    language: Option<String>,
    generated_or_vendored: bool,
    artifact: Option<String>,
    stage: Option<String>,
    mechanism: Option<String>,
    specification: Option<String>,
    file_count: Option<f64>,
    label: String,
    identity: String,
    aliases: Vec<String>,
    haystack: String,
    label_tokens: Vec<u32>,
    identity_tokens: Vec<u32>,
    alias_tokens: Vec<u32>,
    definition_tokens: Vec<u32>,
    fresh_file: bool,
    all_tokens: Vec<u32>,
}

struct SearchIndex {
    owner_key: String,
    last_used: u64,
    documents: Vec<SearchDocument>,
    token_text: Vec<String>,
    token_lookup: HashMap<String, u32>,
    language_postings: LanguagePostingIndex,
    language_postings_ready: bool,
    estimated_bytes: usize,
}

struct SearchIndexCache {
    entries: Vec<SearchIndex>,
    estimated_bytes: usize,
    clock: u64,
}

impl SearchIndexCache {
    const fn new() -> Self {
        Self {
            entries: Vec::new(),
            estimated_bytes: 0,
            clock: 0,
        }
    }

    fn next_tick(&mut self) -> u64 {
        self.clock = self.clock.saturating_add(1);
        self.clock
    }

    fn index_of(&self, owner_key: &str) -> Option<usize> {
        self.entries
            .iter()
            .position(|entry| entry.owner_key == owner_key)
    }

    fn remove_at(&mut self, index: usize) {
        let removed = self.entries.remove(index);
        self.estimated_bytes = self.estimated_bytes.saturating_sub(removed.estimated_bytes);
    }

    fn evict_oldest(&mut self, except_owner: Option<&str>) -> bool {
        let candidate = self
            .entries
            .iter()
            .enumerate()
            .filter(|(_, entry)| Some(entry.owner_key.as_str()) != except_owner)
            .min_by(|(_, left), (_, right)| {
                left.last_used
                    .cmp(&right.last_used)
                    .then_with(|| left.owner_key.cmp(&right.owner_key))
            })
            .map(|(index, _)| index);
        if let Some(index) = candidate {
            self.remove_at(index);
            true
        } else {
            false
        }
    }

    fn make_room_for(
        &mut self,
        bytes: usize,
        additional_entries: usize,
        except_owner: Option<&str>,
    ) -> bool {
        if bytes > MAX_SEARCH_INDEX_MEMORY || additional_entries > MAX_RESIDENT_SEARCH_INDEXES {
            return false;
        }
        while self
            .estimated_bytes
            .checked_add(bytes)
            .is_none_or(|total| total > MAX_SEARCH_INDEX_MEMORY)
            || self.entries.len().saturating_add(additional_entries) > MAX_RESIDENT_SEARCH_INDEXES
        {
            if !self.evict_oldest(except_owner) {
                return false;
            }
        }
        true
    }
}

static SEARCH_INDEX: Mutex<SearchIndexCache> = Mutex::new(SearchIndexCache::new());

struct SearchTransfer {
    owner: String,
    expected: usize,
    documents: Vec<SearchInputDocument>,
    wire_bytes: usize,
    payload_bytes: usize,
}

// A synchronous caller owns this transfer until commit/abort. Published indexes
// are replaced only after the complete stream has passed admission.
static SEARCH_TRANSFER: Mutex<Option<SearchTransfer>> = Mutex::new(None);

fn transfer_owner(request: &Value) -> Result<&str, ()> {
    request
        .get("ownerKey")
        .and_then(Value::as_str)
        .filter(|owner| !owner.is_empty() && owner.len() <= 128)
        .ok_or(())
}

pub fn begin_transfer(request: &Value) -> Result<Vec<u8>, ()> {
    let owner = transfer_owner(request)?;
    let expected = request
        .get("documentCount")
        .and_then(Value::as_u64)
        .and_then(|count| usize::try_from(count).ok())
        .filter(|&count| count <= MAX_SEARCH_DOCUMENTS)
        .ok_or(())?;
    let mut transfer = SEARCH_TRANSFER.lock().map_err(|_| ())?;
    if transfer.is_some() {
        return Err(());
    }
    *transfer = Some(SearchTransfer {
        owner: owner.to_owned(),
        expected,
        documents: Vec::new(),
        wire_bytes: 0,
        payload_bytes: 0,
    });
    Ok(b"{\"accepted\":true}".to_vec())
}

fn document_payload_bytes(row: &SearchInputDocument) -> Result<usize, ()> {
    let mut bytes = row
        .aliases
        .capacity()
        .checked_mul(size_of::<String>())
        .ok_or(())?;
    for value in [
        &row.id,
        &row.kind,
        &row.project_id,
        &row.label,
        &row.identity,
        &row.definitions,
        &row.attributes.text,
    ]
    .into_iter()
    .chain(row.aliases.iter())
    .chain(row.language.iter())
    .chain(row.attributes.artifact.iter())
    .chain(row.attributes.stage.iter())
    .chain(row.attributes.mechanism.iter())
    .chain(row.attributes.specification.iter())
    {
        bytes = bytes.checked_add(value.capacity()).ok_or(())?;
    }
    Ok(bytes)
}

pub fn append_transfer_json(input: &[u8]) -> Result<Vec<u8>, ()> {
    if input.is_empty() || input.len() > crate::compose::MAX_COMPACT_INPUT_BYTES {
        return Err(());
    }
    let request: SearchOpenInput = serde_json::from_slice(input).map_err(|_| ())?;
    let mut transfer = SEARCH_TRANSFER.lock().map_err(|_| ())?;
    let state = transfer
        .as_mut()
        .filter(|state| state.owner == request.owner_key)
        .ok_or(())?;
    let rows = state
        .documents
        .len()
        .checked_add(request.documents.len())
        .filter(|&rows| rows <= state.expected)
        .ok_or(())?;
    let wire_bytes = state
        .wire_bytes
        .checked_add(input.len())
        .filter(|&bytes| bytes <= MAX_SEARCH_STREAM_BYTES)
        .ok_or(())?;
    let payload_bytes = request
        .documents
        .iter()
        .try_fold(state.payload_bytes, |bytes, row| {
            bytes.checked_add(document_payload_bytes(row)?).ok_or(())
        })?;
    let storage_bytes = rows
        .checked_mul(size_of::<SearchInputDocument>())
        .and_then(|bytes| bytes.checked_add(payload_bytes))
        .filter(|&bytes| bytes <= MAX_SEARCH_INDEX_MEMORY)
        .ok_or(())?;
    let _ = storage_bytes;
    state
        .documents
        .try_reserve_exact(request.documents.len())
        .map_err(|_| ())?;
    state.documents.extend(request.documents);
    state.wire_bytes = wire_bytes;
    state.payload_bytes = payload_bytes;
    serde_json::to_vec(&json!({"accepted":true,"documentCount":rows})).map_err(|_| ())
}

pub fn commit_transfer(request: &Value) -> Result<Vec<u8>, ()> {
    let owner = transfer_owner(request)?;
    let mut transfer = SEARCH_TRANSFER.lock().map_err(|_| ())?;
    let state = transfer
        .as_ref()
        .filter(|state| state.owner == owner)
        .ok_or(())?;
    if state.documents.len() != state.expected {
        return Err(());
    }
    let state = transfer.take().ok_or(())?;
    drop(transfer);
    open_documents(state.owner, state.documents)
}

pub fn abort_transfer(request: &Value) -> Result<Vec<u8>, ()> {
    let owner = transfer_owner(request)?;
    let mut transfer = SEARCH_TRANSFER.lock().map_err(|_| ())?;
    if transfer.as_ref().is_some_and(|state| state.owner == owner) {
        *transfer = None;
    }
    Ok(b"{\"released\":true}".to_vec())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SearchOpenInput {
    owner_key: String,
    #[serde(deserialize_with = "deserialize_search_documents")]
    documents: Vec<SearchInputDocument>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SearchInputDocument {
    id: String,
    kind: String,
    project_id: String,
    language: Option<String>,
    attributes: SearchAttributesInput,
    label: String,
    identity: String,
    #[serde(default)]
    definitions: String,
    #[serde(default)]
    fresh_file: bool,
    #[serde(deserialize_with = "deserialize_search_aliases")]
    aliases: Vec<String>,
}

fn deserialize_bounded_vec<'de, D, T>(
    deserializer: D,
    maximum: usize,
    expected: &'static str,
) -> Result<Vec<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    struct BoundedVecVisitor<T> {
        maximum: usize,
        expected: &'static str,
        marker: std::marker::PhantomData<T>,
    }

    impl<'de, T> Visitor<'de> for BoundedVecVisitor<T>
    where
        T: Deserialize<'de>,
    {
        type Value = Vec<T>;

        fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
            write!(formatter, "{} (at most {})", self.expected, self.maximum)
        }

        fn visit_seq<A>(self, mut sequence: A) -> Result<Self::Value, A::Error>
        where
            A: SeqAccess<'de>,
        {
            let capacity = sequence.size_hint().unwrap_or(0).min(self.maximum);
            let mut values = Vec::with_capacity(capacity);
            while let Some(value) = sequence.next_element()? {
                if values.len() >= self.maximum {
                    return Err(de::Error::custom("workspace search input limit exceeded"));
                }
                values.push(value);
            }
            Ok(values)
        }
    }

    deserializer.deserialize_seq(BoundedVecVisitor {
        maximum,
        expected,
        marker: std::marker::PhantomData,
    })
}

fn deserialize_search_documents<'de, D>(
    deserializer: D,
) -> Result<Vec<SearchInputDocument>, D::Error>
where
    D: Deserializer<'de>,
{
    deserialize_bounded_vec(
        deserializer,
        MAX_SEARCH_DOCUMENTS,
        "workspace search documents",
    )
}

fn deserialize_search_aliases<'de, D>(deserializer: D) -> Result<Vec<String>, D::Error>
where
    D: Deserializer<'de>,
{
    deserialize_bounded_vec(deserializer, 10_000, "workspace search aliases")
}

#[derive(Default)]
struct SearchAttributesInput {
    text: String,
    value_bytes: usize,
    value_count: usize,
    generated: Option<bool>,
    artifact: Option<String>,
    stage: Option<String>,
    mechanism: Option<String>,
    specification: Option<String>,
    file_count: Option<f64>,
    seen_semantic_keys: u8,
    referenced_identifiers: Vec<String>,
}

enum SearchAttributeValue<'de> {
    Null,
    Bool(bool),
    Number(serde_json::Number),
    String(Cow<'de, str>),
    Array(Vec<SearchAttributeValue<'de>>),
    Object,
}

fn js_number_string(value: &serde_json::Number) -> String {
    value
        .as_i64()
        .map(|number| number.to_string())
        .or_else(|| value.as_u64().map(|number| number.to_string()))
        .or_else(|| value.as_f64().map(|number| number.to_string()))
        .unwrap_or_default()
}

impl SearchAttributeValue<'_> {
    fn as_bool(&self) -> Option<bool> {
        match self {
            Self::Bool(value) => Some(*value),
            _ => None,
        }
    }

    fn as_str(&self) -> Option<&str> {
        match self {
            Self::String(value) => Some(value),
            _ => None,
        }
    }

    fn as_f64(&self) -> Option<f64> {
        match self {
            Self::Number(value) => value.as_f64(),
            _ => None,
        }
    }

    fn js_string_len(&self) -> Option<usize> {
        match self {
            Self::Null => Some(0),
            Self::Bool(value) => Some(if *value { 4 } else { 5 }),
            Self::Number(value) => Some(js_number_string(value).len()),
            Self::String(value) => Some(value.len()),
            Self::Array(values) => values
                .iter()
                .try_fold(values.len().saturating_sub(1), |sum, value| {
                    sum.checked_add(value.js_string_len()?)
                }),
            Self::Object => Some("[object Object]".len()),
        }
    }

    fn append_js_string(&self, output: &mut String) {
        match self {
            Self::Null => {}
            Self::Bool(value) => output.push_str(if *value { "true" } else { "false" }),
            Self::Number(value) => output.push_str(&js_number_string(value)),
            Self::String(value) => output.push_str(value),
            Self::Array(values) => {
                for (index, value) in values.iter().enumerate() {
                    if index > 0 {
                        output.push(',');
                    }
                    value.append_js_string(output);
                }
            }
            Self::Object => output.push_str("[object Object]"),
        }
    }
}

impl<'de> Deserialize<'de> for SearchAttributeValue<'de> {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct SearchAttributeValueVisitor;

        impl<'de> Visitor<'de> for SearchAttributeValueVisitor {
            type Value = SearchAttributeValue<'de>;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("a JSON value used by workspace search attributes")
            }

            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(SearchAttributeValue::Null)
            }

            fn visit_none<E>(self) -> Result<Self::Value, E> {
                Ok(SearchAttributeValue::Null)
            }

            fn visit_bool<E>(self, value: bool) -> Result<Self::Value, E> {
                Ok(SearchAttributeValue::Bool(value))
            }

            fn visit_i64<E>(self, value: i64) -> Result<Self::Value, E> {
                Ok(SearchAttributeValue::Number(value.into()))
            }

            fn visit_u64<E>(self, value: u64) -> Result<Self::Value, E> {
                Ok(SearchAttributeValue::Number(value.into()))
            }

            fn visit_f64<E>(self, value: f64) -> Result<Self::Value, E>
            where
                E: de::Error,
            {
                serde_json::Number::from_f64(value)
                    .map(SearchAttributeValue::Number)
                    .ok_or_else(|| E::custom("non-finite search attribute number"))
            }

            fn visit_str<E>(self, value: &str) -> Result<Self::Value, E> {
                Ok(SearchAttributeValue::String(Cow::Owned(value.to_owned())))
            }

            fn visit_borrowed_str<E>(self, value: &'de str) -> Result<Self::Value, E> {
                Ok(SearchAttributeValue::String(Cow::Borrowed(value)))
            }

            fn visit_string<E>(self, value: String) -> Result<Self::Value, E> {
                Ok(SearchAttributeValue::String(Cow::Owned(value)))
            }

            fn visit_seq<A>(self, mut sequence: A) -> Result<Self::Value, A::Error>
            where
                A: SeqAccess<'de>,
            {
                let capacity = sequence
                    .size_hint()
                    .unwrap_or(0)
                    .min(MAX_SEARCH_ARRAY_VALUES);
                let mut values = Vec::with_capacity(capacity);
                while let Some(value) = sequence.next_element()? {
                    if values.len() >= MAX_SEARCH_ARRAY_VALUES {
                        return Err(de::Error::custom("workspace search array limit exceeded"));
                    }
                    values.push(value);
                }
                Ok(SearchAttributeValue::Array(values))
            }

            fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
            where
                A: MapAccess<'de>,
            {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(SearchAttributeValue::Object)
            }
        }

        deserializer.deserialize_any(SearchAttributeValueVisitor)
    }
}

struct SearchAttributeEntry<'de> {
    key: String,
    value: SearchAttributeValue<'de>,
}

impl<'de> Deserialize<'de> for SearchAttributeEntry<'de> {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct SearchAttributeEntryVisitor;

        impl<'de> Visitor<'de> for SearchAttributeEntryVisitor {
            type Value = SearchAttributeEntry<'de>;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("a two-item [attribute-key, attribute-value] pair")
            }

            fn visit_seq<A>(self, mut sequence: A) -> Result<Self::Value, A::Error>
            where
                A: SeqAccess<'de>,
            {
                let key = sequence
                    .next_element::<String>()?
                    .ok_or_else(|| de::Error::invalid_length(0, &self))?;
                let value = sequence
                    .next_element::<SearchAttributeValue<'de>>()?
                    .ok_or_else(|| de::Error::invalid_length(1, &self))?;
                if sequence.next_element::<IgnoredAny>()?.is_some() {
                    return Err(de::Error::invalid_length(3, &self));
                }
                Ok(SearchAttributeEntry { key, value })
            }
        }

        deserializer.deserialize_seq(SearchAttributeEntryVisitor)
    }
}

impl SearchAttributesInput {
    #[cfg(test)]
    fn from_entries(entries: Vec<(String, Value)>) -> Result<Self, ()> {
        let mut attributes = Self::default();
        for (key, value) in entries {
            attributes.add_json(&key, &value)?;
        }
        Ok(attributes)
    }

    fn add(&mut self, key: &str, value: SearchAttributeValue<'_>) -> Result<(), ()> {
        let semantic_bit = match key {
            "generated" => 1,
            "artifact" => 2,
            "stage" => 4,
            "mechanism" => 8,
            "specification" => 16,
            "fileCount" => 32,
            _ => 0,
        };
        if semantic_bit != 0 && self.seen_semantic_keys & semantic_bit == 0 {
            self.seen_semantic_keys |= semantic_bit;
            match key {
                "generated" => self.generated = value.as_bool(),
                "artifact" => self.artifact = value.as_str().map(str::to_owned),
                "stage" => self.stage = value.as_str().map(normalize),
                "mechanism" => self.mechanism = value.as_str().map(normalize),
                "specification" => self.specification = value.as_str().map(normalize),
                "fileCount" => self.file_count = value.as_f64(),
                _ => {}
            }
        }
        match value {
            SearchAttributeValue::Array(values) => {
                for value in &values {
                    if key == "referencedIdentifiers" {
                        self.add_reference_identifier(value.as_str());
                    }
                    self.append_flattened_value(value)?;
                }
            }
            value => self.append_flattened_value(&value)?,
        }
        Ok(())
    }

    fn add_json(&mut self, key: &str, value: &Value) -> Result<(), ()> {
        let semantic_bit = match key {
            "generated" => 1,
            "artifact" => 2,
            "stage" => 4,
            "mechanism" => 8,
            "specification" => 16,
            "fileCount" => 32,
            _ => 0,
        };
        if semantic_bit != 0 && self.seen_semantic_keys & semantic_bit == 0 {
            self.seen_semantic_keys |= semantic_bit;
            match key {
                "generated" => self.generated = value.as_bool(),
                "artifact" => self.artifact = value.as_str().map(str::to_owned),
                "stage" => self.stage = value.as_str().map(normalize),
                "mechanism" => self.mechanism = value.as_str().map(normalize),
                "specification" => self.specification = value.as_str().map(normalize),
                "fileCount" => self.file_count = value.as_f64(),
                _ => {}
            }
        }

        if let Value::Array(values) = value {
            if values.len() > MAX_SEARCH_ARRAY_VALUES {
                return Err(());
            }
            for value in values {
                if key == "referencedIdentifiers" {
                    self.add_reference_identifier(value.as_str());
                }
                self.append_json_value(value)?;
            }
        } else {
            self.append_json_value(value)?;
        }
        Ok(())
    }

    fn add_reference_identifier(&mut self, value: Option<&str>) {
        if let Some(value) =
            value.filter(|value| self.referenced_identifiers.len() < 256 && value.len() <= 80)
        {
            self.referenced_identifiers.push(value.to_owned());
        }
    }

    fn append_json_value(&mut self, value: &Value) -> Result<(), ()> {
        let byte_len = json_js_string_len(value).ok_or(())?;
        let text_len = self
            .text
            .len()
            .checked_add(1)
            .and_then(|length| length.checked_add(byte_len))
            .filter(|length| *length <= MAX_SEARCH_SOURCE_BYTES)
            .ok_or(())?;
        self.value_bytes = self.value_bytes.checked_add(byte_len).ok_or(())?;
        self.value_count = self.value_count.checked_add(1).ok_or(())?;
        self.text.push(' ');
        append_json_js_string(value, &mut self.text);
        if self.text.len() != text_len {
            return Err(());
        }
        Ok(())
    }

    fn append_flattened_value(&mut self, value: &SearchAttributeValue<'_>) -> Result<(), ()> {
        let byte_len = value.js_string_len().ok_or(())?;
        let text_len = self
            .text
            .len()
            .checked_add(1)
            .and_then(|length| length.checked_add(byte_len))
            .filter(|length| *length <= MAX_SEARCH_SOURCE_BYTES)
            .ok_or(())?;
        self.value_bytes = self.value_bytes.checked_add(byte_len).ok_or(())?;
        self.value_count = self.value_count.checked_add(1).ok_or(())?;
        self.text.push(' ');
        value.append_js_string(&mut self.text);
        if self.text.len() != text_len {
            return Err(());
        }
        Ok(())
    }
}

fn json_js_string_len(value: &Value) -> Option<usize> {
    match value {
        Value::Null => Some(0),
        Value::Bool(value) => Some(if *value { 4 } else { 5 }),
        Value::Number(value) => Some(js_number_string(value).len()),
        Value::String(value) => Some(value.len()),
        Value::Array(values) => values
            .iter()
            .try_fold(values.len().saturating_sub(1), |length, value| {
                length.checked_add(json_js_string_len(value)?)
            }),
        Value::Object(_) => Some("[object Object]".len()),
    }
}

fn append_json_js_string(value: &Value, output: &mut String) {
    match value {
        Value::Null => {}
        Value::Bool(value) => output.push_str(if *value { "true" } else { "false" }),
        Value::Number(value) => output.push_str(&js_number_string(value)),
        Value::String(value) => output.push_str(value),
        Value::Array(values) => {
            for (index, value) in values.iter().enumerate() {
                if index > 0 {
                    output.push(',');
                }
                append_json_js_string(value, output);
            }
        }
        Value::Object(_) => output.push_str("[object Object]"),
    }
}

impl<'de> Deserialize<'de> for SearchAttributesInput {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct SearchAttributesVisitor;

        impl<'de> Visitor<'de> for SearchAttributesVisitor {
            type Value = SearchAttributesInput;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("ordered [key, value] search attribute pairs")
            }

            fn visit_seq<A>(self, mut sequence: A) -> Result<Self::Value, A::Error>
            where
                A: SeqAccess<'de>,
            {
                let mut attributes = SearchAttributesInput::default();
                let mut entry_count = 0usize;
                while let Some(SearchAttributeEntry { key, value }) =
                    sequence.next_element::<SearchAttributeEntry<'de>>()?
                {
                    entry_count += 1;
                    if entry_count > MAX_SEARCH_ATTRIBUTE_ENTRIES_PER_DOCUMENT {
                        return Err(de::Error::custom(
                            "workspace search attribute entry limit exceeded",
                        ));
                    }
                    attributes
                        .add(&key, value)
                        .map_err(|()| de::Error::custom("search attribute budget exceeded"))?;
                }
                Ok(attributes)
            }
        }

        deserializer.deserialize_seq(SearchAttributesVisitor)
    }
}

fn normalize(value: &str) -> String {
    value.trim().nfc().collect::<String>().to_lowercase()
}

fn for_each_normalized_term(
    value: &str,
    mut visit: impl FnMut(&str) -> Result<(), ()>,
) -> Result<(), ()> {
    let bytes = value.as_bytes();
    let mut index = 0;
    let mut term_start = None;
    while index < bytes.len() {
        let boundary =
            index == 0 || !(bytes[index - 1].is_ascii_alphanumeric() || bytes[index - 1] == b'_');
        let (alias_len, replacement) = if boundary
            && bytes[index].to_ascii_lowercase() == b'c'
            && bytes.get(index + 1) == Some(&b'+')
            && bytes.get(index + 2) == Some(&b'+')
        {
            (3, Some("cplusplus"))
        } else if boundary
            && bytes[index].to_ascii_lowercase() == b'c'
            && bytes.get(index + 1) == Some(&b'#')
        {
            (2, Some("csharp"))
        } else {
            (0, None)
        };
        if let Some(replacement) = replacement {
            if let Some(start) = term_start.take() {
                visit(canonical_term(&value[start..index]))?;
            }
            visit(replacement)?;
            index += alias_len;
            term_start = None;
        } else if bytes[index].is_ascii_alphanumeric() {
            term_start.get_or_insert(index);
            index += 1;
        } else {
            if let Some(start) = term_start.take() {
                let term = &value[start..index];
                if term.len() > 1 || term == "c" || term == "r" {
                    visit(canonical_term(term))?;
                }
            }
            index += 1;
        }
    }
    if let Some(start) = term_start {
        let term = &value[start..];
        if term.len() > 1 || term == "c" || term == "r" {
            visit(canonical_term(term))?;
        }
    }
    Ok(())
}

fn canonical_term(term: &str) -> &str {
    match term {
        "authenticate" | "authenticated" | "authentication" | "authorization" | "authorizing" => {
            "auth"
        }
        "built" => "build",
        "config" | "configs" => "configuration",
        "dependencies" => "dependency",
        "connected" | "connecting" | "connection" | "connections" => "connect",
        "diagnostics" => "diagnostic",
        "defined" | "definition" | "definitions" => "define",
        "events" => "event",
        "handled" | "handling" => "handle",
        "implemented" | "implementing" | "implements" => "implement",
        "implementations" => "implementation",
        "reliable" => "reliability",
        "tested" | "testing" | "tests" => "test",
        "tools" => "tool",
        "verification" | "verified" | "verifies" | "verifying" => "verify",
        other => other,
    }
}

fn tokenize_one(value: &str) -> Vec<String> {
    let lower = normalize(value);
    let mut tokens = Vec::new();
    let _ = for_each_normalized_term(&lower, |term| {
        tokens.push(term.to_owned());
        Ok(())
    });
    tokens
}

fn tokenize(value: &str) -> Vec<String> {
    let mut result = Vec::new();
    let mut seen = HashSet::new();
    for token in tokenize_one(value) {
        if seen.insert(token.clone()) {
            result.push(token);
        }
    }
    let chars: Vec<char> = value.chars().collect();
    let mut camel = String::with_capacity(value.len().saturating_add(16));
    for (index, current) in chars.iter().copied().enumerate() {
        if index > 0
            && current.is_ascii_uppercase()
            && (chars[index - 1].is_ascii_lowercase() || chars[index - 1].is_ascii_digit())
        {
            camel.push(' ');
        }
        camel.push(current);
    }
    for token in tokenize_one(&camel) {
        if seen.insert(token.clone()) {
            result.push(token);
        }
    }
    result
}

fn intern_token(
    token: &str,
    token_lookup: &mut HashMap<String, u32>,
    token_text: &mut Vec<String>,
    estimated_bytes: &mut usize,
) -> Result<u32, ()> {
    if let Some(id) = token_lookup.get(token) {
        return Ok(*id);
    }
    let id = u32::try_from(token_text.len()).map_err(|_| ())?;
    *estimated_bytes = estimated_bytes
        .checked_add(token.len().saturating_mul(2))
        .and_then(|size| size.checked_add(96))
        .ok_or(())?;
    if *estimated_bytes > MAX_SEARCH_INDEX_MEMORY {
        return Err(());
    }
    token_lookup.insert(token.to_owned(), id);
    token_text.push(token.to_owned());
    Ok(id)
}

struct TokenizedIds {
    lower: Vec<u32>,
    all: Vec<u32>,
    normalized: String,
}

fn tokenize_ids(
    value: &str,
    token_lookup: &mut HashMap<String, u32>,
    token_text: &mut Vec<String>,
    estimated_bytes: &mut usize,
    seen: &mut HashSet<u32>,
) -> Result<TokenizedIds, ()> {
    let mut lower_ids = Vec::new();
    let mut all_ids = Vec::new();
    seen.clear();
    let lower = normalize(value);
    let mut add_lower = |term: &str| -> Result<(), ()> {
        let id = intern_token(term, token_lookup, token_text, estimated_bytes)?;
        if seen.insert(id) {
            lower_ids.push(id);
            all_ids.push(id);
        }
        Ok(())
    };
    for_each_normalized_term(&lower, &mut add_lower)?;
    drop(add_lower);
    let mut add_camel = |term: &str| -> Result<(), ()> {
        let id = intern_token(term, token_lookup, token_text, estimated_bytes)?;
        if seen.insert(id) {
            all_ids.push(id);
        }
        Ok(())
    };
    let mut previous = None;
    let needs_camel = value.chars().any(|current| {
        let split = current.is_ascii_uppercase()
            && previous
                .is_some_and(|prior: char| prior.is_ascii_lowercase() || prior.is_ascii_digit());
        previous = Some(current);
        split
    });
    if needs_camel {
        let mut camel = String::with_capacity(value.len().saturating_add(16));
        let mut previous = None;
        for current in value.chars() {
            if current.is_ascii_uppercase()
                && previous
                    .is_some_and(|prior: char| prior.is_ascii_lowercase() || prior.is_ascii_digit())
            {
                camel.push(' ');
            }
            camel.push(current);
            previous = Some(current);
        }
        let lower_camel = normalize(&camel);
        for_each_normalized_term(&lower_camel, &mut add_camel)?;
    }
    drop(add_camel);
    Ok(TokenizedIds {
        lower: lower_ids,
        all: all_ids,
        normalized: lower,
    })
}

fn tokenize_lower_ids(
    value: &str,
    token_lookup: &mut HashMap<String, u32>,
    token_text: &mut Vec<String>,
    estimated_bytes: &mut usize,
    seen: &mut HashSet<u32>,
) -> Result<Vec<u32>, ()> {
    let mut ids = Vec::new();
    seen.clear();
    for_each_normalized_term(value, |term| {
        let id = intern_token(term, token_lookup, token_text, estimated_bytes)?;
        if seen.insert(id) {
            ids.push(id);
        }
        Ok(())
    })?;
    Ok(ids)
}

fn search_haystack(
    id: &str,
    kind: &str,
    label: &str,
    project_id: &str,
    identity: &str,
    aliases: &[String],
    attributes: &SearchAttributesInput,
) -> String {
    let mut text = String::with_capacity(
        id.len()
            + kind.len()
            + label.len()
            + project_id.len()
            + identity.len()
            + aliases.iter().map(String::len).sum::<usize>()
            + attributes.text.len()
            + 5usize.saturating_add(aliases.len())
            + 32,
    );
    for (index, value) in [id, kind, label, project_id, identity]
        .into_iter()
        .chain(aliases.iter().map(String::as_str))
        .enumerate()
    {
        if index > 0 {
            text.push(' ');
        }
        text.push_str(value);
    }
    text.push_str(&attributes.text);
    text.to_lowercase()
}

fn lowercase_utf8_len(value: &str) -> Option<usize> {
    if value.is_ascii() {
        return Some(value.len());
    }
    value.chars().try_fold(0usize, |total, character| {
        character
            .to_lowercase()
            .try_fold(total, |size, lowered| size.checked_add(lowered.len_utf8()))
    })
}

fn parse_documents(rows: Vec<SearchInputDocument>) -> Result<SearchIndexDocuments, ()> {
    if rows.len() > MAX_SEARCH_DOCUMENTS {
        return Err(());
    }
    let mut source_bytes = 0usize;
    for row in &rows {
        if row.aliases.len() > 10_000 {
            return Err(());
        }
        source_bytes = source_bytes
            .checked_add(row.id.len())
            .and_then(|size| size.checked_add(row.kind.len()))
            .and_then(|size| size.checked_add(row.project_id.len()))
            .and_then(|size| size.checked_add(row.language.as_ref().map_or(0, String::len)))
            .and_then(|size| size.checked_add(row.label.len()))
            .and_then(|size| size.checked_add(row.identity.len()))
            .and_then(|size| size.checked_add(row.definitions.len()))
            .ok_or(())?;
        source_bytes = source_bytes
            .checked_add(row.attributes.value_bytes)
            .ok_or(())?;
        for alias in &row.aliases {
            source_bytes = source_bytes.checked_add(alias.len()).ok_or(())?;
        }
        let field_count = 5usize
            .checked_add(row.aliases.len())
            .and_then(|count| count.checked_add(row.attributes.value_count))
            .ok_or(())?;
        source_bytes = source_bytes
            .checked_add(field_count.saturating_sub(1))
            .ok_or(())?;
        if source_bytes > MAX_SEARCH_SOURCE_BYTES {
            return Err(());
        }
    }

    let mut documents = Vec::with_capacity(rows.len());
    let mut token_text = Vec::new();
    let mut token_lookup = HashMap::new();
    let language_postings = HashMap::new();
    let mut token_seen = HashSet::new();
    let mut alias_seen = HashSet::new();
    let mut all_seen = HashSet::new();
    let mut token_references = 0usize;
    let mut estimated_bytes = source_bytes
        .checked_add(
            rows.len()
                .checked_mul(size_of::<SearchDocument>())
                .ok_or(())?,
        )
        .ok_or(())?;
    for row in rows {
        let haystack = search_haystack(
            &row.id,
            &row.kind,
            &row.label,
            &row.project_id,
            &row.identity,
            &row.aliases,
            &row.attributes,
        );
        let label = tokenize_ids(
            &row.label,
            &mut token_lookup,
            &mut token_text,
            &mut estimated_bytes,
            &mut token_seen,
        )?;
        let identity = tokenize_ids(
            &row.identity,
            &mut token_lookup,
            &mut token_text,
            &mut estimated_bytes,
            &mut token_seen,
        )?;
        let mut alias_tokens = Vec::new();
        let mut alias_lower_tokens = Vec::new();
        let mut aliases = Vec::with_capacity(row.aliases.len());
        alias_seen.clear();
        for alias in &row.aliases {
            let tokenized = tokenize_ids(
                alias,
                &mut token_lookup,
                &mut token_text,
                &mut estimated_bytes,
                &mut token_seen,
            )?;
            for id in tokenized.lower {
                if alias_seen.insert(id) {
                    alias_lower_tokens.push(id);
                    alias_tokens.push(id);
                }
            }
            for id in tokenized.all {
                if alias_seen.insert(id) {
                    alias_tokens.push(id);
                }
            }
            aliases.push(tokenized.normalized);
        }
        let id_tokens = tokenize_lower_ids(
            &normalize(&row.id),
            &mut token_lookup,
            &mut token_text,
            &mut estimated_bytes,
            &mut token_seen,
        )?;
        let kind_tokens = tokenize_lower_ids(
            &normalize(&row.kind),
            &mut token_lookup,
            &mut token_text,
            &mut estimated_bytes,
            &mut token_seen,
        )?;
        let project_tokens = tokenize_lower_ids(
            &normalize(&row.project_id),
            &mut token_lookup,
            &mut token_text,
            &mut estimated_bytes,
            &mut token_seen,
        )?;
        let attribute_suffix_len = lowercase_utf8_len(&row.attributes.text).ok_or(())?;
        let attribute_suffix_start = haystack.len().checked_sub(attribute_suffix_len).ok_or(())?;
        let attribute_token_text = haystack.get(attribute_suffix_start..).ok_or(())?;
        let attribute_tokens = tokenize_lower_ids(
            attribute_token_text,
            &mut token_lookup,
            &mut token_text,
            &mut estimated_bytes,
            &mut token_seen,
        )?;
        let mut reference_tokens = Vec::new();
        for identifier in &row.attributes.referenced_identifiers {
            reference_tokens.extend(
                tokenize_ids(
                    identifier,
                    &mut token_lookup,
                    &mut token_text,
                    &mut estimated_bytes,
                    &mut token_seen,
                )?
                .all,
            );
        }
        let mut all_tokens = Vec::new();
        all_seen.clear();
        for id in id_tokens
            .into_iter()
            .chain(kind_tokens)
            .chain(label.lower.iter().copied())
            .chain(project_tokens)
            .chain(identity.lower.iter().copied())
            .chain(alias_lower_tokens)
            .chain(attribute_tokens)
            .chain(reference_tokens)
            .chain(label.all.iter().copied())
            .chain(identity.all.iter().copied())
            .chain(alias_tokens.iter().copied())
        {
            if all_seen.insert(id) {
                all_tokens.push(id);
            }
        }
        // Definitions are a separate posting list. A weak, one-word query
        // must never turn every local declaration into a file match.
        let definition_tokens = if row.definitions.is_empty() || row.kind != "file" {
            Vec::new()
        } else {
            tokenize_ids(
                &row.definitions,
                &mut token_lookup,
                &mut token_text,
                &mut estimated_bytes,
                &mut token_seen,
            )?
            .all
        };
        let label_token_count = label.all.len();
        let identity_token_count = identity.all.len();
        let row_token_references = label_token_count
            .checked_add(identity_token_count)
            .and_then(|count| count.checked_add(definition_tokens.len()))
            .and_then(|count| count.checked_add(alias_tokens.len()))
            .and_then(|count| count.checked_add(all_tokens.len()))
            .ok_or(())?;
        token_references = token_references
            .checked_add(row_token_references)
            .ok_or(())?;
        estimated_bytes = estimated_bytes
            .checked_add(
                row_token_references
                    .checked_mul(size_of::<u32>())
                    .ok_or(())?,
            )
            .ok_or(())?;
        if token_references > MAX_SEARCH_TOKEN_REFERENCES
            || estimated_bytes > MAX_SEARCH_INDEX_MEMORY
        {
            return Err(());
        }
        let label_tokens = label.all;
        let identity_tokens = identity.all;
        let label = label.normalized;
        let identity = identity.normalized;
        let artifact = row.attributes.artifact.as_deref().map(normalize);
        let generated_or_vendored = row.attributes.generated.unwrap_or(false)
            || [
                label.as_str(),
                identity.as_str(),
                artifact.as_deref().unwrap_or(""),
            ]
            .into_iter()
            .any(contains_generated_path_segment);
        let document = SearchDocument {
            kind: row.kind.clone(),
            project_id: row.project_id.clone(),
            language: row.language.as_deref().map(normalize),
            generated_or_vendored,
            artifact,
            stage: row.attributes.stage.clone(),
            mechanism: row.attributes.mechanism.clone(),
            specification: row.attributes.specification.clone(),
            file_count: row.attributes.file_count,
            label,
            identity,
            aliases,
            haystack,
            label_tokens,
            identity_tokens,
            alias_tokens,
            definition_tokens,
            fresh_file: row.fresh_file,
            all_tokens,
        };
        documents.push(document);
    }
    Ok(SearchIndexDocuments {
        documents,
        token_text,
        token_lookup,
        language_postings,
        estimated_bytes,
    })
}

fn build_language_postings(
    documents: &[SearchDocument],
    current_bytes: usize,
) -> Result<(LanguagePostingIndex, usize), ()> {
    let mut postings = LanguagePostingIndex::new();
    let mut added_bytes = 0usize;
    for (position, document) in documents.iter().enumerate() {
        let Some(language) = &document.language else {
            continue;
        };
        let by_language = postings.entry(document.project_id.clone()).or_default();
        if !by_language.contains_key(language) {
            added_bytes = added_bytes
                .checked_add(
                    document
                        .project_id
                        .len()
                        .checked_add(language.len())
                        .and_then(|size| size.checked_add(128))
                        .ok_or(())?,
                )
                .ok_or(())?;
        }
        let by_token = by_language.entry(language.clone()).or_default();
        for token in &document.all_tokens {
            let is_new_token = !by_token.contains_key(token);
            added_bytes = added_bytes
                .checked_add(size_of::<usize>())
                .and_then(|size| size.checked_add(if is_new_token { 64 } else { 0 }))
                .ok_or(())?;
            if current_bytes.checked_add(added_bytes).ok_or(())? > MAX_SEARCH_INDEX_MEMORY {
                return Err(());
            }
            by_token.entry(*token).or_default().push(position);
        }
    }
    Ok((postings, added_bytes))
}

struct SearchIndexDocuments {
    documents: Vec<SearchDocument>,
    token_text: Vec<String>,
    token_lookup: HashMap<String, u32>,
    language_postings: LanguagePostingIndex,
    estimated_bytes: usize,
}

fn contains_token(
    tokens: &[u32],
    term: &str,
    token_lookup: &HashMap<String, u32>,
    token_text: &[String],
) -> bool {
    token_lookup.get(term).is_some_and(|id| tokens.contains(id))
        || (term.len() >= 5
            && tokens.iter().any(|id| {
                token_text
                    .get(*id as usize)
                    .is_some_and(|token| token.starts_with(term))
            }))
}

fn matched_tokens(
    all: &[u32],
    terms: &[String],
    token_lookup: &HashMap<String, u32>,
    token_text: &[String],
) -> usize {
    let mut used = [u32::MAX; MAX_SEARCH_TERMS];
    let mut used_len = 0;
    for term in terms {
        let exact = token_lookup
            .get(term.as_str())
            .filter(|id| all.contains(id))
            .copied();
        let prefix = if exact.is_none() && term.len() >= 3 && term.len() >= 5 {
            all.iter().copied().find(|id| {
                !used[..used_len].contains(id)
                    && token_text
                        .get(*id as usize)
                        .is_some_and(|token| token.starts_with(term))
            })
        } else {
            None
        };
        if let Some(id) = exact.or(prefix) {
            if !used[..used_len].contains(&id) {
                used[used_len] = id;
                used_len += 1;
            }
        }
    }
    used_len
}

#[derive(Default)]
struct SearchTermPrefixNode {
    children: HashMap<u8, usize>,
    terms: Vec<usize>,
}

struct SearchTermMatcher {
    exact_terms: HashMap<u32, Vec<usize>>,
    prefix_nodes: Vec<SearchTermPrefixNode>,
}

impl SearchTermMatcher {
    fn new(terms: &[String], token_lookup: &HashMap<String, u32>) -> Self {
        let mut exact_terms: HashMap<u32, Vec<usize>> = HashMap::new();
        let mut prefix_nodes = vec![SearchTermPrefixNode::default()];
        for (term_index, term) in terms.iter().enumerate() {
            if let Some(token_id) = token_lookup.get(term) {
                exact_terms.entry(*token_id).or_default().push(term_index);
            }
            if term.len() < 5 {
                continue;
            }
            let mut node_index = 0;
            for byte in term.bytes() {
                let next = if let Some(next) = prefix_nodes[node_index].children.get(&byte) {
                    *next
                } else {
                    let next = prefix_nodes.len();
                    prefix_nodes.push(SearchTermPrefixNode::default());
                    prefix_nodes[node_index].children.insert(byte, next);
                    next
                };
                node_index = next;
            }
            prefix_nodes[node_index].terms.push(term_index);
        }
        Self {
            exact_terms,
            prefix_nodes,
        }
    }

    fn mark_field(
        &self,
        tokens: &[u32],
        token_text: &[String],
        row_offset: usize,
        bit: u8,
        flags: &mut [u8],
    ) {
        for token_id in tokens {
            if let Some(terms) = self.exact_terms.get(token_id) {
                for term_index in terms {
                    flags[row_offset + term_index] |= bit;
                }
            }
            let Some(token) = token_text.get(*token_id as usize) else {
                continue;
            };
            let mut node_index = 0;
            for byte in token.bytes() {
                let Some(next) = self.prefix_nodes[node_index].children.get(&byte).copied() else {
                    break;
                };
                node_index = next;
                for term_index in &self.prefix_nodes[node_index].terms {
                    flags[row_offset + term_index] |= bit;
                }
            }
        }
    }
}

fn project_overview_score(kind: &str) -> f64 {
    match kind {
        "project" => 1_000.0,
        "service" | "api" => 900.0,
        "package" => 850.0,
        "endpoint" => 800.0,
        "container" | "deployment" => 700.0,
        "environment" => 650.0,
        "pipeline" => 600.0,
        "test-suite" => 550.0,
        "owner" => 500.0,
        "decision" => 450.0,
        "document" => 400.0,
        _ => 0.0,
    }
}

fn charge_search_work(work: &mut usize, amount: usize) -> Result<(), ()> {
    *work = work.checked_add(amount).ok_or(())?;
    if *work > MAX_SEARCH_WORK {
        return Err(());
    }
    Ok(())
}

fn has_any<T>(terms: &HashSet<T>, choices: &[&str]) -> bool
where
    T: Borrow<str> + Eq + Hash,
{
    choices.iter().any(|choice| terms.contains(*choice))
}

#[derive(Clone, Copy)]
struct ArchitectureIntent {
    has_language: bool,
    has_binding: bool,
    has_dependency: bool,
    has_core: bool,
    has_ownership: bool,
    has_ci: bool,
    has_deployment: bool,
    has_documentation: bool,
    has_service: bool,
    has_endpoint: bool,
    has_schema: bool,
    has_build: bool,
    broad: bool,
    disables_generated_penalty: bool,
}

impl ArchitectureIntent {
    fn compile<T>(terms: &HashSet<T>) -> Self
    where
        T: Borrow<str> + Eq + Hash,
    {
        let has_language = has_any(terms, &["language", "languages"]);
        let has_binding = has_any(terms, &["binding", "bindings", "bridge", "bridges"]);
        let has_dependency = has_any(terms, &["dependency", "dependencies", "depends"]);
        let has_core = has_any(terms, &["core", "runtime"]);
        let has_ownership = has_any(terms, &["owner", "owners", "ownership", "maintainer"]);
        let has_ci = has_any(terms, &["ci", "pipeline", "pipelines", "workflow"]);
        let has_deployment = has_any(
            terms,
            &["deploy", "deployment", "infrastructure", "container"],
        );
        let has_documentation = has_any(terms, &["doc", "docs", "document", "documentation"]);
        let has_service = has_any(terms, &["service", "services", "api", "rpc"]);
        let has_endpoint = has_any(terms, &["endpoint", "endpoints", "route", "routes"]);
        let has_schema = has_any(
            terms,
            &[
                "schema", "schemas", "message", "protobuf", "proto", "contract",
            ],
        );
        let has_build = terms.contains("build");
        let broad_dimensions = [
            has_any(terms, &["language", "languages"]),
            has_any(terms, &["binding", "bindings", "bridge", "bridges"]),
            has_any(terms, &["dependency", "dependencies", "depends"]),
            has_any(terms, &["core", "runtime"]),
            has_any(terms, &["owner", "ownership", "maintainer"]),
            has_any(terms, &["ci", "pipeline", "workflow"]),
            has_any(terms, &["deploy", "deployment", "infrastructure"]),
            has_any(terms, &["doc", "docs", "documentation"]),
            has_any(terms, &["service", "api", "rpc"]),
            has_any(terms, &["endpoint", "endpoints", "route", "routes"]),
            has_any(terms, &["schema", "protobuf", "proto", "contract"]),
            has_build,
        ];
        Self {
            has_language,
            has_binding,
            has_dependency,
            has_core,
            has_ownership,
            has_ci,
            has_deployment,
            has_documentation,
            has_service,
            has_endpoint,
            has_schema,
            has_build,
            broad: broad_dimensions
                .into_iter()
                .filter(|present| *present)
                .count()
                >= 3,
            disables_generated_penalty: has_any(
                terms,
                &[
                    "build",
                    "compiled",
                    "dist",
                    "generated",
                    "fixture",
                    "fixtures",
                    "testdata",
                    "target",
                    "third",
                    "vendor",
                    "vendored",
                ],
            ),
        }
    }

    fn score(self, document: &SearchDocument) -> f64 {
        let has_language = self.has_language;
        let has_binding = self.has_binding;
        let has_dependency = self.has_dependency;
        let has_core = self.has_core;
        let has_ownership = self.has_ownership;
        let has_ci = self.has_ci;
        let has_deployment = self.has_deployment;
        let has_documentation = self.has_documentation;
        let has_service = self.has_service;
        let has_endpoint = self.has_endpoint;
        let has_schema = self.has_schema;
        let has_build = self.has_build;
        let mut score = 0.0;
        if has_language && document.kind == "language" {
            score += 900.0 + document.file_count.unwrap_or(0.0).min(10_000.0) / 10.0;
        }
        if has_binding && document.kind == "protocol" {
            score += 800.0;
        }
        if has_dependency && document.kind == "package" {
            score += 650.0;
        }
        if has_core
            && document.kind == "package"
            && document.label.split(['_', '-']).any(|part| part == "core")
        {
            score += 700.0;
        }
        if has_core
            && document.kind == "protocol"
            && document
                .mechanism
                .as_deref()
                .unwrap_or_default()
                .contains("core")
        {
            score += 300.0;
        }
        if has_ownership && document.kind == "owner" {
            score += 850.0;
        }
        if has_ci && document.kind == "pipeline" {
            score += 800.0;
        }
        if has_deployment
            && matches!(
                document.kind.as_str(),
                "deployment" | "container" | "environment"
            )
        {
            score += 775.0;
        }
        if has_documentation && matches!(document.kind.as_str(), "document" | "decision") {
            score += 725.0;
        }
        if has_service && matches!(document.kind.as_str(), "api" | "endpoint" | "service") {
            score += 700.0;
        }
        if has_endpoint && document.kind == "endpoint" {
            score += 1_000.0;
        }
        if has_build {
            let artifact = document.artifact.as_deref().unwrap_or(&document.label);
            let build_surface = artifact.rsplit('/').next().unwrap_or(artifact);
            let stage = document.stage.as_deref().unwrap_or_default();
            if document.kind == "lifecycle-stage" && stage == "build" {
                score += 1_100.0;
            } else if document.kind == "file"
                && (matches!(
                    build_surface,
                    "cargo.toml"
                        | "composer.json"
                        | "dockerfile"
                        | "go.mod"
                        | "makefile"
                        | "package.json"
                        | "pom.xml"
                        | "pyproject.toml"
                ) || build_surface.starts_with("dockerfile.")
                    || (build_surface.starts_with("requirements")
                        && build_surface.ends_with(".txt")))
            {
                score += 950.0;
            } else if matches!(document.kind.as_str(), "package" | "container") {
                score += 700.0;
            }
        }
        if has_schema
            && (document.kind == "schema"
                || (matches!(document.kind.as_str(), "api" | "protocol")
                    && (document
                        .specification
                        .as_deref()
                        .unwrap_or_default()
                        .contains("protobuf")
                        || document
                            .mechanism
                            .as_deref()
                            .unwrap_or_default()
                            .contains("protobuf"))))
        {
            score += 750.0;
        }
        score
    }
}

fn contains_generated_path_segment(value: &str) -> bool {
    value.split('/').any(|segment| {
        matches!(
            segment,
            "__fixtures__"
                | "__testfixtures__"
                | "build"
                | "compiled"
                | "dist"
                | "fixture"
                | "fixtures"
                | "generated"
                | "node_modules"
                | "target"
                | "testdata"
                | "third_party"
                | "vendor"
        )
    })
}

fn generated_or_vendored_penalty(document: &SearchDocument, disabled: bool) -> f64 {
    if disabled {
        return 0.0;
    }
    if document.generated_or_vendored {
        5_000.0
    } else {
        0.0
    }
}

type SearchScoreRow<'a> = (usize, f64, &'a str, &'a str);

#[derive(Clone, Copy)]
struct SearchHeapRow<'a>(SearchScoreRow<'a>);

impl PartialEq for SearchHeapRow<'_> {
    fn eq(&self, other: &Self) -> bool {
        compare_search_score_rows(&self.0, &other.0).is_eq()
    }
}

impl Eq for SearchHeapRow<'_> {}

impl PartialOrd for SearchHeapRow<'_> {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for SearchHeapRow<'_> {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        // The score comparator sorts best-first. BinaryHeap exposes the
        // greatest row, so its root is the worst retained candidate.
        compare_search_score_rows(&self.0, &other.0)
    }
}

fn compare_search_score_rows(
    left: &SearchScoreRow<'_>,
    right: &SearchScoreRow<'_>,
) -> std::cmp::Ordering {
    right
        .1
        .total_cmp(&left.1)
        .then_with(|| crate::collate::compare_canonical_key(left.2, right.2))
        .then_with(|| crate::collate::compare_canonical_key(left.3, right.3))
        // `sort_by` was stable before bounded selection. Preserve that tie
        // behavior explicitly because `select_nth_unstable_by` is not stable.
        .then_with(|| left.0.cmp(&right.0))
}

fn order_search_results(
    result: &mut Vec<SearchScoreRow<'_>>,
    limit: usize,
    broad_intent: bool,
) -> usize {
    let total_matches = result.len();
    if !broad_intent && limit < total_matches {
        result.select_nth_unstable_by(limit, compare_search_score_rows);
        result.truncate(limit);
    }
    result.sort_by(compare_search_score_rows);
    total_matches
}

fn retain_top_search_result<'a>(
    heap: &mut BinaryHeap<SearchHeapRow<'a>>,
    row: SearchScoreRow<'a>,
    limit: usize,
) {
    if limit == 0 {
        return;
    }
    let candidate = SearchHeapRow(row);
    if heap.len() < limit {
        heap.push(candidate);
    } else if heap
        .peek()
        .is_some_and(|worst| compare_search_score_rows(&candidate.0, &worst.0).is_lt())
    {
        if let Some(mut worst) = heap.peek_mut() {
            *worst = candidate;
        }
    }
}

fn finish_top_search_results<'a>(heap: BinaryHeap<SearchHeapRow<'a>>) -> Vec<SearchScoreRow<'a>> {
    let mut rows = heap.into_iter().map(|row| row.0).collect::<Vec<_>>();
    rows.sort_by(compare_search_score_rows);
    rows
}

fn score_documents(
    anchors: Option<&TaskAnchors>,
    query: &str,
    terms: &[String],
    qualifiers: &[String],
    languages: &[String],
    generic_terms: &HashSet<&'static str>,
    scope_only_query: bool,
    hard_language_constraint: bool,
    minimum_term_matches: usize,
    limit: usize,
    documents: &[SearchDocument],
    language_postings: &LanguagePostingIndex,
    token_lookup: &HashMap<String, u32>,
    token_text: &[String],
) -> Result<Vec<u8>, ()> {
    if terms.len() > MAX_SEARCH_TERMS
        || qualifiers.len() > terms.len()
        || terms.iter().try_fold(0usize, |bytes, term| {
            bytes.checked_add(term.len()).ok_or(())
        })? > MAX_SEARCH_TERM_BYTES
        || documents.len().checked_mul(terms.len().max(1)).ok_or(())? > 10_000_000
    {
        return Err(());
    }
    let term_set: HashSet<String> = terms.iter().cloned().collect();
    let query_intent = ArchitectureIntent::compile(&term_set);
    let broad_intent = query_intent.broad;
    let token_references = documents.iter().try_fold(0usize, |count, document| {
        count.checked_add(document.all_tokens.len()).ok_or(())
    })?;
    let mut search_work = token_references.checked_mul(terms.len().max(1)).ok_or(())?;
    if search_work > MAX_SEARCH_WORK {
        return Err(());
    }
    let mut language_affinity = vec![0u32; documents.len()];
    if !languages.is_empty() {
        let mut affinity_cache = HashMap::<(String, Vec<u32>), u32>::new();
        for (position, document) in documents.iter().enumerate() {
            if document.language.is_some()
                || !matches!(
                    document.kind.as_str(),
                    "api" | "endpoint" | "module" | "package" | "service"
                )
            {
                continue;
            }
            let subject_terms: Vec<&str> = document
                .label_tokens
                .iter()
                .filter_map(|id| token_text.get(*id as usize).map(String::as_str))
                .filter(|term| term.len() >= 2 && !generic_terms.contains(*term))
                .collect();
            if subject_terms.is_empty() {
                continue;
            }
            let mut subject_token_ids = subject_terms
                .iter()
                .filter_map(|term| token_lookup.get(*term).copied())
                .collect::<Vec<_>>();
            subject_token_ids.sort_unstable();
            subject_token_ids.dedup();
            if subject_token_ids.len() != subject_terms.len() {
                continue;
            }
            let cache_key = (document.project_id.clone(), subject_token_ids.clone());
            if let Some(affinity) = affinity_cache.get(&cache_key) {
                language_affinity[position] = *affinity;
                continue;
            }
            let mut shortest: Option<(u32, usize)> = None;
            let mut missing = false;
            for term in &subject_terms {
                let Some(token_id) = token_lookup.get(*term).copied() else {
                    missing = true;
                    break;
                };
                let mut candidate_count = 0usize;
                charge_search_work(&mut search_work, languages.len())?;
                for language in languages {
                    if let Some(indices) = language_postings
                        .get(document.project_id.as_str())
                        .and_then(|by_language| by_language.get(language.as_str()))
                        .and_then(|by_token| by_token.get(&token_id))
                    {
                        candidate_count = candidate_count.checked_add(indices.len()).ok_or(())?;
                    }
                }
                if candidate_count == 0 {
                    missing = true;
                    break;
                }
                if shortest
                    .as_ref()
                    .map_or(true, |current| candidate_count < current.1)
                {
                    shortest = Some((token_id, candidate_count));
                }
            }
            if missing {
                affinity_cache.insert(cache_key, 0);
                continue;
            }
            let mut count = 0usize;
            if let Some((candidate_token, _)) = shortest {
                'languages: for language in languages {
                    let Some(candidates) = language_postings
                        .get(document.project_id.as_str())
                        .and_then(|by_language| by_language.get(language.as_str()))
                        .and_then(|by_token| by_token.get(&candidate_token))
                    else {
                        continue;
                    };
                    for candidate_position in candidates {
                        let candidate = &documents[*candidate_position];
                        let mut matches_subject = true;
                        for token_id in &subject_token_ids {
                            charge_search_work(&mut search_work, candidate.all_tokens.len())?;
                            if !candidate.all_tokens.contains(token_id) {
                                matches_subject = false;
                                break;
                            }
                        }
                        if matches_subject {
                            count += 1;
                            if count >= 10 {
                                break 'languages;
                            }
                        }
                    }
                }
            }
            let affinity = if count >= 10 {
                700
            } else if count > 0 {
                (600 + count * 10) as u32
            } else {
                0
            };
            affinity_cache.insert(cache_key, affinity);
            language_affinity[position] = affinity;
        }
    }
    let term_matcher = SearchTermMatcher::new(terms, token_lookup);
    let mut use_definitions = vec![false; documents.len()];
    let mut term_flags = vec![0u8; documents.len().checked_mul(terms.len()).ok_or(())?];
    for (position, document) in documents.iter().enumerate() {
        let row_offset = position.checked_mul(terms.len()).ok_or(())?;
        if anchors.is_some_and(|context| context.project == document.project_id)
            && document.fresh_file
            && !document.definition_tokens.is_empty()
            && qualifiers.len() >= 2
        {
            let tokens = document
                .label_tokens
                .iter()
                .chain(&document.identity_tokens)
                .chain(&document.alias_tokens)
                .chain(&document.definition_tokens)
                .copied()
                .collect::<Vec<_>>();
            charge_search_work(
                &mut search_work,
                tokens.len().checked_mul(qualifiers.len()).ok_or(())?,
            )?;
            if matched_tokens(&tokens, qualifiers, token_lookup, token_text) >= 2 {
                use_definitions[position] = true;
                term_matcher.mark_field(
                    &document.definition_tokens,
                    token_text,
                    row_offset,
                    2,
                    &mut term_flags,
                );
            }
        }
        term_matcher.mark_field(
            &document.label_tokens,
            token_text,
            row_offset,
            1,
            &mut term_flags,
        );
        term_matcher.mark_field(
            &document.identity_tokens,
            token_text,
            row_offset,
            2,
            &mut term_flags,
        );
        term_matcher.mark_field(
            &document.alias_tokens,
            token_text,
            row_offset,
            4,
            &mut term_flags,
        );
        term_matcher.mark_field(
            &document.all_tokens,
            token_text,
            row_offset,
            8,
            &mut term_flags,
        );
    }
    let weights: Vec<f64> = (0..terms.len())
        .map(|term_index| {
            let frequency = (0..documents.len())
                .filter(|position| term_flags[position * terms.len() + term_index] != 0)
                .count();
            ((documents.len() + 1) as f64 / (frequency + 1) as f64).ln() + 1.0
        })
        .collect();
    let mut result: Vec<SearchScoreRow<'_>> = if broad_intent {
        Vec::with_capacity(documents.len())
    } else {
        Vec::new()
    };
    let mut top_results = if broad_intent {
        None
    } else {
        Some(BinaryHeap::with_capacity(limit.min(documents.len())))
    };
    let mut fallback = BinaryHeap::new();
    let mut fallback_count = 0usize;
    let mut total_matches = 0usize;
    for (position, doc) in documents.iter().enumerate() {
        let mut score = 0.0f64;
        if doc.label == query || doc.identity == query || doc.aliases.iter().any(|v| v == query) {
            score += 10_000.0;
        }
        if doc.label.starts_with(query) || doc.identity.starts_with(query) {
            score += 250.0;
        }
        if doc.haystack.contains(query) {
            score += 100.0;
        }
        let mut term_matches = 0;
        let row_offset = position.checked_mul(terms.len()).ok_or(())?;
        for (index, term) in terms.iter().enumerate() {
            let flags = term_flags[row_offset + index];
            let label = flags & 1 != 0;
            let identity = flags & 2 != 0;
            let alias = flags & 4 != 0;
            let any = flags & 15 != 0;
            if any {
                term_matches += 1;
            }
            if doc.label == *term {
                score += 80.0 * weights[index];
            } else if label {
                score += 36.0 * weights[index];
            }
            if identity {
                score += 24.0 * weights[index];
            }
            if alias {
                score += 20.0 * weights[index];
            }
            if any {
                score += 10.0 * weights[index];
            }
        }
        if !terms.is_empty() {
            score += term_matches as f64 / terms.len() as f64 * 120.0;
        }
        let task = anchors.filter(|a| a.project == doc.project_id);
        let exact_anchor = task.is_some_and(|a| a.exact(doc));
        let definitions = if use_definitions[position] {
            doc.definition_tokens.as_slice()
        } else {
            &[]
        };
        let mut identity = Cow::Borrowed(doc.identity_tokens.as_slice());
        if task.is_some() {
            let tokens = identity.to_mut();
            tokens.extend(&doc.label_tokens);
            tokens.extend(&doc.alias_tokens);
            tokens.extend(definitions);
        }
        let mut all = Cow::Borrowed(doc.all_tokens.as_slice());
        if !definitions.is_empty() {
            all.to_mut().extend(definitions);
        }
        let qualifier_matches = matched_tokens(&all, qualifiers, token_lookup, token_text);
        let identity_qualifier_matches =
            matched_tokens(&identity, qualifiers, token_lookup, token_text);
        let raw_intent_score = query_intent.score(doc);
        let intent_score = if qualifiers.is_empty() || qualifier_matches > 0 {
            raw_intent_score
        } else {
            0.0
        };
        let affinity = language_affinity[position];
        score = if scope_only_query {
            project_overview_score(&doc.kind)
        } else {
            score
                + if task.is_some() {
                    qualifier_matches.min(4) as f64 * 150.0
                } else {
                    qualifier_matches as f64 * 300.0
                }
                + if exact_anchor { 4000.0 } else { 0.0 }
                + identity_qualifier_matches as f64 * 400.0
                + if doc
                    .language
                    .as_ref()
                    .is_some_and(|language| languages.contains(language))
                {
                    400.0
                } else {
                    0.0
                }
                + affinity as f64
                + intent_score
                - generated_or_vendored_penalty(doc, query_intent.disables_generated_penalty)
        };
        let matched_terms = matched_tokens(&all, terms, token_lookup, token_text);
        let explicit_language_anchor = doc
            .language
            .as_ref()
            .is_some_and(|language| doc.kind == "language" && languages.contains(language));
        let qualifies = !hard_language_constraint
            || doc
                .language
                .as_ref()
                .is_some_and(|language| languages.contains(language))
            || affinity > 0;
        let relevant = query.is_empty()
            || exact_anchor
            || (score > 0.0
                && (qualifiers.is_empty() || qualifier_matches > 0 || explicit_language_anchor)
                && (scope_only_query
                    || matched_terms >= minimum_term_matches
                    || (intent_score > 0.0 && (broad_intent || terms.len() <= 2))));
        if qualifies
            && !relevant
            && total_matches == 0
            && task.is_some()
            && minimum_term_matches > 1
            && doc.kind == "file"
            && doc.fresh_file
            && score > 0.0
            && qualifiers.iter().any(|term| {
                term.chars().count() >= 5
                    && token_lookup
                        .get(term.as_str())
                        .is_some_and(|id| doc.identity_tokens.contains(id))
            })
        {
            fallback_count += 1;
            retain_top_search_result(
                &mut fallback,
                (position, score, doc.kind.as_str(), doc.label.as_str()),
                limit,
            );
        }
        if qualifies && relevant {
            let row = (position, score, doc.kind.as_str(), doc.label.as_str());
            total_matches = total_matches.saturating_add(1);
            if let Some(heap) = top_results.as_mut() {
                retain_top_search_result(heap, row, limit);
            } else {
                result.push(row);
            }
        }
    }
    if total_matches == 0 && fallback_count > 0 {
        result = finish_top_search_results(fallback);
        total_matches = fallback_count;
    } else if let Some(heap) = top_results {
        result = finish_top_search_results(heap);
    } else {
        let observed_matches = order_search_results(&mut result, limit, broad_intent);
        debug_assert_eq!(total_matches, observed_matches);
    }
    if broad_intent {
        let mut selected = Vec::with_capacity(limit.min(result.len()));
        let mut selected_positions = HashSet::with_capacity(limit.min(result.len()));
        let mut per_kind: HashMap<&str, usize> = HashMap::new();
        let mut selected_labels = HashSet::new();
        for row in &result {
            let count = per_kind.get(row.2).copied().unwrap_or(0);
            if count < 2 && selected_labels.insert(row.3) {
                selected.push(row.0);
                selected_positions.insert(row.0);
                per_kind.insert(row.2, count + 1);
                if selected.len() == limit {
                    break;
                }
            }
        }
        if selected.len() < limit {
            for row in &result {
                if selected_positions.insert(row.0) {
                    selected.push(row.0);
                    if selected.len() == limit {
                        break;
                    }
                }
            }
        }
        serde_json::to_vec(&json!({
            "ready": true,
            "broadArchitectureIntent": broad_intent,
            "totalMatches": total_matches,
            "positions": selected
        }))
        .map_err(|_| ())
    } else {
        let positions: Vec<usize> = result.into_iter().take(limit).map(|row| row.0).collect();
        serde_json::to_vec(&json!({
            "ready": true,
            "broadArchitectureIntent": broad_intent,
            "totalMatches": total_matches,
            "positions": positions
        }))
        .map_err(|_| ())
    }
}

const NATURAL_LANGUAGE_STOPWORDS: &[&str] = &[
    "a", "an", "and", "any", "are", "as", "at", "be", "been", "being", "by", "can", "check",
    "could", "did", "do", "does", "find", "for", "from", "give", "had", "has", "have", "how", "i",
    "in", "into", "is", "it", "its", "may", "might", "of", "on", "or", "other", "our", "show",
    "should", "that", "the", "their", "them", "then", "there", "these", "they", "this", "those",
    "tell", "to", "was", "we", "were", "what", "when", "where", "which", "who", "why", "will",
    "with", "would", "you", "your",
];

const ARCHITECTURE_INTENT_QUERY_TERMS: &[&str] = &[
    "language",
    "languages",
    "binding",
    "bindings",
    "bridge",
    "bridges",
    "build",
    "dependency",
    "dependencies",
    "depends",
    "core",
    "runtime",
    "owner",
    "owners",
    "ownership",
    "maintainer",
    "ci",
    "pipeline",
    "pipelines",
    "workflow",
    "deploy",
    "deployment",
    "infrastructure",
    "container",
    "doc",
    "docs",
    "document",
    "documentation",
    "service",
    "services",
    "api",
    "endpoint",
    "endpoints",
    "route",
    "routes",
    "rpc",
    "schema",
    "schemas",
    "message",
    "protobuf",
    "proto",
    "contract",
];

const GENERIC_RELATION_QUERY_TERMS: &[&str] = &[
    "app",
    "application",
    "applications",
    "call",
    "calls",
    "code",
    "communicate",
    "communication",
    "connect",
    "define",
    "defined",
    "expose",
    "exposed",
    "handle",
    "handled",
    "implement",
    "implementation",
    "integrate",
    "integration",
    "interact",
    "interaction",
    "project",
    "provide",
    "provided",
    "sdk",
    "system",
    "use",
    "used",
    "uses",
    "using",
];

fn language_for_term(term: &str) -> Option<&'static str> {
    Some(match term {
        "c" => "c",
        "clojure" => "clojure",
        "cplusplus" | "cpp" => "cpp",
        "typescript" | "ts" => "typescript",
        "javascript" | "js" | "nodejs" => "javascript",
        "python" | "py" => "python",
        "go" | "golang" => "go",
        "csharp" | "dotnet" => "csharp",
        "ada" => "ada",
        "assembly" | "asm" => "assembly",
        "cuda" => "cuda",
        "dart" => "dart",
        "elixir" => "elixir",
        "fsharp" => "fsharp",
        "fortran" => "fortran",
        "java" => "java",
        "kotlin" => "kotlin",
        "hlsl" => "hlsl",
        "llvmir" => "llvm-ir",
        "mlir" => "mlir",
        "lua" => "lua",
        "php" => "php",
        "r" => "r",
        "ruby" => "ruby",
        "rust" => "rust",
        "tablegen" => "tablegen",
        "scala" => "scala",
        "svelte" => "svelte",
        "swift" => "swift",
        "vue" => "vue",
        _ => return None,
    })
}

fn has_ascii_word_boundary_term(value: &str, term: &str) -> bool {
    value.match_indices(term).any(|(start, matched)| {
        let end = start + matched.len();
        let is_word = |character: char| character.is_ascii_alphanumeric() || character == '_';
        !value[..start].chars().next_back().is_some_and(is_word)
            && !value[end..].chars().next().is_some_and(is_word)
    })
}

#[derive(Default)]
struct TaskAnchors {
    project: String,
    identifiers: HashSet<String>,
    commands: HashSet<String>,
}

impl TaskAnchors {
    fn new(raw: &str, project: &str) -> Self {
        let identifiers = raw
            .split(|c: char| !c.is_alphanumeric() && c != '_')
            .filter(|value| {
                let mut chars = value.chars().peekable();
                while let Some(c) = chars.next() {
                    if c.is_lowercase() && chars.peek().is_some_and(|c| c.is_uppercase()) {
                        return true;
                    }
                    if c.is_alphabetic() && chars.peek() == Some(&'_') {
                        chars.next();
                        if chars.peek().is_some_and(|c| c.is_alphabetic()) {
                            return true;
                        }
                    }
                }
                false
            })
            .map(normalize)
            .collect();
        let lower = normalize(raw);
        let scope = normalize(project);
        let mut words = lower
            .split(|c: char| !c.is_alphanumeric() && c != '_' && c != '-')
            .filter(|s| !s.is_empty())
            .peekable();
        let mut commands = HashSet::new();
        while let Some(word) = words.next() {
            if word == scope {
                if let Some(next) = words.peek() {
                    commands.insert((*next).to_owned());
                }
            }
        }
        Self {
            project: project.to_owned(),
            identifiers,
            commands,
        }
    }

    fn exact(&self, doc: &SearchDocument) -> bool {
        match doc.kind.as_str() {
            "symbol" => self.identifiers.contains(&doc.label),
            "file" => {
                doc.fresh_file
                    && doc.artifact.as_deref().is_some_and(|path| {
                        let name = path.rsplit('/').next().unwrap_or(path);
                        let stem = name.rsplit_once('.').map_or(name, |(stem, _)| stem);
                        self.commands.contains(stem)
                    })
            }
            _ => false,
        }
    }
}

struct SearchQueryPlan {
    anchors: Option<TaskAnchors>,
    query: String,
    terms: Vec<String>,
    qualifiers: Vec<String>,
    languages: Vec<String>,
    generic_terms: HashSet<&'static str>,
    scope_only: bool,
    hard_language_constraint: bool,
    minimum_term_matches: usize,
}

fn explicit_language(query: &str, term: &str) -> bool {
    if query == term
        || !matches!(
            term,
            "ada" | "assembly" | "c" | "dart" | "go" | "js" | "py" | "r" | "rust" | "swift" | "ts"
        )
    {
        return true;
    }
    query.match_indices(term).any(|(start, _)| {
        let before = &query[..start];
        let after = &query[start + term.len()..];
        if before.ends_with(|c: char| c.is_alphanumeric() || c == '_')
            || after.starts_with(|c: char| c.is_alphanumeric() || c == '_')
        {
            return false;
        }
        let previous = before.split_whitespace().next_back();
        let next = after
            .split(|c: char| !c.is_alphanumeric())
            .find(|s| !s.is_empty());
        before.ends_with('.')
            || matches!(previous, Some("in" | "using" | "and" | "or"))
            || matches!(
                next,
                Some(
                    "code"
                        | "language"
                        | "source"
                        | "file"
                        | "files"
                        | "test"
                        | "tests"
                        | "module"
                        | "modules"
                        | "package"
                        | "packages"
                        | "compiler"
                        | "runtime"
                        | "sdk"
                        | "implementation"
                        | "api"
                        | "router"
                        | "parser"
                        | "server"
                        | "backend"
                        | "binding"
                        | "bindings"
                )
            )
    })
}

fn plan_search_query(request: &Value) -> Result<SearchQueryPlan, ()> {
    let source_query = request.get("rawQuery").and_then(Value::as_str).ok_or(())?;
    let project_id = match request.get("projectId") {
        None | Some(Value::Null) => None,
        Some(Value::String(value)) => Some(value.as_str()),
        _ => return Err(()),
    };
    let anchored = match request.get("matchFileSymbols") {
        None => false,
        Some(value) => value.as_bool().ok_or(())?,
    };
    let query = normalize(source_query);
    let raw_terms = tokenize(source_query);
    if raw_terms.len() > MAX_SEARCH_TERMS {
        return Err(());
    }
    let subject_terms = raw_terms
        .iter()
        .filter(|term| !NATURAL_LANGUAGE_STOPWORDS.contains(&term.as_str()))
        .cloned()
        .collect::<Vec<_>>();
    let filtered_subject = subject_terms
        .iter()
        .filter(|term| {
            !matches!(
                term.as_str(),
                "add"
                    | "check"
                    | "checks"
                    | "default"
                    | "enable"
                    | "enabled"
                    | "exclude"
                    | "excluding"
                    | "fix"
                    | "include"
                    | "maintain"
                    | "maintaining"
                    | "please"
                    | "preserve"
                    | "preserving"
                    | "regression"
                    | "run"
                    | "test"
                    | "verify"
            )
        })
        .cloned()
        .collect::<Vec<_>>();
    let raw_terms = if subject_terms.len() >= 10 && filtered_subject.len() >= 2 {
        filtered_subject
    } else if subject_terms.is_empty() {
        raw_terms
    } else {
        subject_terms
    };
    let scope_terms: HashSet<String> = project_id
        .map(tokenize)
        .unwrap_or_default()
        .into_iter()
        .collect();
    let content_terms: Vec<String> = raw_terms
        .iter()
        .filter(|term| !scope_terms.contains(term.as_str()))
        .cloned()
        .collect();
    let scope_only = project_id.is_some() && !raw_terms.is_empty() && content_terms.is_empty();
    let meaningful_terms: Vec<String> = content_terms
        .iter()
        .filter(|term| !NATURAL_LANGUAGE_STOPWORDS.contains(&term.as_str()))
        .cloned()
        .collect();
    let terms = if meaningful_terms.is_empty() {
        content_terms
    } else {
        meaningful_terms
    };
    let explicit_node_runtime = terms.iter().any(|term| term == "nodejs")
        || (terms.iter().any(|term| term == "node") && terms.iter().any(|term| term == "js"));
    let mut languages = Vec::new();
    let mut language_seen = HashSet::new();
    let mut language_terms = HashSet::new();
    for term in &terms {
        if anchored && !explicit_language(&query, term) {
            continue;
        }
        if let Some(language) = language_for_term(term) {
            language_terms.insert(term.as_str());
            if language_seen.insert(language) {
                languages.push(language.to_owned());
            }
        }
    }
    if explicit_node_runtime {
        for language in ["javascript", "typescript"] {
            if language_seen.insert(language) {
                languages.push(language.to_owned());
            }
        }
        language_terms.extend(["node", "js", "nodejs"]);
    }
    let generic_terms: HashSet<&'static str> = ARCHITECTURE_INTENT_QUERY_TERMS
        .iter()
        .chain(GENERIC_RELATION_QUERY_TERMS.iter())
        .copied()
        .collect();
    let qualifiers: Vec<String> = terms
        .iter()
        .filter(|term| {
            !language_terms.contains(term.as_str()) && !generic_terms.contains(term.as_str())
        })
        .cloned()
        .collect();
    let compound_subject_query = qualifiers.len() >= 2
        && (has_ascii_word_boundary_term(&query, "and")
            || has_ascii_word_boundary_term(&query, "or"));
    let default_minimum = if compound_subject_query {
        1
    } else if terms.len() <= 1 {
        terms.len()
    } else {
        2.min((terms.len() + 2) / 3)
    };
    let requested_minimum = match request.get("minimumTermMatches") {
        None | Some(Value::Null) => None,
        Some(Value::Number(value)) => Some(value.as_f64().ok_or(())?.trunc().max(1.0) as usize),
        _ => return Err(()),
    };
    let minimum_term_matches =
        requested_minimum.map_or(default_minimum, |requested| default_minimum.min(requested));
    Ok(SearchQueryPlan {
        anchors: project_id
            .filter(|p| anchored && !p.is_empty())
            .map(|project| TaskAnchors::new(source_query, project)),
        hard_language_constraint: languages.len() == 1 || explicit_node_runtime,
        query,
        terms,
        qualifiers,
        languages,
        generic_terms,
        scope_only,
        minimum_term_matches,
    })
}

pub fn score(request: &Value) -> Result<Vec<u8>, ()> {
    let owner_key = request
        .get("ownerKey")
        .and_then(Value::as_str)
        .filter(|key| !key.is_empty() && key.len() <= 128)
        .ok_or(())?;
    let plan = plan_search_query(request)?;
    let limit = request
        .get("limit")
        .and_then(Value::as_u64)
        .and_then(|value| usize::try_from(value).ok())
        .filter(|value| (1..=100).contains(value))
        .ok_or(())?;
    let mut cache = SEARCH_INDEX.lock().map_err(|_| ())?;
    let Some(index_position) = cache.index_of(owner_key) else {
        return serde_json::to_vec(&json!({ "ready": false, "rows": [] })).map_err(|_| ());
    };
    let tick = cache.next_tick();
    cache.entries[index_position].last_used = tick;
    let extra_postings = {
        let index = &cache.entries[index_position];
        if !plan.languages.is_empty() && !index.language_postings_ready {
            Some(build_language_postings(
                &index.documents,
                index.estimated_bytes,
            )?)
        } else {
            None
        }
    };
    if let Some((postings, added_bytes)) = extra_postings {
        let current_bytes = cache.entries[index_position].estimated_bytes;
        if current_bytes
            .checked_add(added_bytes)
            .is_none_or(|total| total > MAX_SEARCH_INDEX_MEMORY)
        {
            return Err(());
        }
        if !cache.make_room_for(added_bytes, 0, Some(owner_key)) {
            return Err(());
        }
        let index_position = cache.index_of(owner_key).ok_or(())?;
        let index = &mut cache.entries[index_position];
        index.language_postings = postings;
        index.estimated_bytes = index.estimated_bytes.checked_add(added_bytes).ok_or(())?;
        index.language_postings_ready = true;
        cache.estimated_bytes = cache.estimated_bytes.checked_add(added_bytes).ok_or(())?;
    }
    let index_position = cache.index_of(owner_key).ok_or(())?;
    let index = &cache.entries[index_position];
    score_documents(
        plan.anchors.as_ref(),
        &plan.query,
        &plan.terms,
        &plan.qualifiers,
        &plan.languages,
        &plan.generic_terms,
        plan.scope_only,
        plan.hard_language_constraint,
        plan.minimum_term_matches,
        limit,
        &index.documents,
        &index.language_postings,
        &index.token_lookup,
        &index.token_text,
    )
}

fn open_documents(owner_key: String, rows: Vec<SearchInputDocument>) -> Result<Vec<u8>, ()> {
    if owner_key.is_empty() || owner_key.len() > 128 {
        return Err(());
    }
    let parsed = parse_documents(rows)?;
    let document_count = parsed.documents.len();
    let mut index = SearchIndex {
        owner_key,
        last_used: 0,
        documents: parsed.documents,
        token_text: parsed.token_text,
        token_lookup: parsed.token_lookup,
        language_postings: parsed.language_postings,
        language_postings_ready: false,
        estimated_bytes: parsed.estimated_bytes,
    };
    if index.estimated_bytes > MAX_SEARCH_INDEX_MEMORY {
        return Err(());
    }
    let mut cache = SEARCH_INDEX.lock().map_err(|_| ())?;
    if let Some(existing) = cache.index_of(&index.owner_key) {
        cache.remove_at(existing);
    }
    if !cache.make_room_for(index.estimated_bytes, 1, None) {
        return Err(());
    }
    index.last_used = cache.next_tick();
    cache.estimated_bytes = cache
        .estimated_bytes
        .checked_add(index.estimated_bytes)
        .ok_or(())?;
    cache.entries.push(index);
    serde_json::to_vec(&json!({ "ready": true, "documentCount": document_count })).map_err(|_| ())
}

pub fn open_json(input: &[u8]) -> Result<Vec<u8>, ()> {
    if input.is_empty() || input.len() > crate::compose::MAX_COMPACT_INPUT_BYTES {
        return Err(());
    }
    let request: SearchOpenInput = serde_json::from_slice(input).map_err(|_| ())?;
    open_documents(request.owner_key, request.documents)
}

pub fn open(request: &Value) -> Result<Vec<u8>, ()> {
    let owner_key = request
        .get("ownerKey")
        .and_then(Value::as_str)
        .filter(|key| !key.is_empty() && key.len() <= 128)
        .ok_or(())?;
    let rows = request
        .get("documents")
        .and_then(Value::as_array)
        .filter(|rows| rows.len() <= MAX_SEARCH_DOCUMENTS)
        .ok_or(())?;
    let mut documents = Vec::with_capacity(rows.len());
    for row in rows {
        let language = match row.get("language").ok_or(())? {
            Value::Null => None,
            Value::String(value) => Some(value.clone()),
            _ => return Err(()),
        };
        let raw_attributes = row.get("attributes").and_then(Value::as_array).ok_or(())?;
        if raw_attributes.len() > MAX_SEARCH_ATTRIBUTE_ENTRIES_PER_DOCUMENT {
            return Err(());
        }
        let mut attributes = SearchAttributesInput::default();
        for entry in raw_attributes {
            let pair = entry.as_array().filter(|pair| pair.len() == 2).ok_or(())?;
            attributes.add_json(pair[0].as_str().ok_or(())?, &pair[1])?;
        }
        let aliases = row
            .get("aliases")
            .and_then(Value::as_array)
            .filter(|aliases| aliases.len() <= 10_000)
            .ok_or(())?
            .iter()
            .map(|alias| alias.as_str().map(str::to_owned).ok_or(()))
            .collect::<Result<Vec<_>, _>>()?;
        documents.push(SearchInputDocument {
            id: row.get("id").and_then(Value::as_str).ok_or(())?.to_owned(),
            kind: row
                .get("kind")
                .and_then(Value::as_str)
                .ok_or(())?
                .to_owned(),
            project_id: row
                .get("projectId")
                .and_then(Value::as_str)
                .ok_or(())?
                .to_owned(),
            language,
            attributes,
            definitions: match row.get("definitions") {
                None => String::new(),
                Some(value) => value.as_str().ok_or(())?.to_owned(),
            },
            fresh_file: match row.get("freshFile") {
                None => false,
                Some(value) => value.as_bool().ok_or(())?,
            },
            label: row
                .get("label")
                .and_then(Value::as_str)
                .ok_or(())?
                .to_owned(),
            identity: row
                .get("identity")
                .and_then(Value::as_str)
                .ok_or(())?
                .to_owned(),
            aliases,
        });
    }
    open_documents(owner_key.to_owned(), documents)
}

#[cfg(test)]
mod tests {
    use super::*;

    static SEARCH_TEST_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn streamed_search_exceeds_one_request_without_publishing_incomplete_documents() {
        let _guard = SEARCH_TEST_LOCK.lock().unwrap();
        let owner = "streamed-large-search";
        begin_transfer(&json!({"ownerKey":owner,"documentCount":2000})).unwrap();
        assert!(commit_transfer(&json!({"ownerKey":owner})).is_err());
        let query = json!({"ownerKey":owner,"rawQuery":"rust graph","projectId":null,"minimumTermMatches":1,"limit":8});
        assert_eq!(
            serde_json::from_slice::<Value>(&score(&query).unwrap()).unwrap()["ready"],
            false
        );
        let mut transferred = 0;
        for chunk in 0..20 {
            let documents: Vec<Value> = (0..100).map(|i| json!({
                "id":format!("module-{}",chunk*100+i),"kind":"module","projectId":"p","language":"rust",
                "attributes":[["description","graph ".repeat(1500)]],"label":"RustGraph","identity":"rust_graph","aliases":[]
            })).collect();
            let input =
                serde_json::to_vec(&json!({"ownerKey":owner,"documents":documents})).unwrap();
            transferred += input.len();
            append_transfer_json(&input).unwrap();
        }
        assert!(transferred > 16 * 1024 * 1024);
        assert!(append_transfer_json(br#"{"ownerKey":"foreign","documents":[]}"#).is_err());
        abort_transfer(&json!({"ownerKey":"foreign"})).unwrap();
        let opened: Value =
            serde_json::from_slice(&commit_transfer(&json!({"ownerKey":owner})).unwrap()).unwrap();
        assert_eq!(opened["documentCount"], 2000);
        let result: Value = serde_json::from_slice(&score(&query).unwrap()).unwrap();
        assert_eq!(result["totalMatches"], 2000);
        assert_eq!(result["positions"].as_array().unwrap().len(), 8);
        abort_transfer(&json!({"ownerKey":owner})).unwrap();
        begin_transfer(&json!({"ownerKey":"aborted-search","documentCount":1})).unwrap();
        abort_transfer(&json!({"ownerKey":"aborted-search"})).unwrap();
        assert!(commit_transfer(&json!({"ownerKey":"aborted-search"})).is_err());
        begin_transfer(&json!({"ownerKey":"empty-search","documentCount":0})).unwrap();
        commit_transfer(&json!({"ownerKey":"empty-search"})).unwrap();
        begin_transfer(&json!({"ownerKey":"large-document-count","documentCount":100_001}))
            .unwrap();
        abort_transfer(&json!({"ownerKey":"large-document-count"})).unwrap();
        assert!(begin_transfer(
            &json!({"ownerKey":"too-many-documents","documentCount":MAX_SEARCH_DOCUMENTS+1})
        )
        .is_err());
    }

    #[test]
    fn tokenizer_matches_camel_case_canonical_forms_and_unicode_contract() {
        assert_eq!(
            tokenize("CopilotClient"),
            vec!["copilotclient", "copilot", "client"]
        );
        assert_eq!(tokenize("C++ C#"), vec!["cplusplus", "csharp"]);
        assert_eq!(
            tokenize("authenticated configs events tests"),
            vec!["auth", "configuration", "event", "test"]
        );
        assert_eq!(tokenize("\u{6587}\u{4ef6}🎉 Project"), vec!["project"]);
        assert!(contains_generated_path_segment("src/generated/index.ts"));
        assert!(contains_generated_path_segment("third_party/lib.rs"));
        assert!(!contains_generated_path_segment("src/generator/index.ts"));
    }

    #[test]
    fn query_planner_owns_scope_language_and_compound_subject_rules() {
        let plan = plan_search_query(&json!({
            "rawQuery":"How does TypeScript and Rust handle session events?",
            "projectId":"workspai",
            "minimumTermMatches":null
        }))
        .unwrap();
        assert_eq!(
            plan.query,
            "how does typescript and rust handle session events?"
        );
        assert_eq!(
            plan.terms,
            [
                "typescript",
                "rust",
                "handle",
                "session",
                "event",
                "type",
                "script"
            ]
        );
        assert_eq!(plan.qualifiers, ["session", "event", "type", "script"]);
        assert_eq!(plan.languages, ["typescript", "rust"]);
        assert_eq!(plan.minimum_term_matches, 1);
        assert!(!plan.scope_only);

        let node = plan_search_query(&json!({
            "rawQuery":"Node.js workspace",
            "projectId":null,
            "minimumTermMatches":null
        }))
        .unwrap();
        assert_eq!(node.languages, ["javascript", "typescript"]);
        assert_eq!(node.qualifiers, ["workspace"]);

        let scope_only = plan_search_query(&json!({
            "rawQuery":"Acme/repo",
            "projectId":"Acme/repo",
            "minimumTermMatches":null
        }))
        .unwrap();
        assert!(scope_only.scope_only);
        assert!(scope_only.terms.is_empty());

        let clamped = plan_search_query(&json!({
            "rawQuery":"alpha beta gamma delta epsilon",
            "projectId":null,
            "minimumTermMatches":-4
        }))
        .unwrap();
        assert_eq!(clamped.minimum_term_matches, 1);
        let bounded = plan_search_query(&json!({
            "rawQuery":"alpha beta gamma delta epsilon",
            "projectId":null,
            "minimumTermMatches":99
        }))
        .unwrap();
        assert_eq!(bounded.minimum_term_matches, 2);
        assert!(plan_search_query(&json!({
            "rawQuery":"alpha",
            "projectId":null,
            "minimumTermMatches":"invalid"
        }))
        .is_err());
    }

    #[test]
    fn term_matcher_matches_exact_and_prefix_contract() {
        let token_text = vec![
            "telemetryschema".to_owned(),
            "schema".to_owned(),
            "generatedpath".to_owned(),
            "f\u{00f8}\u{00f6}bar".to_owned(),
        ];
        let token_lookup: HashMap<String, u32> = token_text
            .iter()
            .enumerate()
            .map(|(index, token)| (token.clone(), index as u32))
            .collect();
        let tokens = [0, 1, 2, 3];
        let terms = vec![
            "telemetry".to_owned(),
            "schema".to_owned(),
            "gener".to_owned(),
            "gen".to_owned(),
            "telemetryschema".to_owned(),
            "f\u{00f8}\u{00f6}".to_owned(),
            "missing".to_owned(),
            "schema".to_owned(),
        ];
        let matcher = SearchTermMatcher::new(&terms, &token_lookup);
        let mut flags = vec![0; terms.len()];
        matcher.mark_field(&tokens, &token_text, 0, 1, &mut flags);
        for (index, term) in terms.iter().enumerate() {
            assert_eq!(
                flags[index] != 0,
                contains_token(&tokens, term, &token_lookup, &token_text),
                "term={term}"
            );
        }
    }

    #[test]
    fn matched_token_count_preserves_unique_prefix_assignment_without_heap_sets() {
        let token_text = vec!["microservice".to_owned(), "microscope".to_owned()];
        let token_lookup: HashMap<String, u32> = token_text
            .iter()
            .enumerate()
            .map(|(index, token)| (token.clone(), index as u32))
            .collect();
        assert_eq!(
            matched_tokens(
                &[0, 1],
                &[
                    "micro".to_owned(),
                    "micro".to_owned(),
                    "microscop".to_owned()
                ],
                &token_lookup,
                &token_text,
            ),
            2
        );
    }

    #[test]
    fn bounded_search_selection_matches_full_order_and_preserves_ties() {
        let rows: Vec<SearchScoreRow<'static>> = (0..257)
            .map(|position| {
                let score = ((position * 17) % 23) as f64;
                let kind = ["file", "module", "package"][position % 3];
                let label = ["alpha", "beta", "gamma", "delta"][position % 4];
                (position, score, kind, label)
            })
            .collect();
        let mut expected = rows.clone();
        expected.sort_by(compare_search_score_rows);
        let expected_total = expected.len();
        expected.truncate(19);

        let mut selected = rows.clone();
        let total = order_search_results(&mut selected, 19, false);
        assert_eq!(total, expected_total);
        assert_eq!(selected, expected);

        let mut heap = BinaryHeap::with_capacity(19);
        for row in rows.iter().copied() {
            retain_top_search_result(&mut heap, row, 19);
        }
        assert_eq!(finish_top_search_results(heap), expected);
        let mut zero_limit = BinaryHeap::new();
        for row in rows.iter().copied() {
            retain_top_search_result(&mut zero_limit, row, 0);
        }
        assert!(zero_limit.is_empty());

        // Broad-intent selection needs the complete ordered candidate list to
        // preserve its kind/label diversity pass, so it must not truncate here.
        let mut broad = rows.clone();
        let broad_total = order_search_results(&mut broad, 19, true);
        assert_eq!(broad_total, expected_total);
        assert_eq!(broad, {
            let mut full = rows;
            full.sort_by(compare_search_score_rows);
            full
        });
    }

    #[test]
    fn attribute_text_matches_javascript_string_and_insertion_order() {
        let attributes = SearchAttributesInput::from_entries(vec![
            ("first".to_owned(), json!("Rust")),
            (
                "nested".to_owned(),
                json!(["Graph", null, {"ignored": true}]),
            ),
            ("last".to_owned(), json!(false)),
        ])
        .unwrap();
        assert_eq!(
            search_haystack(
                "id",
                "module",
                "Label",
                "project",
                "identity",
                &["alias".to_owned()],
                &attributes,
            ),
            "id module label project identity alias rust graph  [object object] false"
        );
        assert_eq!(
            lowercase_utf8_len("\u{0130}🎉"),
            Some("\u{0130}🎉".to_lowercase().len())
        );
    }

    #[test]
    fn language_names_in_tasks_require_explicit_language_intent() {
        let plan = |query: &str| {
            plan_search_query(&json!({"rawQuery":query,"matchFileSymbols":true,"projectId":"app"}))
                .unwrap()
                .languages
        };
        assert!(plan("go straight to the service picker").is_empty());
        assert_eq!(plan("check the router in Go"), ["go"]);
        assert_eq!(plan("open request.go"), ["go"]);
    }

    #[test]
    fn scoped_definition_search_requires_two_concepts_and_fresh_local_evidence() {
        let _guard = SEARCH_TEST_LOCK.lock().unwrap();
        let key = "task-definitions";
        let file = |id: &str, project: &str, fresh: bool| {
            json!({"id":id,"kind":"file","projectId":project,
            "language":null,"attributes":[],"label":"entry","identity":"entry","aliases":[],
            "definitions":"calculateSubtotal computeDiscount","freshFile":fresh})
        };
        let input = json!({"ownerKey":key,"documents":[file("first","p",true),file("second","p",false),file("third","q",true)]});
        open_json(input.to_string().as_bytes()).unwrap();
        let positions = |query: &str, enabled: bool| {
            let response = score(&json!({"ownerKey":key,"rawQuery":query,"projectId":"p",
                "matchFileSymbols":enabled,"limit":8}))
            .unwrap();
            serde_json::from_slice::<Value>(&response).unwrap()["positions"].clone()
        };
        assert_eq!(positions("subtotal discount", true), json!([0]));
        assert_eq!(positions("subtotal", true), json!([]));
        assert_eq!(positions("subtotal discount", false), json!([]));
    }

    #[test]
    fn search_session_is_bounded_and_rejects_stale_owner_keys() {
        let _guard = SEARCH_TEST_LOCK.lock().unwrap();
        let request = json!({"ownerKey":"graph-a","documents":[{"id":"module-a","kind":"module","projectId":"p","language":"rust","attributes":[],"label":"RustGraph","identity":"rust_graph","aliases":["GraphEngine"]}]});
        let opened: Value = serde_json::from_slice(&open(&request).unwrap()).unwrap();
        assert_eq!(opened["ready"], true);
        let stale: Value = serde_json::from_slice(
            &score(&json!({"ownerKey":"graph-b","rawQuery":"rust","projectId":null,"minimumTermMatches":null,"limit":8}))
                .unwrap(),
        )
        .unwrap();
        assert_eq!(stale["ready"], false);
        let result: Value = serde_json::from_slice(
            &score(&json!({"ownerKey":"graph-a","rawQuery":"rust graph","projectId":null,"minimumTermMatches":1,"limit":8})).unwrap(),
        ).unwrap();
        assert_eq!(result["ready"], true);
        assert_eq!(result["totalMatches"], 1);
        assert_eq!(result["positions"], json!([0]));
    }

    #[test]
    fn resident_search_indexes_are_shared_with_bounded_lru_eviction() {
        let _guard = SEARCH_TEST_LOCK.lock().unwrap();
        for index in 0..MAX_RESIDENT_SEARCH_INDEXES {
            let owner = format!("multi-{index}");
            let request = json!({"ownerKey":owner,"documents":[{"id":"module","kind":"module","projectId":"p","language":null,"attributes":[],"label":"Rust graph","identity":"rust graph","aliases":[]}]});
            let opened: Value = serde_json::from_slice(&open(&request).unwrap()).unwrap();
            assert_eq!(opened["ready"], true);
        }

        let score_owner = |owner: &str| {
            let request = json!({"ownerKey":owner,"rawQuery":"rust","projectId":null,"minimumTermMatches":null,"limit":8});
            serde_json::from_slice::<Value>(&score(&request).unwrap()).unwrap()
        };
        assert_eq!(score_owner("multi-0")["ready"], true); // refresh least-recently-used

        let request = json!({"ownerKey":"multi-new","documents":[{"id":"module","kind":"module","projectId":"p","language":null,"attributes":[],"label":"Rust graph","identity":"rust graph","aliases":[]}]});
        let opened: Value = serde_json::from_slice(&open(&request).unwrap()).unwrap();
        assert_eq!(opened["ready"], true);

        assert_eq!(score_owner("multi-0")["ready"], true);
        assert_eq!(score_owner("multi-1")["ready"], false);
        assert_eq!(score_owner("multi-new")["ready"], true);
    }

    #[test]
    fn typed_json_open_preserves_ordered_attributes_and_score_contract() {
        let _guard = SEARCH_TEST_LOCK.lock().unwrap();
        let request = br#"{"operation":"workspace-search-index-open","ownerKey":"typed","documents":[{"id":"rust-graph","kind":"module","projectId":"p","language":"rust","attributes":[["description","Rust workspace graph"],["generated",false]],"label":"RustGraph","identity":"module/rust-graph","aliases":["GraphEngine"]}]}"#;
        let opened: Value = serde_json::from_slice(&open_json(request).unwrap()).unwrap();
        assert_eq!(opened["ready"], true);
        let result: Value = serde_json::from_slice(
            &score(&json!({"ownerKey":"typed","rawQuery":"rust graph","projectId":null,"minimumTermMatches":1,"limit":8})).unwrap(),
        ).unwrap();
        assert_eq!(result["ready"], true);
        assert_eq!(result["positions"], json!([0]));
    }

    #[test]
    fn typed_attribute_decoder_folds_js_text_and_first_semantic_value() {
        let request = br#"{"ownerKey":"attrs","documents":[{"id":"x","kind":"module","projectId":"p","language":null,"attributes":[["generated","wrong"],["generated",true],["description","Rust graph"],["labels",["Typed",null,{"ignored":true}]],["fileCount",0.000001]],"label":"x","identity":"x","aliases":[]}]}"#;
        let opened: SearchOpenInput = serde_json::from_slice(request).unwrap();
        let attributes = &opened.documents[0].attributes;
        assert_eq!(
            attributes.text,
            " wrong true Rust graph Typed  [object Object] 0.000001"
        );
        assert_eq!(attributes.generated, None);
        assert_eq!(attributes.file_count, Some(0.000001));
        assert_eq!(attributes.value_count, 7);
    }

    #[test]
    fn search_open_rejects_oversized_sequences_during_decode_and_value_projection() {
        let too_many_aliases = format!(
            "[{}]",
            std::iter::repeat_n("\"a\"", 10_001)
                .collect::<Vec<_>>()
                .join(",")
        );
        let alias_request = format!(
            "{{\"operation\":\"workspace-search-index-open\",\"ownerKey\":\"too-many-aliases\",\"documents\":[{{\"id\":\"x\",\"kind\":\"module\",\"projectId\":\"p\",\"language\":null,\"attributes\":[],\"label\":\"x\",\"identity\":\"x\",\"aliases\":{too_many_aliases}}}]}}"
        );
        assert!(open_json(alias_request.as_bytes()).is_err());

        let too_many_values = format!(
            "[{}]",
            std::iter::repeat_n("null", MAX_SEARCH_ARRAY_VALUES + 1)
                .collect::<Vec<_>>()
                .join(",")
        );
        let array_request = format!(
            "{{\"operation\":\"workspace-search-index-open\",\"ownerKey\":\"too-many-values\",\"documents\":[{{\"id\":\"x\",\"kind\":\"module\",\"projectId\":\"p\",\"language\":null,\"attributes\":[[\"labels\",{too_many_values}]],\"label\":\"x\",\"identity\":\"x\",\"aliases\":[]}}]}}"
        );
        assert!(open_json(array_request.as_bytes()).is_err());

        let value_request = json!({"ownerKey":"too-many-value-rows","documents":[{
            "id":"x","kind":"module","projectId":"p","language":null,
            "attributes":[["labels",vec![Value::Null; MAX_SEARCH_ARRAY_VALUES + 1]]],
            "label":"x","identity":"x","aliases":[]
        }]});
        assert!(open(&value_request).is_err());
    }

    #[test]
    fn language_affinity_is_project_scoped_and_rust_owned() {
        let _guard = SEARCH_TEST_LOCK.lock().unwrap();
        let request = json!({"ownerKey":"affinity","documents":[
            {"id":"module-p","kind":"module","projectId":"p","language":null,"attributes":[],"label":"Payment ledger","identity":"module/payment-ledger","aliases":[]},
            {"id":"rust-p","kind":"file","projectId":"p","language":"rust","attributes":[],"label":"payment_ledger.rs","identity":"file/payment-ledger","aliases":[]},
            {"id":"rust-q","kind":"file","projectId":"q","language":"rust","attributes":[],"label":"payment_ledger.rs","identity":"file/payment-ledger-other","aliases":[]},
            {"id":"python-p","kind":"file","projectId":"p","language":"python","attributes":[],"label":"payment_ledger.py","identity":"file/payment-ledger-python","aliases":[]}
        ]});
        open(&request).unwrap();
        let result: Value = serde_json::from_slice(
            &score(&json!({"ownerKey":"affinity","rawQuery":"payment ledger rust","projectId":null,"minimumTermMatches":2,"limit":8})).unwrap(),
        ).unwrap();
        assert_eq!(result["totalMatches"], 3);
        assert_eq!(result["positions"][0], 0);
    }

    #[test]
    fn source_budget_rejects_before_index_publication() {
        let _guard = SEARCH_TEST_LOCK.lock().unwrap();
        let request = json!({"ownerKey":"large","documents":[{"id":"large","kind":"module","projectId":"p","language":null,"attributes":[["overflow","x".repeat(MAX_SEARCH_SOURCE_BYTES + 1)]],"label":"large","identity":"large","aliases":[]}]});
        assert!(open(&request).is_err());
        let stale: Value = serde_json::from_slice(
            &score(&json!({"ownerKey":"large","rawQuery":"x","projectId":null,"minimumTermMatches":1,"limit":8})).unwrap(),
        )
        .unwrap();
        assert_eq!(stale["ready"], false);
    }
}
