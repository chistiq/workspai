use std::env;
use std::process::Command;

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    let rustc = env::var("RUSTC").unwrap_or_else(|_| "rustc".to_string());
    let version = Command::new(rustc)
        .arg("-vV")
        .output()
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| String::from_utf8(output.stdout).ok())
        .and_then(|output| {
            output
                .lines()
                .find_map(|line| line.strip_prefix("rustc ").map(str::to_owned))
        })
        .unwrap_or_else(|| "unknown".to_string());
    let target = env::var("TARGET").unwrap_or_else(|_| "unknown".to_string());
    let source_digest = env::var("WORKSPAI_GRAPH_NATIVE_SOURCE_DIGEST").unwrap_or_default();
    println!("cargo:rerun-if-env-changed=WORKSPAI_GRAPH_NATIVE_SOURCE_DIGEST");
    println!("cargo:rustc-env=WORKSPAI_GRAPH_BUILD_RUSTC={version}");
    println!("cargo:rustc-env=WORKSPAI_GRAPH_BUILD_TARGET={target}");
    println!("cargo:rustc-env=WORKSPAI_GRAPH_NATIVE_SOURCE_DIGEST={source_digest}");
}
