type Layer = { id: number; close: () => void };

let nextId = Date.now() * 1000;

export class NavigationStack {
  private layers: Layer[] = [];
  private chat: { key: string; layer: Layer } | null = null;
  // Keep only numeric markers in browser history, including the forward branch.
  private historyIds: number[] = [];
  private depth = 0;
  private waiting = false;
  private disposed = false;

  constructor(private closeChat: () => void) {
    window.addEventListener('popstate', this.onPop);
  }

  setChat(key: string | null): void {
    if (key === (this.chat?.key ?? null)) return;
    const previous = this.chat?.layer;
    if (previous) this.layers = this.layers.filter(layer => layer !== previous);
    this.chat = key === null ? null : { key, layer: { id: ++nextId, close: this.closeChat } };
    if (this.chat) this.layers.unshift(this.chat.layer);
    this.sync();
  }

  openModal(close: () => void): void {
    if (this.layers.some(layer => layer.close === close)) return;
    this.layers.push({ id: ++nextId, close });
    this.sync();
  }

  closeModal(close: () => void): void {
    this.layers = this.layers.filter(layer => layer.close !== close);
    this.sync();
  }

  clear(): void {
    this.chat = null;
    this.layers = [];
    this.sync();
  }

  destroy(): void {
    this.disposed = true;
    this.clear();
  }

  private onPop = (event: PopStateEvent): void => {
    const depth = this.historyIds.indexOf(event.state?.gipny) + 1;
    const exited = this.historyIds.slice(depth, this.depth).reverse();
    this.depth = depth;
    // A close can synchronously change the chat or open another dialog.
    this.waiting = true;
    try {
      for (const id of exited) {
        const layer = this.layers.find(item => item.id === id);
        if (!layer) continue;
        this.layers = this.layers.filter(item => item !== layer);
        if (this.chat?.layer === layer) this.chat = null;
        layer.close();
      }
    } finally {
      this.waiting = false;
      this.sync();
    }
  };

  private sync(): void {
    if (this.waiting) return;
    const top = this.historyIds[this.depth - 1];
    const index = this.layers.findIndex(layer => layer.id === top);
    try {
      if (top !== undefined && index < 0) {
        if (window.history.state?.gipny === top) {
          // back() is asynchronous. Queue new layers until its popstate arrives.
          this.waiting = true;
          window.history.back();
          return;
        }
      } else {
        // A chat can become one-pane underneath an open modal during rotation.
        // Give it an entry once the modal above it has been dismissed.
        for (const layer of this.layers.slice(index + 1)) {
          window.history.pushState({ gipny: layer.id }, '');
          this.historyIds.length = this.depth;
          this.historyIds.push(layer.id);
          this.depth++;
        }
      }
    } catch {
      // A sandboxed frame may deny access even to history.state.
      this.waiting = false;
    }
    if (this.disposed) window.removeEventListener('popstate', this.onPop);
  }
}
