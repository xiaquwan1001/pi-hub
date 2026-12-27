// "Unexpected termination / error ending" keys (user-todo-20261222 R5): classic script (same pattern as
// `i18n/common.*.js` 等经典键表), consumed by `i18n.en.js` side-effect import via `globalThis`; keys must exactly match
// `termination.zh-CN.js`.
globalThis.PIHUB_I18N_TERMINATION_EN = {
  "termination.aborted": "Aborted: {message}",
  "termination.abortedNoMessage": "Aborted (possibly Esc or cancelled)",
  "termination.error": "Interrupted: {message}",
  "termination.errorNoMessage": "Interrupted (no error details)",
  "termination.length": "Output reached the length limit; the reply was truncated",
  "termination.lengthDetail": "Output reached the length limit: {message}",
};
