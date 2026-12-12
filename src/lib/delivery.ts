import { z } from 'zod';
import { boardSchema, cardSchema } from './schema';
import type { BoardResponse } from './types';

const identity = { id: true, kind: true, title: true, subtitle: true, provider_id: true, place: true } as const;
const detailsSchema = cardSchema.pick(identity);
const liveSchema = cardSchema.omit(identity);
const frameSchema = boardSchema.pick({ server_time: true, next_poll_after_s: true }).extend({
  seq: z.number().int().nonnegative(),
  metadata: boardSchema.pick({ catalog_version: true, providers: true, attributions: true })
    .extend({ cards: z.array(detailsSchema).max(12) }).optional(),
  positions: boardSchema.shape.transit_positions.nullable(),
  cards: z.array(liveSchema.nullable()).max(12),
  revisions: z.array(z.string().regex(/^[a-f0-9]{32}$/)).max(14).optional(),
});

// Each connection or HTTP query starts with a complete snapshot. The server
// chooses the changes. Replace entire live sections so removed fields disappear.
export function receiver(stream: boolean) {
  let sequence = 0;
  let revisions: string[] = [];
  let previous: BoardResponse | undefined;
  return {
    get revisions() { return revisions; },
    receive(data: unknown): BoardResponse {
      const frame = frameSchema.parse(data);
      if (frame.seq !== sequence || (!stream && frame.revisions?.length !== frame.cards.length + 2)) throw Error('Resync required');
      const meta = frame.metadata ?? previous;
      if (!meta || meta.cards.length !== frame.cards.length || (!previous && frame.positions === undefined)) throw Error('Incomplete snapshot');
      const cards = frame.cards.map((live, i) => {
        const details = detailsSchema.parse(meta.cards[i]);
        if (live === null && previous?.cards[i]?.id !== details.id) throw Error('Missing card');
        return { ...(live ?? liveSchema.parse(previous?.cards[i])), ...details };
      });
      const board: BoardResponse = {
        schema_version: 1, catalog_version: meta.catalog_version, attributions: meta.attributions, providers: meta.providers,
        server_time: frame.server_time, next_poll_after_s: frame.next_poll_after_s, cards,
        transit_positions: frame.positions === undefined ? previous?.transit_positions : frame.positions ?? undefined,
      };
      previous = board;
      revisions = frame.revisions ?? [];
      if (stream) sequence++;
      return board;
    },
  };
}

async function decompress(buffer: ArrayBuffer) {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength > 1_048_576) throw Error('Invalid frame');
  const reader = new Blob([buffer]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0, text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return JSON.parse(text + decoder.decode()) as unknown;
    bytes += value.length;
    if (bytes > 8_000_000) { await reader.cancel(); throw Error('Frame too large'); }
    text += decoder.decode(value, { stream: true });
  }
}

export function subscribe(query: unknown, signal: AbortSignal, publish: (board: BoardResponse) => void, fallback: () => void) {
  const url = new URL('/api/v1/board/stream', location.origin);
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(url);
  const client = receiver(true);
  let closed = false, decoding = false;
  let watchdog = setTimeout(fail, 8000);
  function close() {
    closed = true;
    signal.removeEventListener('abort', close);
    clearTimeout(watchdog);
    socket.close();
  }
  function fail() {
    if (closed) return;
    close();
    fallback();
  }
  signal.addEventListener('abort', close, { once: true });
  socket.binaryType = 'arraybuffer';
  socket.onopen = () => { if (!closed) socket.send(JSON.stringify(query)); };
  socket.onclose = socket.onerror = fail;
  socket.onmessage = async event => {
    if (closed) return;
    clearTimeout(watchdog);
    watchdog = setTimeout(fail, 75000);
    if (event.data === '.') return;
    if (decoding) { fail(); return; }
    decoding = true;
    try {
      const payload = await decompress(event.data);
      if (!closed) publish(client.receive(payload));
    } catch { fail(); }
    finally { decoding = false; }
  };
}
