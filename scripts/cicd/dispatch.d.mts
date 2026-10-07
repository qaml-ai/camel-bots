type Run = {
  repository?: { full_name?: string };
  head_repository?: { full_name?: string };
  head_branch?: string;
  status?: string;
  conclusion?: string;
  head_sha?: string;
  path?: string;
  event?: string;
};
export function validateProvenance(
  run: Run,
  check: Run,
  main: string,
  repository?: string,
): string;
export function pollCommand(
  read: () => string | undefined | Promise<string | undefined>,
  options?: {
    attempts?: number;
    intervalMs?: number;
    pause?: (ms: number) => Promise<void>;
  },
): Promise<void>;
