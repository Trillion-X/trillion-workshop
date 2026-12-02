export type PaletteRequest = (request: { target: string; payload?: unknown }, signal?: AbortSignal) => Promise<unknown>;

export const workspacePaletteRequest: PaletteRequest = async (...args) => {
  const { sendRequestToBitfieldTarget } = await import('#workspace-records');
  return sendRequestToBitfieldTarget(...args);
};
