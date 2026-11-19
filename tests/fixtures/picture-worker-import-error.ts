// Exercise a module-load failure (as when sharp or its native library cannot load), without importing sharp.
await import("./" + "missing-picture-decoder.ts");
export {};
