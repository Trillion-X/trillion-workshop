const text = value => typeof value === 'string' ? value.trim() : '';
const emailOf = value => {
  const email = text(value).toLowerCase();
  return /^[^\s@]+@[^\s@]+$/u.test(email) ? email : '';
};

function readAudience(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  if (keys.length === 1 && (
    (keys[0] === 'everyone' && value.everyone === true) ||
    (keys[0] === 'kind' && value.kind === 'everyone')
  )) return { kind: 'everyone' };
  if (keys.length !== 2 || !keys.includes('kind')) return null;
  if (value.kind === 'person' && keys.includes('email')) {
    const email = emailOf(value.email);
    return email ? { kind: 'person', email } : null;
  }
  if (value.kind === 'group' && keys.includes('group')) {
    const group = text(value.group);
    return group ? { kind: 'group', group } : null;
  }
  return null;
}

/** Normalize an authored audience before keeping it. */
export function audienceOf(value) {
  const audience = readAudience(value);
  if (!audience) throw new Error('Give one tour audience: everyone, one person by sign-in email, or one named group.');
  return audience;
}

/** Compare one stored scope to identity and group facts supplied by the signed-in host. */
export function audienceMatches(value, viewer) {
  const email = emailOf(viewer?.email);
  const audience = readAudience(value);
  if (!email || !audience) return false;
  if (audience.kind === 'everyone') return true;
  if (audience.kind === 'person') return email === audience.email;
  return Array.isArray(viewer.groups) && viewer.groups.some(group => text(group) === audience.group);
}
