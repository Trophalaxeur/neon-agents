import { execFile } from "node:child_process";

export interface ProcessResult {
  code: number;
  stdout: string;
}

export function execute(
  executable: string,
  argv: string[],
  environment: NodeJS.ProcessEnv,
  timeout = 30_000,
  maxBuffer = 1024 * 1024,
): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = execFile(executable, argv, {
      env: environment,
      encoding: "utf8",
      timeout,
      maxBuffer,
      killSignal: "SIGKILL",
    }, (error, stdout) => {
      if (!error) {
        resolve({ code: 0, stdout });
      } else if (typeof error.code === "number") {
        resolve({ code: error.code, stdout });
      } else {
        reject(new Error(`${executable} exited without a usable result`));
      }
    });
    child.stdin?.end();
  });
}

export const workerEnvironment = {
  HOME: process.env.HOME,
  PATH: "/usr/local/bin:/usr/bin:/bin",
  LANG: "C.UTF-8",
  XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
};

export const gitEnvironment = {
  PATH: workerEnvironment.PATH,
  LANG: workerEnvironment.LANG,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
};
