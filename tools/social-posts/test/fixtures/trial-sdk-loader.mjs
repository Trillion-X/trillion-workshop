// Test-only target-options interception. Actual sender/checker/settings run unchanged.
// No provider adapter or SDK network implementation is loaded. All unused adapters throw.
const local = { './publisher-facebook-page.mjs': ['facebookPage'], './publisher-requests.mjs': ['requests'], './publisher-substack.mjs': ['substack'] };
export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@opencoredev/social-sdk') {
    const source = `export class SocialError extends Error {};
      export const connectedAccountRef = value => value;
      export const createSocial = ({backend}) => ({posts:{publish: request => backend.capture(request)}});`;
    return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
  }
  let names = null;
  if (specifier.startsWith('@opencoredev/social-sdk/')) names = [specifier.split('/').at(-1)];
  else if (context.parentURL?.endsWith('/read-data/send-a-post.mjs') && local[specifier]) names = local[specifier];
  if (names) {
    const source = names.map(name => `export function ${name}() { throw new Error('Unused provider adapter was reached.'); }`).join('\n');
    return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
