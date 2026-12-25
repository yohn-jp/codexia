/** Business text limits of the search module, counted in Unicode code points like TypeSpec and Zod. */
export const MAX_QUERY_LENGTH = 512;
export const MAX_TERM_LENGTH = 256;

export function codePointLength(value: string): number {
  return Array.from(value).length;
}
