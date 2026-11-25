export interface ShortcutsContract {
  /** @internal */
  _historyShortcutUnbind: (() => void) | null;
  bindHistoryShortcuts(target?: HTMLElement): () => void;
  dispose(): void;
}
