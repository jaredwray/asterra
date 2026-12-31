// The document model of a doc: the ProseMirror schema, the content in the two directions, the images, the text for the
// search index, the comparison, the merge, and the move of steps over the steps of others. The server and the web app
// use the same code, so the two always make the same document. It is a separate export, because a caller of the
// operations does not need ProseMirror.
export { applySteps, type MergeResult, mergeDocs, stepsBetween } from "./changes.ts";
export * from "./content.ts";
export { type DocEditChange, type DocEditResult, editSteps } from "./edits.ts";
export { type DocPlace, findQuotes, mapPlace, placeOfText, type Quote, quoteAt, suggestText } from "./places.ts";
export { clientStep, type PendingStep, rebaseBatch, rebaseSteps, stepOf } from "./rebase.ts";
export * from "./schema.ts";
