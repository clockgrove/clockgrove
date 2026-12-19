interface Window {
  gameTarget: {
    pack: { scenario: { readonly steps: readonly unknown[] } };
    session: { step(input: unknown): Promise<void>; finish(): Promise<unknown> };
  };
}
