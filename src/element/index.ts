import { reconnectDelay } from '../client/backoff.js';
import { ChatRequestError, createChatClient } from '../client/chat-client.js';
import type { ChatClient } from '../client/chat-client.js';
import type { RoomHandle } from '../client/room.js';
import { applyPart } from './class-names.js';
import type { ClassNames } from './class-names.js';
import { renderInbox } from './inbox-view.js';
import type { InboxInstance } from './inbox-view.js';
import { renderRoom, toErrorDetail } from './room-view.js';
import type { ChatErrorDetail, RoomViewInstance } from './room-view.js';
import { ensureStyles } from './styles.js';

export { PARTS } from './class-names.js';
export type { ClassNames, Part } from './class-names.js';
export type { ChatErrorDetail } from './room-view.js';

// a string, or a function the client calls on every (re)connect
export type ChatToken = string | (() => string | Promise<string>);

export type NodeChatElement = HTMLElement & {
  token: ChatToken | undefined;
  classNames: ClassNames;
  client: ChatClient | undefined;
};

const DEFAULT_PLACEHOLDER = 'Write a message…';
// the client reconnects by itself only after a first success
const FIRST_CONNECT_RETRY = { minDelayMs: 500, maxDelayMs: 10000 };

function createElementClass(): CustomElementConstructor {
  return class NodeChat extends HTMLElement implements NodeChatElement {
    static observedAttributes = ['url', 'room', 'view', 'placeholder'];

    private tokenValue: ChatToken | undefined;
    private classNamesValue: ClassNames = {};
    private clientValue: ChatClient | undefined;
    // the client in use, and whether this element created it
    private active: ChatClient | null = null;
    private owned = false;
    private ready = false;
    private handle: RoomHandle | null = null;
    private view: RoomViewInstance | null = null;
    private inbox: InboxInstance | null = null;
    private fallback: { root: HTMLElement; error: HTMLElement } | null = null;
    private offs: Array<() => void> = [];
    private runSeq = 0;
    private roomSeq = 0;
    private lastError: unknown = null;
    private retryTimer: ReturnType<typeof setTimeout> | null = null;

    get token(): ChatToken | undefined {
      return this.tokenValue;
    }
    set token(value: ChatToken | undefined) {
      if (value === this.tokenValue) return;
      this.tokenValue = value;
      // a running client reads the latest token on its next (re)connect
      const waiting = !this.active || this.active.status === 'closed';
      if (this.isConnected && !this.clientValue && waiting) this.restart();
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
      this.inbox?.setClassNames(this.classNamesValue);
      if (this.fallback) this.applyFallbackParts(this.fallback);
    }

    connectedCallback(): void {
      // properties set before the element was defined shadow the accessors
      for (const key of ['token', 'client', 'classNames'] as const) {
        if (!Object.prototype.hasOwnProperty.call(this, key)) continue;
        const value: unknown = this[key];
        delete (this as Record<string, unknown>)[key];
        (this as Record<string, unknown>)[key] = value;
      }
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
        this.view?.setPlaceholder(value ?? DEFAULT_PLACEHOLDER);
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
      else if (this.inbox) this.inbox.showError(detail);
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
        // wait for a token instead of failing auth with an empty one
        if (!this.tokenValue) return;
        client = createChatClient({
          url,
          token: () => {
            const t = this.tokenValue;
            return typeof t === 'function' ? t() : (t ?? '');
          },
        });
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
      for (let attempt = 0; ; attempt++) {
        try {
          await c.connect();
          break;
        } catch (e) {
          if (run !== this.runSeq) return;
          // report once per failure streak; later attempts only update the message
          if (attempt === 0) this.fail(e);
          else this.showFallbackError(toErrorDetail(e));
          // a token change restarts an unauthorized element
          if (e instanceof ChatRequestError && e.code === 'unauthorized') return;
          await new Promise<void>((resolve) => {
            this.retryTimer = setTimeout(
              resolve,
              reconnectDelay(attempt, FIRST_CONNECT_RETRY),
            );
          });
          this.retryTimer = null;
          if (run !== this.runSeq) return;
        }
      }
      if (run !== this.runSeq) return;
      this.ready = true;
      await this.openCurrentRoom(true);
    }

    private closeRoom(): void {
      this.inbox?.destroy();
      this.inbox = null;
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
      if (this.getAttribute('view') === 'inbox') {
        this.showInbox();
        if (first) this.emit('chat-ready', { user: client.user });
        return;
      }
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
        // each open holds its own reference, so a stale one is always released
        h.close();
        return;
      }
      this.handle = h;
      this.renderView(h);
      if (first) this.emit('chat-ready', { user: client.user });
    }

    private showInbox(): void {
      this.inbox = renderInbox(this, this.active!, {
        classNames: this.classNamesValue,
        onSelect: (id) => void this.selectRoom(id),
        onError: (d) => this.emit('chat-error', d),
      });
    }

    private async selectRoom(roomId: string): Promise<void> {
      const proceed = this.dispatchEvent(
        new CustomEvent('room-select', {
          detail: { roomId },
          bubbles: true,
          composed: true,
          cancelable: true,
        }),
      );
      if (!proceed) return;
      this.roomSeq += 1;
      const seq = this.roomSeq;
      let h: RoomHandle;
      try {
        h = await this.active!.openRoom(roomId);
      } catch (e) {
        if (seq === this.roomSeq) this.fail(e);
        return;
      }
      if (seq !== this.roomSeq) {
        h.close();
        return;
      }
      this.closeRoom();
      this.handle = h;
      this.renderView(h, () => {
        this.roomSeq += 1;
        this.closeRoom();
        this.showInbox();
      });
    }

    private renderView(h: RoomHandle, onBack?: () => void): void {
      this.view?.destroy();
      this.clearFallback();
      const client = this.active!;
      this.view = renderRoom(this, h, {
        me: client.user?.id ?? '',
        profile: (id) => client.profile(id),
        classNames: this.classNamesValue,
        placeholder: this.getAttribute('placeholder') ?? DEFAULT_PLACEHOLDER,
        onBack,
        onError: (d) => this.emit('chat-error', d),
      });
    }

    private teardown(): void {
      this.runSeq += 1;
      if (this.retryTimer) clearTimeout(this.retryTimer);
      this.retryTimer = null;
      this.roomSeq += 1;
      this.closeRoom();
      for (const off of this.offs) off();
      this.offs = [];
      if (this.owned) this.active?.close();
      this.active = null;
      this.owned = false;
      this.ready = false;
      this.lastError = null;
    }
  };
}

export function defineChatElement(tagName = 'node-chat'): void {
  if (typeof customElements === 'undefined' || customElements.get(tagName)) return;
  customElements.define(tagName, createElementClass());
}
