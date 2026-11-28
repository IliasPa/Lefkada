/**
 * v2.2 — webpack loader for onnxruntime-web (the inbox's sorting model).
 *
 * The runtime refers to `import.meta.url`, which webpack would replace with the
 * ABSOLUTE path of the file on the building machine: the published site would
 * then contain the builder's folder names, and builds made in different folders
 * would differ (breaking scripts/verify-live.mjs). The address of the page is
 * used instead. The runtime only needs it to find its own files, and the inbox
 * tells it exactly where those are (lib/inboxModel.ts).
 */
module.exports = function ortImportMetaLoader(source) {
  return source.replace(/import\.meta\.url/g, '(typeof self !== "undefined" ? self.location.href : "")');
};
