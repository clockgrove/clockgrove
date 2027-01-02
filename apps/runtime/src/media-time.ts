/** Foreground deadlines are independent of the factory's own command limits. */
export const mediaTime = {
  after(ms: number, expire: () => void) {
    const timer = setTimeout(expire, ms);
    return () => clearTimeout(timer);
  },

  /** Share one deadline across all the requested forms. */
  async waitForParts(tasks: Promise<unknown>[], ms: number, limit: ReturnType<typeof setTimeout>) {
    let cancel: (() => void) | undefined;
    try {
      await Promise.race([
        Promise.all(tasks).finally(() => clearTimeout(limit)),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, ms);
          cancel = () => clearTimeout(timer);
        }),
      ]);
    } finally {
      cancel?.();
    }
  },
};
