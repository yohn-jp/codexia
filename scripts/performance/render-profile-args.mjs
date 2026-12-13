/** Arguments of render-profile.mjs. A run count that is not a positive integer is refused, never defaulted silently. */
export function parseRenderProfileArgs(args) {
  const positional = [];
  let runs = 1;
  for (let index = 0; index < args.length; index++) {
    if (args[index] !== '--runs') {
      positional.push(args[index]);
      continue;
    }
    const value = args[++index];
    if (!/^[1-9][0-9]*$/u.test(value ?? '')) throw new Error('--runs requires a positive integer');
    runs = Number(value);
  }
  if (positional.length !== 2) throw new Error('Usage: render-profile.mjs <dataset> <output.json> [--runs N]');
  return { dataset: positional[0], output: positional[1], runs };
}

/** A profile with fewer completed runs than requested is not a measurement. */
export function assertCompleteProfile(report) {
  if (!Number.isInteger(report.runs) || report.runs < 1 || report.results.length !== report.runs) {
    throw new Error(`Profile completed ${report.results.length} of ${report.runs} requested runs`);
  }
}
