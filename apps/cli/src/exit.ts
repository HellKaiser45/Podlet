// Single source of truth for exit codes lives in the gateway contract module;
// re-export it here so the CLI never drifts from the backend mapping.
export * from '../../gateway/src/cli/exit-codes.ts';
