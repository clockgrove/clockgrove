export function gitEnvironment(environment?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;

interface GitOptions {
  env?: NodeJS.ProcessEnv;
  input?: string | Buffer;
}

export function git(
  directory: string,
  args: string[],
  options: GitOptions & { encoding: null },
): Buffer;
export function git(
  directory: string,
  args: string[],
  options?: GitOptions & { encoding?: BufferEncoding },
): string;
