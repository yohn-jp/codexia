/** Hold the origin-scoped native lock until the coordinator releases the document writer. */
export function acquireDocumentWriter(key: string): Promise<(() => void) | null> {
  return new Promise(resolve => {
    try {
      const locks = navigator.locks;
      if (!locks) {
        resolve(null);
        return;
      }
      void locks
        .request(key, { ifAvailable: true }, lock => {
          if (!lock) {
            resolve(null);
            return;
          }
          return new Promise<void>(release => resolve(release));
        })
        .catch(() => resolve(null));
    } catch {
      resolve(null);
    }
  });
}
