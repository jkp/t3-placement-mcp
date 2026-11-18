import { choose } from './service.mjs';
try {
  console.log(JSON.stringify(await choose(JSON.parse(process.argv[2] ?? '{}')), null, 2));
} catch {
  console.error('Placement failed: check input, config, T3 preferences and read-only session files.');
  process.exitCode = 1;
}
