/**
 * Late binding for clients that are built before the command layer (the Phone API is created early in startup).
 * Until the layer is up they call the handlers directly, as before.
 */
import type { InvokeChannel, InvokeReq, InvokeRes } from '../../shared/ipc'
import { invokeLocal } from '../ipc'
import type { CommandLayer } from './dispatch'

let layer: CommandLayer | null = null
export function setCommandLayer(l: CommandLayer | null): void {
  layer = l
}
export function commandLayer(): CommandLayer | null {
  return layer
}

/** The Phone API's calls: founder/phone through the command layer (audited), else straight to the handler. */
export async function phoneInvoke<C extends InvokeChannel>(channel: C, req: InvokeReq<C>): Promise<InvokeRes<C>> {
  if (!layer) return invokeLocal(channel, req)
  return (await layer.phone(channel, req)) as InvokeRes<C>
}
