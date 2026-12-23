import { EventEmitter } from 'node:events';
import type { ChannelEvent } from './types.js';

export type EventListener = (event: ChannelEvent) => void;

export class ChannelEventBus {
  private emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(200);
  }

  emit(event: ChannelEvent): void {
    this.emitter.emit(`room:${event.roomId}`, event);
  }

  subscribe(roomId: string, listener: EventListener): () => void {
    const channel = `room:${roomId}`;
    this.emitter.on(channel, listener);
    return () => {
      this.emitter.off(channel, listener);
    };
  }
}
