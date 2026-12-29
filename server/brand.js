// Existing Intune objects keep their original notes; new publications use FLYTIMP.
export const publicationMarker = (key) => `FLYTIMP publication=${key}`;
export const matchesPublication = (notes, key) =>
  !!key &&
  (notes === publicationMarker(key) || notes === `PackageFactoryConsole publication=${key}`);
