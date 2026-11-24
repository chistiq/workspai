//! Workspace dependency algorithms. Input adjacency order is the CLI contract order.
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};

/// Shared bounded shortest path over host-ordered edges. Retain one predecessor
/// per visited vertex and reconstruct only the selected path, never all paths.
pub fn shortest_path(request: &Value) -> Result<Vec<u8>, ()> {
    let integer = |v: &Value| v.as_u64().and_then(|n| usize::try_from(n).ok()).ok_or(());
    let rows = request
        .get("adjacency")
        .and_then(Value::as_array)
        .ok_or(())?;
    let allowed = request.get("allowed").and_then(Value::as_array).ok_or(())?;
    let source = integer(request.get("source").ok_or(())?)?;
    let target = integer(request.get("target").ok_or(())?)?;
    let hop_count = integer(request.get("hopCount").ok_or(())?)?;
    if rows.len() > 100_000
        || allowed.len() != rows.len()
        || source >= rows.len()
        || target >= rows.len()
        || hop_count > 1_000_000
        || allowed.iter().any(|v| !v.is_boolean())
    {
        return Err(());
    }
    let mut edge_count = 0usize;
    for row in rows {
        let row = row.as_array().ok_or(())?;
        edge_count = edge_count.checked_add(row.len()).ok_or(())?;
        if edge_count > 1_000_000 {
            return Err(());
        }
        for edge in row {
            let pair = edge.as_array().filter(|e| e.len() == 2).ok_or(())?;
            if integer(&pair[0])? >= rows.len() || integer(&pair[1])? >= hop_count {
                return Err(());
            }
        }
    }
    if allowed[source] != Value::Bool(true) || allowed[target] != Value::Bool(true) {
        return serde_json::to_vec(&json!({"found":false,"hops":[]})).map_err(|_| ());
    }
    let mut previous = vec![None; rows.len()];
    let mut queue = VecDeque::from([source]);
    let mut visited = vec![false; rows.len()];
    visited[source] = true;
    while let Some(current) = queue.pop_front() {
        if visited[target] {
            break;
        }
        for pair in rows[current].as_array().ok_or(())? {
            let pair = pair.as_array().ok_or(())?;
            let next = integer(&pair[0])?;
            if visited[next] || allowed[next] != Value::Bool(true) {
                continue;
            }
            visited[next] = true;
            previous[next] = Some((current, integer(&pair[1])?));
            queue.push_back(next);
        }
    }
    let mut hops = Vec::new();
    if visited[target] {
        let mut at = target;
        while at != source {
            let (prior, hop) = previous[at].ok_or(())?;
            hops.push(hop);
            at = prior;
        }
        hops.reverse();
    }
    serde_json::to_vec(&json!({"found":visited[target],"hops":hops})).map_err(|_| ())
}

fn search_normalize(value: &str) -> String {
    value.trim().to_lowercase()
}

fn search_replace_language_names(value: &str) -> String {
    let chars: Vec<char> = value.chars().collect();
    let mut output = String::with_capacity(value.len());
    let mut index = 0usize;
    while index < chars.len() {
        let current = chars[index];
        let boundary =
            index == 0 || !(chars[index - 1].is_ascii_alphanumeric() || chars[index - 1] == '_');
        if boundary
            && current == 'c'
            && chars.get(index + 1) == Some(&'+')
            && chars.get(index + 2) == Some(&'+')
        {
            output.push_str(" cplusplus ");
            index += 3;
        } else if boundary && current == 'c' && chars.get(index + 1) == Some(&'#') {
            output.push_str(" csharp ");
            index += 2;
        } else {
            output.push(current);
            index += 1;
        }
    }
    output
}

fn search_tokens_one(value: &str) -> Vec<String> {
    let normalized = search_normalize(value);
    let replaced = search_replace_language_names(&normalized);
    replaced
        .split(|character: char| !character.is_ascii_alphanumeric())
        .filter(|term| term.len() > 1 || *term == "c" || *term == "r")
        .map(|term| match term {
            "authenticate" | "authenticated" | "authentication" | "authorization"
            | "authorizing" => "auth".to_owned(),
            "built" => "build".to_owned(),
            "config" | "configs" => "configuration".to_owned(),
            "dependencies" => "dependency".to_owned(),
            "connected" | "connecting" | "connection" | "connections" => "connect".to_owned(),
            "diagnostics" => "diagnostic".to_owned(),
            "defined" | "definition" | "definitions" => "define".to_owned(),
            "events" => "event".to_owned(),
            "handled" | "handling" => "handle".to_owned(),
            "implemented" | "implementing" | "implements" => "implement".to_owned(),
            "implementations" => "implementation".to_owned(),
            "reliable" => "reliability".to_owned(),
            "tested" | "testing" | "tests" => "test".to_owned(),
            "tools" => "tool".to_owned(),
            "verification" | "verified" | "verifies" | "verifying" => "verify".to_owned(),
            other => other.to_owned(),
        })
        .collect()
}

fn search_tokens(value: &str) -> Vec<String> {
    let mut result = Vec::new();
    let mut seen = HashSet::new();
    for token in search_tokens_one(value) {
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
    for token in search_tokens_one(&camel) {
        if seen.insert(token.clone()) {
            result.push(token);
        }
    }
    result
}

/// Rust owns tokenization, matching and IDF scoring. The host transports only
/// source strings and binds returned ordinals to its object references.
#[cfg(test)]
pub fn search_score(request: &Value) -> Result<Vec<u8>, ()> {
    struct Document {
        label: String,
        identity: String,
        aliases: Vec<String>,
        haystack: String,
        label_tokens: Vec<String>,
        identity_tokens: Vec<String>,
        alias_tokens: Vec<String>,
        all_tokens: Vec<String>,
    }
    fn strings(values: &[Value]) -> Result<Vec<String>, ()> {
        if values.len() > 100_000 {
            return Err(());
        }
        values
            .iter()
            .map(|value| value.as_str().map(search_normalize).ok_or(()))
            .collect()
    }
    fn contains(tokens: &[String], term: &str) -> bool {
        tokens
            .iter()
            .any(|token| token == term || (term.len() >= 5 && token.starts_with(term)))
    }
    fn matched(all: &[String], terms: &[String]) -> usize {
        let mut used = HashSet::new();
        for term in terms {
            let exact = all.iter().find(|token| *token == term);
            let prefix = if exact.is_none() && term.len() >= 3 {
                all.iter().find(|token| {
                    term.len() >= 5 && token.starts_with(term) && !used.contains(token.as_str())
                })
            } else {
                None
            };
            if let Some(token) = exact.or(prefix) {
                used.insert(token.as_str());
            }
        }
        used.len()
    }
    let rows = request
        .get("documents")
        .and_then(Value::as_array)
        .ok_or(())?;
    let term_values = request.get("terms").and_then(Value::as_array).ok_or(())?;
    let qualifier_values = request
        .get("qualifiers")
        .and_then(Value::as_array)
        .ok_or(())?;
    let query = request.get("query").and_then(Value::as_str).ok_or(())?;
    if rows.len() > 100_000
        || term_values.len() > 256
        || qualifier_values.len() > term_values.len()
        || rows.len().checked_mul(term_values.len().max(1)).ok_or(())? > 10_000_000
    {
        return Err(());
    }
    let terms = strings(term_values)?;
    let qualifiers = strings(qualifier_values)?;
    // Validate the complete source-text budget before reserving the owned
    // document index or tokenizing any row.
    let mut source_text_bytes = 0usize;
    for row in rows {
        let label = row.get("label").and_then(Value::as_str).ok_or(())?;
        let identity = row.get("identity").and_then(Value::as_str).ok_or(())?;
        let haystack = row.get("haystack").and_then(Value::as_str).ok_or(())?;
        let aliases = row.get("aliases").and_then(Value::as_array).ok_or(())?;
        if aliases.len() > 10_000 {
            return Err(());
        }
        source_text_bytes = source_text_bytes
            .checked_add(label.len())
            .and_then(|size| size.checked_add(identity.len()))
            .and_then(|size| size.checked_add(haystack.len()))
            .ok_or(())?;
        for alias in aliases {
            source_text_bytes = source_text_bytes
                .checked_add(alias.as_str().ok_or(())?.len())
                .ok_or(())?;
        }
        if source_text_bytes > 14 * 1024 * 1024 {
            return Err(());
        }
    }
    let mut documents = Vec::with_capacity(rows.len());
    let mut token_references = 0usize;
    for row in rows {
        let label_source = row.get("label").and_then(Value::as_str).ok_or(())?;
        let identity_source = row.get("identity").and_then(Value::as_str).ok_or(())?;
        let alias_values = row.get("aliases").and_then(Value::as_array).ok_or(())?;
        let alias_sources: Vec<&str> = alias_values
            .iter()
            .map(|alias| alias.as_str().ok_or(()))
            .collect::<Result<_, _>>()?;
        let haystack = row
            .get("haystack")
            .and_then(Value::as_str)
            .ok_or(())?
            .to_owned();
        let label_tokens = search_tokens(label_source);
        let identity_tokens = search_tokens(identity_source);
        let mut alias_tokens = Vec::new();
        let mut alias_seen = HashSet::new();
        for token in alias_sources.iter().flat_map(|alias| search_tokens(alias)) {
            if alias_seen.insert(token.clone()) {
                alias_tokens.push(token);
            }
        }
        let mut all_tokens = Vec::new();
        let mut all_seen = HashSet::new();
        for token in search_tokens(&haystack)
            .into_iter()
            .chain(label_tokens.iter().cloned())
            .chain(identity_tokens.iter().cloned())
            .chain(alias_tokens.iter().cloned())
        {
            if all_seen.insert(token.clone()) {
                all_tokens.push(token);
            }
        }
        token_references = token_references
            .checked_add(label_tokens.len())
            .and_then(|count| count.checked_add(identity_tokens.len()))
            .and_then(|count| count.checked_add(alias_tokens.len()))
            .and_then(|count| count.checked_add(all_tokens.len()))
            .ok_or(())?;
        if token_references > 5_000_000 {
            return Err(());
        }
        documents.push(Document {
            label: search_normalize(label_source),
            identity: search_normalize(identity_source),
            aliases: alias_sources
                .iter()
                .map(|value| search_normalize(value))
                .collect(),
            haystack,
            label_tokens,
            identity_tokens,
            alias_tokens,
            all_tokens,
        });
    }
    if token_references.checked_mul(terms.len().max(1)).ok_or(())? > 50_000_000 {
        return Err(());
    }
    let weights: Vec<f64> = terms
        .iter()
        .map(|term| {
            let frequency = documents
                .iter()
                .filter(|doc| {
                    contains(&doc.label_tokens, term)
                        || contains(&doc.identity_tokens, term)
                        || contains(&doc.alias_tokens, term)
                        || contains(&doc.all_tokens, term)
                })
                .count();
            ((documents.len() + 1) as f64 / (frequency + 1) as f64).ln() + 1.0
        })
        .collect();
    let mut result = Vec::with_capacity(documents.len());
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
        for (index, term) in terms.iter().enumerate() {
            let label = contains(&doc.label_tokens, term);
            let identity = contains(&doc.identity_tokens, term);
            let alias = contains(&doc.alias_tokens, term);
            let any = label || identity || alias || contains(&doc.all_tokens, term);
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
        let qualifier_matches = matched(&doc.all_tokens, &qualifiers);
        let mut identity_tokens = Vec::new();
        let mut seen = HashSet::new();
        for token in doc
            .label_tokens
            .iter()
            .chain(&doc.identity_tokens)
            .chain(&doc.alias_tokens)
        {
            if seen.insert(token.as_str()) {
                identity_tokens.push(token.clone());
            }
        }
        result.push(json!([
            position,
            score,
            matched(&doc.all_tokens, &terms),
            qualifier_matches,
            matched(&identity_tokens, &qualifiers)
        ]));
    }
    serde_json::to_vec(&json!({"rows":result})).map_err(|_| ())
}

pub fn traverse(request: &Value) -> Result<Vec<u8>, ()> {
    let origins: Vec<String> =
        serde_json::from_value(request.get("origins").ok_or(())?.clone()).map_err(|_| ())?;
    let adjacency: HashMap<String, Vec<String>> =
        serde_json::from_value(request.get("adjacency").ok_or(())?.clone()).map_err(|_| ())?;
    let kinds: HashMap<String, Vec<String>> =
        serde_json::from_value(request.get("kinds").cloned().unwrap_or(json!({})))
            .map_err(|_| ())?;
    if origins.len() > 100_000
        || adjacency.len() > 100_000
        || adjacency.values().map(Vec::len).sum::<usize>() > 500_000
    {
        return Err(());
    }
    let max_depth = request
        .get("maxDepth")
        .and_then(Value::as_f64)
        .unwrap_or(f64::INFINITY);
    let dependents = request.get("direction").and_then(Value::as_str) != Some("dependencies");
    let closure_only = request
        .get("closureOnly")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let mut seen = HashSet::new();
    let mut rows = Vec::new();
    let mut queue = VecDeque::new();
    for id in origins {
        if seen.insert(id.clone()) {
            queue.push_back((
                id.clone(),
                0usize,
                if closure_only { Vec::new() } else { vec![id] },
                None::<String>,
            ));
        }
    }
    let mut path_items = seen.len();
    while let Some((id, depth, path, via)) = queue.pop_front() {
        if (depth as f64) < max_depth {
            for next in adjacency.get(&id).into_iter().flatten() {
                if !seen.insert(next.clone()) {
                    continue;
                }
                let key = if dependents {
                    format!("{next}\0{id}")
                } else {
                    format!("{id}\0{next}")
                };
                let via = kinds.get(&key).and_then(|values| values.first()).cloned();
                path_items = path_items
                    .checked_add(if closure_only { 0 } else { path.len() + 1 })
                    .ok_or(())?;
                if path_items > 1_000_000 {
                    return Err(());
                }
                let mut next_path = path.clone();
                if !closure_only {
                    next_path.push(next.clone());
                }
                queue.push_back((next.clone(), depth + 1, next_path, via));
            }
        }
        rows.push(json!({"id":id,"distance":depth,"path":path,"via":via}));
    }
    let output = serde_json::to_vec(&rows).map_err(|_| ())?;
    if output.len() > 24 * 1024 * 1024 {
        return Err(());
    }
    Ok(output)
}

pub fn centrality(request: &Value) -> Result<Vec<u8>, ()> {
    let nodes: Vec<String> =
        serde_json::from_value(request.get("nodes").ok_or(())?.clone()).map_err(|_| ())?;
    let forward: HashMap<String, Vec<String>> =
        serde_json::from_value(request.get("forward").ok_or(())?.clone()).map_err(|_| ())?;
    let reverse: HashMap<String, Vec<String>> =
        serde_json::from_value(request.get("reverse").ok_or(())?.clone()).map_err(|_| ())?;
    let edges = forward.values().map(Vec::len).sum::<usize>();
    if nodes.len() > 10_000
        || nodes
            .len()
            .saturating_mul(nodes.len().saturating_add(edges))
            > 50_000_000
        || nodes.iter().collect::<HashSet<_>>().len() != nodes.len()
    {
        return Err(());
    }
    let mut scores: HashMap<String, f64> = nodes.iter().map(|id| (id.clone(), 0.0)).collect();
    for source in &nodes {
        let mut stack = Vec::new();
        let mut predecessors: HashMap<String, Vec<String>> = HashMap::new();
        let mut sigma: HashMap<String, f64> = HashMap::new();
        let mut distance: HashMap<String, usize> = HashMap::new();
        sigma.insert(source.clone(), 1.0);
        distance.insert(source.clone(), 0);
        let mut queue = VecDeque::from([source.clone()]);
        while let Some(v) = queue.pop_front() {
            stack.push(v.clone());
            let next_distance = distance[&v] + 1;
            for w in forward.get(&v).into_iter().flatten() {
                if !distance.contains_key(w) {
                    distance.insert(w.clone(), next_distance);
                    queue.push_back(w.clone());
                }
                if distance[w] == next_distance {
                    let paths = sigma.get(&v).copied().unwrap_or(0.0);
                    *sigma.entry(w.clone()).or_default() += paths;
                    predecessors.entry(w.clone()).or_default().push(v.clone());
                }
            }
        }
        let mut delta: HashMap<String, f64> = HashMap::new();
        while let Some(w) = stack.pop() {
            for v in predecessors.get(&w).into_iter().flatten() {
                let contribution = sigma.get(v).copied().unwrap_or(0.0) / sigma[&w]
                    * (1.0 + delta.get(&w).copied().unwrap_or(0.0));
                *delta.entry(v.clone()).or_default() += contribution;
            }
            if &w != source {
                *scores.entry(w.clone()).or_default() += delta.get(&w).copied().unwrap_or(0.0);
            }
        }
    }
    let threshold = 2.max(nodes.len().saturating_sub(1).div_ceil(2));
    let mut rows = Vec::new();
    let mut hotspots = Vec::new();
    for (order, id) in nodes.iter().enumerate() {
        let mut visited = HashSet::from([id.clone()]);
        let mut queue = VecDeque::from([id.clone()]);
        while let Some(v) = queue.pop_front() {
            for next in reverse.get(&v).into_iter().flatten() {
                if visited.insert(next.clone()) {
                    queue.push_back(next.clone());
                }
            }
        }
        let reach = visited.len() - 1;
        let score = (scores[id] * 1000.0).round() / 1000.0;
        if !score.is_finite() {
            return Err(());
        }
        let hotspot = reach >= threshold;
        rows.push(json!({"id":id,"fanIn":reverse.get(id).map_or(0,Vec::len),"fanOut":forward.get(id).map_or(0,Vec::len),"reach":reach,"betweenness":score,"isHotspot":hotspot}));
        if hotspot {
            hotspots.push((id.clone(), reach, score, order));
        }
    }
    hotspots.sort_by(|a, b| {
        b.1.cmp(&a.1)
            .then_with(|| b.2.total_cmp(&a.2))
            .then_with(|| a.3.cmp(&b.3))
    });
    serde_json::to_vec(
        &json!({"rows":rows,"hotspots":hotspots.into_iter().map(|r|r.0).collect::<Vec<_>>()}),
    )
    .map_err(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shortest_path_preserves_order_scope_and_cycles() {
        let mut request = json!({"adjacency":[[[2,0],[1,1]],[[3,2]],[[3,3]],[[0,4]]],"allowed":[true,true,true,true],"source":0,"target":3,"hopCount":5});
        let decode =
            |r: &Value| serde_json::from_slice::<Value>(&shortest_path(r).unwrap()).unwrap();
        assert_eq!(decode(&request), json!({"found":true,"hops":[0,3]}));
        request["allowed"][2] = json!(false);
        assert_eq!(decode(&request), json!({"found":true,"hops":[1,2]}));
        request["allowed"][1] = json!(false);
        assert_eq!(decode(&request), json!({"found":false,"hops":[]}));
        request["target"] = json!(0);
        assert_eq!(decode(&request), json!({"found":true,"hops":[]}));
        request["allowed"][0] = json!(false);
        assert_eq!(decode(&request), json!({"found":false,"hops":[]}));
    }

    #[test]
    fn shortest_path_long_chain_has_linear_predecessor_state() {
        let rows: Vec<Value> = (0..50_000)
            .map(|i| {
                if i < 49_999 {
                    json!([[i + 1, i]])
                } else {
                    json!([])
                }
            })
            .collect();
        let request = json!({"adjacency":rows,"allowed":vec![true;50_000],"source":0,"target":49_999,"hopCount":49_999});
        let result: Value = serde_json::from_slice(&shortest_path(&request).unwrap()).unwrap();
        assert_eq!(result["found"], json!(true));
        assert_eq!(result["hops"].as_array().unwrap().len(), 49_999);
    }

    #[test]
    fn shortest_path_validates_every_edge_before_traversing() {
        let request = json!({"adjacency":[[[1,0]],[]],"allowed":[true,true],"source":0,"target":1,"hopCount":1});
        for (key, value) in [
            ("source", json!(-1)),
            ("target", json!(0.5)),
            ("hopCount", json!(0)),
            ("allowed", json!([true])),
            ("adjacency", json!([[[2, 0]], []])),
            ("adjacency", json!([[[1, 0.5]], []])),
            ("adjacency", json!([[[1, 0]], [[99, 0]]])),
        ] {
            let mut malformed = request.clone();
            malformed[key] = value;
            assert!(shortest_path(&malformed).is_err());
        }
    }

    #[test]
    fn search_score_returns_bound_ordinals_and_distinct_query_matches() {
        let request = json!({
            "query":"rust graph", "terms":["rust","graph"], "qualifiers":["graph"],
            "documents":[
                {"label":"Rust Graph","identity":"rust_graph","aliases":[],"haystack":"rust graph wrapper","labelTokens":[0,1],"identityTokens":[0,1],"aliasTokens":[],"allTokens":[0,1,2]},
                {"label":"wrapper","identity":"wrapper","aliases":[],"haystack":"wrapper"}
            ]
        });
        let result: Value = serde_json::from_slice(&search_score(&request).unwrap()).unwrap();
        assert_eq!(result["rows"][0][0], 0);
        assert_eq!(result["rows"][0][2], 2);
        assert_eq!(result["rows"][0][3], 1);
        assert_eq!(result["rows"][0][4], 1);
        assert_eq!(result["rows"][1][2], 0);
    }

    #[test]
    fn search_score_rejects_malformed_rows_and_excessive_work() {
        let mut request = json!({"query":"x","terms":["x"],"qualifiers":[],
            "documents":[{"label":"x","identity":"x","aliases":[],"haystack":"x"}]});
        request["documents"][0]["aliases"] = json!("not-an-array");
        assert!(search_score(&request).is_err());
        request["documents"][0]["aliases"] = json!([]);
        request["terms"] = json!(vec!["x"; 257]);
        assert!(search_score(&request).is_err());
    }

    #[test]
    fn search_tokenizer_preserves_camel_case_canonical_forms_and_unicode_contract() {
        assert_eq!(
            search_tokens("CopilotClient"),
            vec!["copilotclient", "copilot", "client"]
        );
        assert_eq!(search_tokens("C++ C#"), vec!["cplusplus", "csharp"]);
        assert_eq!(
            search_tokens("authenticated configs events tests"),
            vec!["auth", "configuration", "event", "test"]
        );
        assert_eq!(search_tokens("\u{6587}\u{4ef6}🎉 Project"), vec!["project"]);
    }

    #[test]
    fn search_score_rejects_source_text_over_budget_before_indexing() {
        let request = json!({
            "query":"large", "terms":["large"], "qualifiers":[],
            "documents":[{"label":"large","identity":"large","aliases":[],"haystack":"x".repeat(14 * 1024 * 1024 + 1)}]
        });
        assert!(search_score(&request).is_err());
    }
    #[test]
    fn closure_does_not_materialize_quadratic_paths() {
        let adjacency: HashMap<String, Vec<String>> = (0..5000)
            .map(|i| (i.to_string(), vec![(i + 1).to_string()]))
            .collect();
        let bytes =
            traverse(&json!({"origins":["0"],"adjacency":adjacency,"closureOnly":true})).unwrap();
        let rows: Vec<Value> = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(rows.len(), 5001);
        assert!(rows.iter().all(|row| row["path"] == json!([])));
        assert_eq!(rows.last().unwrap()["distance"], 5000);
    }
    #[test]
    fn traversal_preserves_order_depth_and_edge_kind_with_cycles() {
        let input = json!({"origins":["root","root"],"adjacency":{"root":["b","a"],"a":["root"],"b":["leaf"]},"kinds":{"b\u{0000}root":["code-import"]},"maxDepth":1});
        let rows: Value = serde_json::from_slice(&traverse(&input).unwrap()).unwrap();
        assert_eq!(rows.as_array().unwrap().len(), 3);
        assert_eq!(rows[1]["path"], json!(["root", "b"]));
        assert_eq!(rows[1]["via"], "code-import");
        assert_eq!(rows[2]["id"], "a");
    }
    #[test]
    fn directed_chain_and_cycle() {
        let result: Value = serde_json::from_slice(&centrality(&json!({"nodes":["a","b","c"],"forward":{"a":["b"],"b":["c"]},"reverse":{"b":["a"],"c":["b"]}})).unwrap()).unwrap();
        assert_eq!(result["rows"][1]["betweenness"], 1.0);
        assert_eq!(result["rows"][2]["reach"], 2);
        assert_eq!(result["hotspots"], json!(["c"]));
        assert!(centrality(&json!({"nodes":["a","a"],"forward":{},"reverse":{}})).is_err());
    }
}
