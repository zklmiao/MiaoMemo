// Tauri IPC adapter. Each note window's label is its note id, so no query
// string is needed. The method signatures intentionally mirror the previous
// preload API to keep renderer.js focused on UI logic.
(function () {
  const tauri = window.__TAURI__;
  if (!tauri || !tauri.core || !tauri.window || !tauri.event) {
    throw new Error('Tauri global API is unavailable (withGlobalTauri must be enabled)');
  }

  const invoke = tauri.core.invoke;
  const currentWindow = tauri.window.getCurrentWindow();
  const currentNoteId = currentWindow.label;

  window.memoAPI = {
    noteId: currentNoteId,
    getNoteData: (noteId) => invoke('get_note_data', { noteId: noteId || currentNoteId }),
    updateNote: (noteId, fields) => invoke('update_note', { noteId: noteId || currentNoteId, fields }),
    setNoteShaded: (noteId, shaded) => invoke('set_note_shaded', { noteId: noteId || currentNoteId, shaded }),
    detachPageToNote: (noteId, pageIndex) => invoke('detach_page_to_note', { noteId: noteId || currentNoteId, pageIndex }),
    notifyTimerDue: (noteId, summary) => invoke('notify_timer_due', { noteId: noteId || currentNoteId, summary }),
    setNoteDockState: (noteId, dockEdge, collapsed) =>
      invoke('set_note_dock_state', { noteId: noteId || currentNoteId, dockEdge, collapsed }),
    setClipboardCollector: (noteId, enabled) =>
      invoke('set_clipboard_collector', { noteId: noteId || currentNoteId, enabled }),
    ignoreNextClipboardText: (text) => invoke('ignore_next_clipboard_text', { text }),
    createNote: () => invoke('create_note'),
    deleteNote: (noteId) => invoke('delete_note', { noteId: noteId || currentNoteId }),
    closeWindow: (noteId) => invoke('close_window', { noteId: noteId || currentNoteId }),
    quitApp: () => invoke('quit_app'),
    openExternalUrl: (url) => invoke('open_external_url', { url }),
    openNoteHub: (skin) => invoke('open_note_hub', { skin: skin || null }),
    onFocusPage: (handler) => tauri.event.listen('miao-focus-page', (event) => handler(event.payload)),
    onDockChanged: (handler) => tauri.event.listen('miao-dock-changed', (event) => handler(event.payload)),
    onDockExpanded: (handler) => tauri.event.listen('miao-dock-expanded', (event) => handler(event.payload)),
    onClipboardCaptured: (handler) => tauri.event.listen('miao-clipboard-captured', (event) => handler(event.payload)),
    onCollectorStopped: (handler) => tauri.event.listen('miao-collector-stopped', (event) => handler(event.payload)),

    // P0 persistence protocol
    getStoreStatus: () => invoke('get_store_status'),
    retrySave: () => invoke('retry_save'),
    ackClose: (requestId) => invoke('flush_ack_close', { requestId }),
    ackQuit: (requestId) => invoke('flush_ack_quit', { requestId }),
    onStoreHealth: (handler) => tauri.event.listen('miao-store-health', (event) => handler(event.payload)),
    onFlushBeforeClose: (handler) =>
      tauri.event.listen('miao-flush-before-close', (event) => handler(event.payload)),
    onFlushBeforeQuit: (handler) =>
      tauri.event.listen('miao-flush-before-quit', (event) => handler(event.payload))
  };
}());
