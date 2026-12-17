/** A persisted grant request or an HTTP 200 is not proof of its effect. */
export function giftEffectConfirmed(result: any): boolean {
  return result?.ok === true && result?.already_applied === false && !!result?.gift_id && result?.applied_effects?.ok === true
}