/** Business text limit of one term or alias, counted in Unicode code points like TypeSpec and Zod. */
export const MAX_TERM_LENGTH = 256;
/** Stored bytes one Search state file (term registry, reading dictionary) may hold and still be read and changed. */
export const MAX_STATE_FILE_BYTES = 1024 * 1024;
export const MAX_READINGS_PER_ENTRY = 8;
export const MAX_READING_KIND_LENGTH = 32;
