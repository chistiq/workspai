//! Synchronous WASM session buffers: one analysis, copy/retry without re-running structural work.

use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::Mutex;

static ANALYSIS_INVOCATIONS: AtomicU64 = AtomicU64::new(0);
static LAST_BATCH_ANALYSIS_INVOCATIONS: AtomicU32 = AtomicU32::new(0);
static LAST_BATCH_SCAN_NS: AtomicU64 = AtomicU64::new(0);
static LAST_BATCH_WIRE_ENCODE_NS: AtomicU64 = AtomicU64::new(0);
static SESSION_GENERATION: AtomicU32 = AtomicU32::new(0);

struct OwnedBytes {
    active_handle: u32,
    bytes: Vec<u8>,
}

static WIRE_SESSION: Mutex<Option<OwnedBytes>> = Mutex::new(None);
static BATCH_SESSION: Mutex<Option<OwnedBytes>> = Mutex::new(None);

pub const INVALID_SESSION_HANDLE: u32 = 0;

pub fn record_structural_analysis_invocation() {
    ANALYSIS_INVOCATIONS.fetch_add(1, Ordering::Relaxed);
}

pub fn structural_analysis_invocation_count() -> u64 {
    ANALYSIS_INVOCATIONS.load(Ordering::Relaxed)
}

pub fn last_batch_analysis_invocation_count() -> u32 {
    LAST_BATCH_ANALYSIS_INVOCATIONS.load(Ordering::Relaxed)
}

pub fn set_last_batch_analysis_invocation_count(count: u32) {
    LAST_BATCH_ANALYSIS_INVOCATIONS.store(count, Ordering::Relaxed);
}

pub fn last_batch_scan_ns() -> u64 {
    LAST_BATCH_SCAN_NS.load(Ordering::Relaxed)
}

pub fn last_batch_wire_encode_ns() -> u64 {
    LAST_BATCH_WIRE_ENCODE_NS.load(Ordering::Relaxed)
}

pub fn set_last_batch_timing(scan_ns: u64, wire_encode_ns: u64) {
    LAST_BATCH_SCAN_NS.store(scan_ns, Ordering::Relaxed);
    LAST_BATCH_WIRE_ENCODE_NS.store(wire_encode_ns, Ordering::Relaxed);
}

#[cfg(test)]
static INVOCATION_METRICS_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[cfg(test)]
pub fn with_invocation_metrics_test_lock<R>(run: impl FnOnce() -> R) -> R {
    let _guard = INVOCATION_METRICS_TEST_LOCK
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    run()
}

#[cfg(test)]
pub fn reset_structural_analysis_invocation_count_for_test() {
    ANALYSIS_INVOCATIONS.store(0, Ordering::Relaxed);
    LAST_BATCH_ANALYSIS_INVOCATIONS.store(0, Ordering::Relaxed);
    LAST_BATCH_SCAN_NS.store(0, Ordering::Relaxed);
    LAST_BATCH_WIRE_ENCODE_NS.store(0, Ordering::Relaxed);
}

pub fn reset_structural_analysis_invocation_count() {
    ANALYSIS_INVOCATIONS.store(0, Ordering::Relaxed);
}

fn next_handle() -> u32 {
    let next = SESSION_GENERATION
        .fetch_add(1, Ordering::Relaxed)
        .wrapping_add(1);
    if next == INVALID_SESSION_HANDLE {
        return next.wrapping_add(1);
    }
    next
}

pub fn release_all_structural_sessions() {
    if let Ok(mut wire) = WIRE_SESSION.lock() {
        *wire = None;
    }
    if let Ok(mut batch) = BATCH_SESSION.lock() {
        *batch = None;
    }
}

pub fn store_wire_session(bytes: Vec<u8>) -> u32 {
    let handle = next_handle();
    if let Ok(mut slot) = WIRE_SESSION.lock() {
        *slot = Some(OwnedBytes {
            active_handle: handle,
            bytes,
        });
    }
    handle
}

pub fn wire_session_handle() -> u32 {
    WIRE_SESSION
        .lock()
        .ok()
        .and_then(|guard| guard.as_ref().map(|session| session.active_handle))
        .unwrap_or(INVALID_SESSION_HANDLE)
}

pub fn wire_session_byte_length(handle: u32) -> u32 {
    let Ok(guard) = WIRE_SESSION.lock() else {
        return 0;
    };
    let Some(session) = guard.as_ref() else {
        return 0;
    };
    if session.active_handle != handle {
        return 0;
    }
    u32::try_from(session.bytes.len()).unwrap_or(u32::MAX)
}

pub fn copy_wire_session(handle: u32, output: &mut [u8]) -> Result<usize, i32> {
    let Ok(guard) = WIRE_SESSION.lock() else {
        return Err(-15);
    };
    let Some(session) = guard.as_ref() else {
        return Err(-15);
    };
    if handle == INVALID_SESSION_HANDLE || session.active_handle != handle {
        return Err(-15);
    }
    if output.len() < session.bytes.len() {
        return Err(-15);
    }
    output[..session.bytes.len()].copy_from_slice(&session.bytes);
    Ok(session.bytes.len())
}

pub fn release_wire_session(handle: u32) -> i32 {
    let Ok(mut guard) = WIRE_SESSION.lock() else {
        return -1;
    };
    let Some(session) = guard.as_ref() else {
        return -1;
    };
    if handle == INVALID_SESSION_HANDLE || session.active_handle != handle {
        return -1;
    }
    *guard = None;
    0
}

pub fn store_batch_session(bytes: Vec<u8>) -> u32 {
    let handle = next_handle();
    if let Ok(mut slot) = BATCH_SESSION.lock() {
        *slot = Some(OwnedBytes {
            active_handle: handle,
            bytes,
        });
    }
    handle
}

pub fn batch_session_handle() -> u32 {
    BATCH_SESSION
        .lock()
        .ok()
        .and_then(|guard| guard.as_ref().map(|session| session.active_handle))
        .unwrap_or(INVALID_SESSION_HANDLE)
}

pub fn batch_session_byte_length(handle: u32) -> u32 {
    let Ok(guard) = BATCH_SESSION.lock() else {
        return 0;
    };
    let Some(session) = guard.as_ref() else {
        return 0;
    };
    if session.active_handle != handle {
        return 0;
    }
    u32::try_from(session.bytes.len()).unwrap_or(u32::MAX)
}

pub fn copy_batch_session(handle: u32, output: &mut [u8]) -> Result<usize, i32> {
    let Ok(guard) = BATCH_SESSION.lock() else {
        return Err(-36);
    };
    let Some(session) = guard.as_ref() else {
        return Err(-36);
    };
    if handle == INVALID_SESSION_HANDLE || session.active_handle != handle {
        return Err(-36);
    }
    if output.len() < session.bytes.len() {
        return Err(-36);
    }
    output[..session.bytes.len()].copy_from_slice(&session.bytes);
    Ok(session.bytes.len())
}

pub fn release_batch_session(handle: u32) -> i32 {
    let Ok(mut guard) = BATCH_SESSION.lock() else {
        return -1;
    };
    let Some(session) = guard.as_ref() else {
        return -1;
    };
    if handle == INVALID_SESSION_HANDLE || session.active_handle != handle {
        return -1;
    }
    *guard = None;
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wire_session_rejects_stale_handle_on_copy_and_release() {
        let handle = store_wire_session(vec![1, 2, 3]);
        assert_ne!(handle, INVALID_SESSION_HANDLE);
        assert_eq!(release_wire_session(handle + 1), -1);
        let mut out = [0u8; 8];
        assert!(copy_wire_session(handle + 1, &mut out).is_err());
        assert_eq!(copy_wire_session(handle, &mut out).unwrap(), 3);
        assert_eq!(release_wire_session(handle), 0);
        assert_eq!(wire_session_handle(), INVALID_SESSION_HANDLE);
    }

    #[test]
    fn batch_session_rejects_stale_handle_on_copy_and_release() {
        let handle = store_batch_session(vec![9, 8]);
        assert_eq!(release_batch_session(0), -1);
        assert_eq!(release_batch_session(handle + 99), -1);
        let mut out = [0u8; 4];
        assert!(copy_batch_session(handle + 1, &mut out).is_err());
        assert_eq!(copy_batch_session(handle, &mut out).unwrap(), 2);
        assert_eq!(release_batch_session(handle), 0);
    }
}
