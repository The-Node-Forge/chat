import { ChatRequestError, createChatClient } from '../client/chat-client.js';
import type { ChatClient } from '../client/chat-client.js';
import type { RoomHandle } from '../client/room.js';
import { applyPart } from './class-names.js';
import type { ClassNames } from './class-names.js';
import { renderRoom, toErrorDetail } from './room-view.js';
import type { ChatErrorDetail, RoomViewInstance } from './room-view.js';
import { ensureStyles } from './styles.js';

export { PARTS } from './class-names.js';
export type { ClassNames, Part } from './class-names.js';
export type { ChatErrorDetail } from './room-view.js';

export type NodeChatElement = HTMLElement & {
  token: string | undefined;
  classNames: ClassNames;
  client: ChatClient | undefined;
};

const DEFAULT_PLACEHOLDER = 'Write a message…';

function createElementClass(): CustomElementConstructor {
  return class NodeChat extends HTMLElement implements NodeChatElement {
    static observedAttributes = ['url', 'room', 'view', 'placeholder'];

    private tokenValue: string | undefined;
    private classNamesValue: ClassNames = {};
    private clientValue: ChatClient | undefined;
    // the client in use, and whether this element created it
    private active: ChatClient | null = null;
    private owned = false;
    private ready = false;
    private handle: RoomHandle | null = null;
    private view: RoomViewInstance | null = null;
    private fallback: { root: HTMLElement; error: HTMLElement } | null = null;
    private offs: Array<() => void> = [];
    private runSeq = 0;
    private roomSeq = 0;
    private lastError: unknown = null;

    get token(): string | undefined {
      return this.tokenValue;
    }
    set token(value: string | undefined) {
      if (value === this.tokenValue) return;
      this.tokenValue = value;
      if (this.isConnected && !this.clientValue) this.restart();
    }

    get client(): ChatClient | undefined {
      return this.clientValue;
    }
    set client(value: ChatClient | undefined) {
      if (value === this.clientValue) return;
      this.clientValue = value;
      if (this.isConnected) this.restart();
    }

    get classNames(): ClassNames {
      return this.classNamesValue;
    }
    set classNames(value: ClassNames) {
      this.classNamesValue = value ?? {};
      this.view?.setClassNames(this.classNamesValue);
      if (this.fallback) this.applyFallbackParts(this.fallback);
    }

    connectedCallback(): void {
      this.setAttribute('data-node-chat', '');
      ensureStyles(this.ownerDocument);
      this.restart();
    }

    disconnectedCallback(): void {
      this.teardown();
    }

    attributeChangedCallback(
      name: string,
      old: string | null,
      value: string | null,
    ) {
      if (old === value || !this.isConnected) return;
      if (name === 'room') {
        if (this.ready) void this.openCurrentRoom(false);
      } else if (name === 'placeholder') {
        if (this.handle && this.view) this.renderView(this.handle);
      } else {
        this.restart();
      }
    }

    private emit(name: string, detail: unknown): void {
      this.dispatchEvent(
        new CustomEvent(name, { detail, bubbles: true, composed: true }),
      );
    }

    private fail(e: unknown): void {
      // the client emits a connect failure and rejects connect() with the same error
      if (e !== undefined && e === this.lastError) return;
      this.lastError = e;
      const detail = toErrorDetail(e);
      this.emit('chat-error', detail);
      if (this.view) this.view.showError(detail);
      else this.showFallbackError(detail);
    }

    private applyFallbackParts(f: { root: HTMLElement; error: HTMLElement }): void {
      applyPart(f.root, 'root', this.classNamesValue);
      applyPart(f.error, 'error', this.classNamesValue);
    }

    private showFallbackError(detail: ChatErrorDetail): void {
      if (!this.fallback) {
        const doc = this.ownerDocument;
        const root = doc.createElement('div');
        const error = doc.createElement('div');
        error.setAttribute('role', 'alert');
        root.appendChild(error);
        this.appendChild(root);
        this.fallback = { root, error };
        this.applyFallbackParts(this.fallback);
      }
      this.fallback.error.textContent = detail.message;
    }

    private clearFallback(): void {
      this.fallback?.root.remove();
      this.fallback = null;
    }

    // waits a microtask so properties set right after insertion apply
    private restart(): void {
      this.teardown();
      const run = this.runSeq;
      void Promise.resolve().then(() => {
        if (run === this.runSeq && this.isConnected) void this.start(run);
      });
    }

    private async start(run: number): Promise<void> {
      let client = this.clientValue;
      if (!client) {
        const url = this.getAttribute('url');
        if (!url) {
          this.fail(
            new ChatRequestError('invalid', 'node-chat needs a url or a client'),
          );
          return;
        }
        client = createChatClient({ url, token: () => this.tokenValue ?? '' });
        this.owned = true;
      }
      const c = client;
      this.active = c;
      this.offs.push(
        c.on('error', (e) => this.fail(e)),
        c.on('message', (m) => {
          if (this.handle && m.roomId === this.handle.room.id)
            this.emit('chat-message', m);
        }),
      );
      try {
        await c.connect();
      } catch (e) {
        if (run === this.runSeq) this.fail(e);
        return;
      }
      if (run !== this.runSeq) return;
      this.ready = true;
      await this.openCurrentRoom(true);
    }

    private closeRoom(): void {
      this.view?.destroy();
      this.view = null;
      this.handle?.close();
      this.handle = null;
      this.clearFallback();
    }

    private async openCurrentRoom(first: boolean): Promise<void> {
      this.roomSeq += 1;
      const seq = this.roomSeq;
      this.closeRoom();
      const roomId = this.getAttribute('room');
      // only called once connected
      const client = this.active!;
      if (!roomId) {
        if (first) this.emit('chat-ready', { user: client.user });
        return;
      }
      let h: RoomHandle;
      try {
        h = await client.openRoom(roomId);
      } catch (e) {
        if (seq === this.roomSeq) this.fail(e);
        return;
      }
      if (seq !== this.roomSeq) {
        // a newer open of the same room on the same client shares this handle
        if (this.active !== client || this.getAttribute('room') !== roomId)
          h.close();
        return;
      }
      this.handle = h;
      this.renderView(h);
      if (first) this.emit('chat-ready', { user: client.user });
    }

    private renderView(h: RoomHandle): void {
      this.view?.destroy();
      this.clearFallback();
      const client = this.active!;
      this.view = renderRoom(this, h, {
        me: client.user?.id ?? '',
        profile: (id) => client.profile(id),
        classNames: this.classNamesValue,
        placeholder: this.getAttribute('placeholder') ?? DEFAULT_PLACEHOLDER,
        onError: (d) => this.emit('chat-error', d),
      });
    }

    private teardown(): void {
      this.runSeq += 1;
      this.roomSeq += 1;
      this.closeRoom();
      for (const off of this.offs) off();
      this.offs = [];
      if (this.owned) this.active?.close();
      this.active = null;
      this.owned = false;
      this.ready = false;
      this.lastError = null;
      this.replaceChildren();
    }
  };
}

export function defineChatElement(tagName = 'node-chat'): void {
  if (typeof customElements === 'undefined' || customElements.get(tagName)) return;
  customElements.define(tagName, createElementClass());
}
