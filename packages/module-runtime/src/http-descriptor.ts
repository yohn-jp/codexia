import type { HttpContributionDescriptor } from '@codexia/contracts';

const HTTP_METHODS: readonly string[] = ['GET', 'HEAD', 'POST', 'DELETE'];

/** Single owner of the module HTTP contribution descriptor validity rule (manifest, definition and host route derivation). */
export function isValidHttpContributionDescriptor(value: unknown): value is HttpContributionDescriptor {
  if (!value || typeof value !== 'object') return false;
  const { id, path, methods, access, effect } = value as Partial<Record<keyof HttpContributionDescriptor, unknown>>;
  return (
    typeof id === 'string' &&
    /^[A-Za-z0-9._:-]{1,128}$/u.test(id) &&
    typeof path === 'string' &&
    path.length > 0 &&
    path.length <= 512 &&
    !path.startsWith('/') &&
    path.split('/').every(part => part !== '' && part !== '.' && part !== '..' && /^[A-Za-z0-9._:-]+$/u.test(part)) &&
    Array.isArray(methods) &&
    methods.length > 0 &&
    methods.length <= 4 &&
    methods.every(method => HTTP_METHODS.includes(method)) &&
    new Set(methods).size === methods.length &&
    (access === 'owner' || access === 'public') &&
    (effect === 'read' || effect === 'compute' || effect === 'propose') &&
    (access !== 'public' || effect === 'read') &&
    (effect !== 'compute' || !methods.some(method => method === 'GET' || method === 'HEAD'))
  );
}
