type Channel = { postMessage(request: { action: string; input: object }): Promise<unknown> };

const replyChannel = () => (globalThis as typeof globalThis & {
  webkit?: { messageHandlers?: { localScreenAnswer?: Channel } };
}).webkit?.messageHandlers?.localScreenAnswer;

export function hasLocalScreenAnswers(): boolean {
  return typeof replyChannel()?.postMessage === 'function';
}

/** Only the app answers this message. The same screen can be opened in an ordinary browser. */
export async function readLocalScreenAnswer<T>(action: string, input: object = {}): Promise<T> {
  const host = replyChannel();
  if (!host) throw new Error('Open this screen in the app to read its account.');
  return await host.postMessage({ action, input }) as T;
}
