import { EventEmitter } from 'node:events';

export const orderEvents = new EventEmitter();
orderEvents.setMaxListeners(100);

export interface OrderEventPayload {
  userId: number;
  orderId: string;
  event: 'placed' | 'cancelled' | 'updated';
}

export function emitOrderEvent(payload: OrderEventPayload) {
  orderEvents.emit(`user:${payload.userId}`, payload);
}
