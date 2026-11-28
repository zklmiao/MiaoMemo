//! Clipboard auto-paste collector state machine and deduplication filter.

use std::sync::{Arc, Mutex};

pub const COLLECTOR_MAX_CLIP_CHARS: usize = 10_000;
pub const COLLECTOR_POLL_INTERVAL_MS: u64 = 350;

#[derive(Debug, Default)]
pub struct CollectorFilter {
    pub active_note: Option<String>,
    pub last_seen: Option<String>,
    pub ignored: Option<String>,
}

impl CollectorFilter {
    pub fn activate(&mut self, note_id: String, baseline: Option<&str>) -> Option<String> {
        let previous = self.active_note.replace(note_id);
        self.last_seen = baseline
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        self.ignored = None;
        previous
    }

    pub fn deactivate(&mut self, note_id: &str) -> bool {
        if self.active_note.as_deref() == Some(note_id) {
            self.active_note = None;
            self.ignored = None;
            true
        } else {
            false
        }
    }

    pub fn ignore_next(&mut self, text: &str) {
        let trimmed = text.trim();
        if !trimmed.is_empty() {
            self.ignored = Some(trimmed.to_string());
        }
    }

    /// Evaluates a newly read clipboard string. Returns `Some((note_id, clip))`
    /// only when a collector is active and the text is non-empty, bounded,
    /// distinct from the previous reading, and not marked as self-copied.
    pub fn process_clipboard_text(&mut self, raw: &str) -> Option<(String, String)> {
        let note_id = self.active_note.clone()?;
        let trimmed = raw.trim();
        let len = trimmed.chars().count();
        if len == 0 || len > COLLECTOR_MAX_CLIP_CHARS {
            return None;
        }

        if self.last_seen.as_deref() == Some(trimmed) {
            return None;
        }
        self.last_seen = Some(trimmed.to_string());

        if self.ignored.as_deref() == Some(trimmed) {
            self.ignored = None;
            return None;
        }
        self.ignored = None;

        Some((note_id, trimmed.to_string()))
    }
}

#[derive(Clone, Default)]
pub struct ClipboardCollectorState {
    inner: Arc<Mutex<CollectorFilter>>,
}

impl ClipboardCollectorState {
    pub fn new() -> Self {
        Self::default()
    }

    fn lock_filter(&self) -> std::sync::MutexGuard<'_, CollectorFilter> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn activate(&self, note_id: String, baseline: Option<&str>) -> Option<String> {
        self.lock_filter().activate(note_id, baseline)
    }

    pub fn deactivate(&self, note_id: &str) -> bool {
        self.lock_filter().deactivate(note_id)
    }

    pub fn ignore_next(&self, text: &str) {
        self.lock_filter().ignore_next(text);
    }

    pub fn is_active(&self) -> bool {
        self.lock_filter().active_note.is_some()
    }

    pub fn process_clipboard_text(&self, raw: &str) -> Option<(String, String)> {
        self.lock_filter().process_clipboard_text(raw)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collector_deduplicates_ignores_self_copies_and_skips_blank_text() {
        let mut filter = CollectorFilter::default();

        // Inactive collector ignores everything.
        assert_eq!(filter.process_clipboard_text("hello"), None);

        // Activating records baseline so pre-existing clipboard text is not collected.
        let prev = filter.activate("note-1".to_string(), Some("  preexisting  "));
        assert_eq!(prev, None);
        assert_eq!(filter.process_clipboard_text("preexisting"), None);

        // Blank / whitespace-only text is ignored.
        assert_eq!(filter.process_clipboard_text("   \n\t "), None);

        // First new external clip triggers once; repeated reads do not re-trigger.
        assert_eq!(
            filter.process_clipboard_text("  new snippet\n"),
            Some(("note-1".to_string(), "new snippet".to_string()))
        );
        assert_eq!(filter.process_clipboard_text("new snippet"), None);

        // Self-copied text marked via ignore_next is skipped.
        filter.ignore_next("npm test");
        assert_eq!(filter.process_clipboard_text("npm test"), None);
        // Subsequent repeated read of that self-copy also stays suppressed.
        assert_eq!(filter.process_clipboard_text("npm test"), None);

        // Next external clip works again.
        assert_eq!(
            filter.process_clipboard_text("after self copy"),
            Some(("note-1".to_string(), "after self copy".to_string()))
        );

        // Activating on another note returns previous active note id so it can be stopped.
        let prev = filter.activate("note-2".to_string(), Some("after self copy"));
        assert_eq!(prev, Some("note-1".to_string()));
        assert_eq!(filter.process_clipboard_text("after self copy"), None);
        assert_eq!(
            filter.process_clipboard_text("for note 2"),
            Some(("note-2".to_string(), "for note 2".to_string()))
        );

        assert!(filter.deactivate("note-2"));
        assert!(!filter.deactivate("note-2"));
        assert_eq!(filter.process_clipboard_text("after stop"), None);
    }
}
