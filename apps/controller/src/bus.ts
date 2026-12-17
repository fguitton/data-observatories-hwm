// In-process fan-out with monotonic IDs and a replay ring, behind the SSE streams.
export type BusMessage = { id: number; topic: 'state' | 'events' | 'alerts'; type: string; data: unknown };
type Listener = (m: BusMessage) => void;

export class Bus {
  private seq = 0;
  private ring: BusMessage[] = [];
  private listeners = new Set<Listener>();
  constructor(private ringSize = 2000) {}
  publish(topic: BusMessage['topic'], type: string, data: unknown): void {
    const m: BusMessage = { id: ++this.seq, topic, type, data };
    this.ring.push(m);
    if (this.ring.length > this.ringSize) this.ring.shift();
    for (const l of this.listeners) l(m);
  }
  subscribe(l: Listener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  /** Messages after `lastId`, or null when the gap is older than the ring (the client must reset). */
  since(lastId: number): BusMessage[] | null {
    if (lastId >= this.seq) return [];
    const first = this.ring[0];
    if (!first || first.id > lastId + 1) return null;
    return this.ring.filter((m) => m.id > lastId);
  }
  get lastId() {
    return this.seq;
  }
}
