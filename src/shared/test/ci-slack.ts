declare global {
  interface ImportMetaEnv {
    readonly CI?: string;
  }
}

/**
 * A limit on how long work may take, wider on GitHub's slower runners. Only for guards against work that grows out of
 * hand, which goes past it on any machine; not for checks of when something happens.
 */
export const ciSlack = (ms: number) => (import.meta.env.CI ? ms * 4 : ms);
