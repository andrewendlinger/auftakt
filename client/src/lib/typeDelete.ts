/** The server's refusal to delete a page type that pages — live or in the Papierkorb — still use. */
export const TYPE_IN_USE = 'Es gibt noch Seiten dieses Typs.';

/**
 * What a refused type delete says. The server counts trashed pages too, so its „noch Seiten" with
 * none live means they are in the Papierkorb; any other refusal, or one with live pages after all
 * (another window made one), is the server's own sentence.
 */
export function typeDeleteRefusal(serverMessage: string, livePages: number): string {
  return serverMessage === TYPE_IN_USE && livePages === 0 ? 'Seiten dieses Typs liegen noch im Papierkorb' : serverMessage;
}
