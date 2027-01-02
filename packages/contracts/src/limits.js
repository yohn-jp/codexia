// Business limits that the HTTP contract derives from. TypeSpec decorators load this file before any build,
// so it stays self-contained ESM and its type declarations come from the package compile.

/** Business bounds of one native Knowledge ChangeSet proposal, shared by the service, the MCP input and the HTTP contract. */
export const NATIVE_CHANGE_SET_LIMITS = Object.freeze({ operations: 50, operationsJsonBytes: 256_000 });
/** Non-blank native operation text, in Unicode code points. */
export const NATIVE_OPERATION_TEXT = Object.freeze({ minLength: 1, maxLength: 512, pattern: '.*\\S.*' });
/** Longest document title an author or agent may set, in Unicode code points. */
export const DOCUMENT_TITLE_MAX_LENGTH = 256;
/** Active documents one work may hold; a read of one more detects an overflow. */
export const MAX_ACTIVE_DOCUMENTS_PER_PROJECT = 999;
/** Longest literal search text, shared by the store, the `core.search` action, the Desktop form and the HTTP contract. */
export const LITERAL_SEARCH_QUERY_MAX_LENGTH = 512;
