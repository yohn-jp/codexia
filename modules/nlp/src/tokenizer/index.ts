import { getLinderaTokenizer } from './linderaAdapter.js';
import type { Tokenizer } from './types.js';

export type TokenizerEngine = 'lindera';
let initializedTokenizer: Tokenizer | null = null;

/** The installed CPU engine is Lindera WASM with its embedded IPADIC dictionary. */
export async function getTokenizer(engine: TokenizerEngine = 'lindera'): Promise<Tokenizer> {
  if (engine !== 'lindera') throw new Error(`Unsupported tokenizer engine: ${engine}`);
  initializedTokenizer ??= await getLinderaTokenizer();
  return initializedTokenizer;
}
