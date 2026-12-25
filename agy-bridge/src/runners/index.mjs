import { ALL_RUNNERS, LOCAL_RUNNERS, normalizeRunner } from '../protocol.mjs';
import { agyRunner } from './agy.mjs';
import { codexRunner } from './codex.mjs';

const REGISTRY = new Map([
  ['agy', agyRunner],
  ['codex', codexRunner],
]);

export { agyRunner, codexRunner, LOCAL_RUNNERS, ALL_RUNNERS };

export function getRunner(name) {
  const normalized = normalizeRunner(name, 'agy');
  const runner = REGISTRY.get(normalized);
  if (!runner) {
    throw new Error(
      `Unsupported local runner: "${normalized}". Supported local runners: ${Array.from(LOCAL_RUNNERS).join(', ')}.`,
    );
  }
  return runner;
}
