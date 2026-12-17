/**
 * Public entry point for AAMF's declarative Language Pack registry.
 *
 * @module languages
 */

export * from './types.js';
export * from './metadata.js';
export * from './barrel-wiring.js';
export * from './rust-module-sync.js';
export * from './scaffolders.js';
export * from './unit-manifest.js';
export * from './lint-policy.js';
export * from './test-policy.js';
export * from './registry.js';
export { scanApiDeclarations } from './api-syntax.js';
