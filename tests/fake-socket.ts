export class FakeSocket {
  static instances: FakeSocket[] = [];
  static reset(): void {
    FakeSocket.instances = [];
  }
  static get last(): FakeSocket {
    return FakeSocket.instances[FakeSocket.instances.length - 1]!;
  }

  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  sent: Record<string, unknown>[] = [];
  closedByClient = false;
  throwOnSend = false;

  constructor(public url: string) {
    FakeSocket.instances.push(this);
  }

  send(data: string): void {
    if (this.throwOnSend) throw new Error('send failed');
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(code = 1005): void {
    this.closedByClient = true;
    setTimeout(() => this.onclose?.({ code }), 0);
  }

  open(): void {
    this.onopen?.();
  }

  serverSend(frame: unknown): void {
    this.onmessage?.({
      data: typeof frame === 'string' ? frame : JSON.stringify(frame),
    });
  }

  serverClose(code: number): void {
    this.onclose?.({ code });
  }
}

export const asWebSocket = FakeSocket as unknown as typeof WebSocket;
