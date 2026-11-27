import pkg from "../package.json" with { type: "json" };

/** The version of this package, read from `package.json` when the bundle is built, so it cannot drift from it. */
export const VERSION: string = pkg.version;
