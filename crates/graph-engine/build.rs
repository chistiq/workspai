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
    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let target_env = env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();
    let source_digest = env::var("WORKSPAI_GRAPH_NATIVE_SOURCE_DIGEST").unwrap_or_default();
    println!("cargo:rerun-if-env-changed=WORKSPAI_GRAPH_NATIVE_SOURCE_DIGEST");
    println!("cargo:rustc-env=WORKSPAI_GRAPH_BUILD_RUSTC={version}");
    println!("cargo:rustc-env=WORKSPAI_GRAPH_BUILD_TARGET={target}");
    println!("cargo:rustc-env=WORKSPAI_GRAPH_NATIVE_SOURCE_DIGEST={source_digest}");

    // Windows reserves a 1 MiB main-thread stack by default. Graph composition
    // validates bounded JSON and evaluates large project graphs on native
    // threads; match the larger Unix stack reservation for both native entry
    // points so ordinary workspace builds do not terminate with
    // STATUS_STACK_OVERFLOW before the bounded parser can return an error.
    if target_os == "windows" {
        let stack_arg = match target_env.as_str() {
            "msvc" => Some("/STACK:8388608"),
            "gnu" | "gnullvm" => Some("-Wl,--stack,8388608"),
            _ => None,
        };
        if let Some(stack_arg) = stack_arg {
            for binary in ["graph-compose-session", "graph-compose-graph"] {
                println!("cargo:rustc-link-arg-bin={binary}={stack_arg}");
            }
        }
    }
}
