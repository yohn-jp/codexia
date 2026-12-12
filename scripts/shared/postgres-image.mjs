// Resolve the single pinned PostgreSQL image from the database Quadlet contents.
export function parsePostgresImage(quadlet) {
  const images = [...quadlet.matchAll(/^Image=(.*)$/gmu)];
  const image = images[0]?.[1];
  if (images.length !== 1 || !/^docker\.io\/library\/postgres:17-bookworm@sha256:[a-f0-9]{64}$/u.test(image ?? '')) {
    throw new Error('The database Quadlet must declare exactly one pinned PostgreSQL 17 image');
  }
  return image;
}
