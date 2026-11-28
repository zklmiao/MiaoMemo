//! Small, testable state machine for close/quit/migration flush acknowledgments.
//!
//! The Tauri layer owns the windows; this module tracks pending flush requests
//! per window and per batch handshake (`Quit` vs `Sync`) independently so a
//! concurrent migration flush never overwrites or cancels an active quit wait.

use std::{
    collections::{HashMap, HashSet},
    sync::{
        atomic::{AtomicU64, Ordering},
        Condvar, Mutex, MutexGuard,
    },
    time::{Duration, Instant},
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BatchKind {
    Quit,
    Sync,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FlushWaitStatus {
    Completed,
    TimedOut,
    Cancelled,
}

#[derive(Default)]
pub struct FlushCoordinator {
    next_id: AtomicU64,
    close_pending: Mutex<HashMap<String, u64>>,
    force_close: Mutex<HashSet<String>>,
    batches: Mutex<HashMap<u64, BatchRequest>>,
    batch_cv: Condvar,
}

struct BatchRequest {
    kind: BatchKind,
    pending: HashSet<String>,
}

fn lock_mutex<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl FlushCoordinator {
    pub fn new() -> Self {
        Self::default()
    }

    fn next_id(&self) -> u64 {
        self.next_id.fetch_add(1, Ordering::SeqCst) + 1
    }

    /// Returns a request id, or None when a close flush is already pending for
    /// this window (a repeated Alt+F4 must not start a second handshake).
    pub fn begin_close(&self, label: &str) -> Option<u64> {
        let mut pending = lock_mutex(&self.close_pending);
        if pending.contains_key(label) {
            return None;
        }
        let id = self.next_id();
        pending.insert(label.to_string(), id);
        Some(id)
    }

    /// True only when the acknowledgment matches the outstanding request.
    pub fn complete_close(&self, label: &str, request_id: u64) -> bool {
        let mut pending = lock_mutex(&self.close_pending);
        match pending.get(label) {
            Some(id) if *id == request_id => {
                pending.remove(label);
                true
            }
            _ => false,
        }
    }

    /// Removes a timed-out close request. Returns false if it already acked.
    pub fn timeout_close(&self, label: &str, request_id: u64) -> bool {
        self.complete_close(label, request_id)
    }

    pub fn mark_force_close(&self, label: &str) {
        lock_mutex(&self.force_close).insert(label.to_string());
    }

    pub fn take_force_close(&self, label: &str) -> bool {
        lock_mutex(&self.force_close).remove(label)
    }

    fn begin_batch(&self, kind: BatchKind, labels: impl IntoIterator<Item = String>) -> u64 {
        let id = self.next_id();
        let pending = labels.into_iter().collect();
        let mut guard = lock_mutex(&self.batches);
        // Replace any stale request of the SAME kind (never touch other kinds).
        guard.retain(|_, req| req.kind != kind);
        guard.insert(id, BatchRequest { kind, pending });
        self.batch_cv.notify_all();
        id
    }

    pub fn begin_quit(&self, labels: impl IntoIterator<Item = String>) -> u64 {
        self.begin_batch(BatchKind::Quit, labels)
    }

    pub fn begin_sync_flush(&self, labels: impl IntoIterator<Item = String>) -> u64 {
        self.begin_batch(BatchKind::Sync, labels)
    }

    /// Marks one window as flushed for the matching batch request.
    pub fn complete_quit(&self, label: &str, request_id: u64) -> bool {
        let mut guard = lock_mutex(&self.batches);
        let Some(request) = guard.get_mut(&request_id) else {
            return false;
        };
        let removed = request.pending.remove(label);
        if request.pending.is_empty() {
            self.batch_cv.notify_all();
        }
        removed
    }

    /// A close acknowledgment satisfies all active batch flush requests for that
    /// window so neither quit nor migration waits for a window that is gone.
    pub fn complete_quit_for_label(&self, label: &str) -> bool {
        let mut guard = lock_mutex(&self.batches);
        let mut any_removed = false;
        let mut any_empty = false;
        for request in guard.values_mut() {
            if request.pending.remove(label) {
                any_removed = true;
                if request.pending.is_empty() {
                    any_empty = true;
                }
            }
        }
        if any_empty {
            self.batch_cv.notify_all();
        }
        any_removed
    }

    /// Waits until the specified batch request finishes, times out, or is
    /// cancelled/replaced. Replaced or cancelled requests always return
    /// `FlushWaitStatus::Cancelled` (never treated as completed).
    pub fn wait_for_batch(&self, request_id: u64, timeout: Duration) -> FlushWaitStatus {
        let deadline = Instant::now() + timeout;
        let mut guard = lock_mutex(&self.batches);

        loop {
            let Some(request) = guard.get(&request_id) else {
                return FlushWaitStatus::Cancelled;
            };
            if request.pending.is_empty() {
                return FlushWaitStatus::Completed;
            }

            let now = Instant::now();
            if now >= deadline {
                return FlushWaitStatus::TimedOut;
            }
            let wait_dur = deadline.saturating_duration_since(now);
            guard = self
                .batch_cv
                .wait_timeout(guard, wait_dur)
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .0;
        }
    }

    pub fn cancel_quit(&self) {
        let mut guard = lock_mutex(&self.batches);
        guard.retain(|_, req| req.kind != BatchKind::Quit);
        self.batch_cv.notify_all();
    }

    pub fn finish_sync_flush(&self, request_id: u64) {
        let mut guard = lock_mutex(&self.batches);
        if guard.remove(&request_id).is_some() {
            self.batch_cv.notify_all();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn close_request_is_unique_and_gated_by_ack() {
        let coordinator = FlushCoordinator::new();
        let id = coordinator.begin_close("note-a").expect("first close");
        assert!(coordinator.begin_close("note-a").is_none());
        assert!(!coordinator.complete_close("note-a", id + 999));
        assert!(coordinator.complete_close("note-a", id));
        assert!(!coordinator.complete_close("note-a", id));
    }

    #[test]
    fn close_timeout_only_removes_the_matching_request() {
        let coordinator = FlushCoordinator::new();
        let id = coordinator.begin_close("note-a").expect("close request");
        assert!(!coordinator.timeout_close("note-a", id + 1));
        assert!(coordinator.timeout_close("note-a", id));
        assert!(!coordinator.complete_close("note-a", id));
    }

    #[test]
    fn force_close_flag_is_single_use() {
        let coordinator = FlushCoordinator::new();
        coordinator.mark_force_close("note-a");
        assert!(coordinator.take_force_close("note-a"));
        assert!(!coordinator.take_force_close("note-a"));
    }

    #[test]
    fn quit_wait_finishes_when_all_windows_ack() {
        let coordinator = FlushCoordinator::new();
        let id = coordinator.begin_quit(vec!["a".to_string(), "b".to_string()]);
        assert_eq!(
            coordinator.wait_for_batch(id, Duration::from_millis(1)),
            FlushWaitStatus::TimedOut
        );
        assert!(coordinator.complete_quit("a", id));
        assert!(coordinator.complete_quit("b", id));
        assert_eq!(
            coordinator.wait_for_batch(id, Duration::from_secs(1)),
            FlushWaitStatus::Completed
        );
    }

    #[test]
    fn quit_timeout_reports_pending_windows() {
        let coordinator = FlushCoordinator::new();
        let id = coordinator.begin_quit(vec!["a".to_string()]);
        assert_eq!(
            coordinator.wait_for_batch(id, Duration::from_millis(20)),
            FlushWaitStatus::TimedOut
        );
        assert!(coordinator.complete_quit_for_label("a"));
        assert_eq!(
            coordinator.wait_for_batch(id, Duration::from_millis(20)),
            FlushWaitStatus::Completed
        );
    }

    #[test]
    fn cancelled_or_replaced_request_reports_cancelled_not_completed() {
        let coordinator = FlushCoordinator::new();
        let id = coordinator.begin_quit(vec!["a".to_string()]);
        coordinator.cancel_quit();
        assert_eq!(
            coordinator.wait_for_batch(id, Duration::from_millis(20)),
            FlushWaitStatus::Cancelled
        );
        assert!(!coordinator.complete_quit("a", id));

        let id1 = coordinator.begin_quit(vec!["a".to_string()]);
        let id2 = coordinator.begin_quit(vec!["a".to_string()]);
        assert_eq!(
            coordinator.wait_for_batch(id1, Duration::from_millis(20)),
            FlushWaitStatus::Cancelled
        );
        assert!(coordinator.complete_quit("a", id2));
        assert_eq!(
            coordinator.wait_for_batch(id2, Duration::from_millis(20)),
            FlushWaitStatus::Completed
        );
    }

    #[test]
    fn sync_flush_and_quit_handshake_remain_isolated() {
        let coordinator = FlushCoordinator::new();
        let quit_id = coordinator.begin_quit(vec!["a".to_string()]);
        let sync_id = coordinator.begin_sync_flush(vec!["a".to_string()]);

        // Finishing sync flush must not cancel or complete the active quit request.
        assert!(coordinator.complete_quit("a", sync_id));
        assert_eq!(
            coordinator.wait_for_batch(sync_id, Duration::from_millis(1)),
            FlushWaitStatus::Completed
        );
        coordinator.finish_sync_flush(sync_id);
        assert_eq!(
            coordinator.wait_for_batch(quit_id, Duration::from_millis(5)),
            FlushWaitStatus::TimedOut
        );

        assert!(coordinator.complete_quit("a", quit_id));
        assert_eq!(
            coordinator.wait_for_batch(quit_id, Duration::from_millis(5)),
            FlushWaitStatus::Completed
        );
    }
}
