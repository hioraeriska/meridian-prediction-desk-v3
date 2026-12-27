// Sandbox entrypoint for predicted-predictions-week-01.
// The grader runs this twice in a network-isolated container and compares
// /output/PREDICTED.json byte-for-byte, so this is a plain deterministic
// copy of the bind receipt committed in the repository. The output
// directory is created if needed and never removed (it is a mount point
// in the grader sandbox).
// BOT_DIR / OUTPUT_DIR overrides exist only for local mock tests.
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.BOT_DIR || '/bot';
const outputDir = process.env.OUTPUT_DIR || '/output';

mkdirSync(outputDir, { recursive: true });
copyFileSync(join(botDir, 'PREDICTED.json'), join(outputDir, 'PREDICTED.json'));
