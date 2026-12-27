import type {DeliveryPlace, Fulfillment} from '../orders.ts'

/** What somebody wrote in the order form. It stays in this tab until the order is sent, also when the page loads again. */
export interface TypedOrder {
  quantity?: number; note?: string; fulfillment?: Fulfillment | ''; cargo?: string; people?: number
  places?: (DeliveryPlace | undefined | null)[]
}
const KEY = 'iris-market:typed-order:v1', MOST = 8
/** One entry for each person and what they were ordering, newest last. */
export function typedOrders(storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | undefined) {
  let kept: [string, TypedOrder][] = []
  try { const read = JSON.parse(storage?.getItem(KEY) ?? '[]'); if (Array.isArray(read)) kept = read } catch {}
  const save = () => { try { if (kept.length) storage?.setItem(KEY, JSON.stringify(kept)); else storage?.removeItem(KEY) } catch {} }
  const read = (form: string) => kept.find(([key]) => key === form)?.[1]
  return {
    read,
    write(form: string, change: TypedOrder) {
      const typed = {...read(form), ...change}
      kept = [...kept.filter(([key]) => key !== form), [form, typed] as [string, TypedOrder]].slice(-MOST); save()
    },
    forget(form: string) { kept = kept.filter(([key]) => key !== form); save() },
  }
}
