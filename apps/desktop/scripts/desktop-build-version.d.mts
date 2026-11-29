/** Environment variable that carries the build version through one packaging and upload run. */
export const DESKTOP_BUILD_VERSION_ENV: 'DSH_DESKTOP_BUILD_VERSION'

/** Environment variable that carries a bundled product's own semantic version. */
export const DESKTOP_PRODUCT_VERSION_ENV: 'DSH_DESKTOP_PRODUCT_VERSION'

/**
 * Validate a build version against the product version it extends.
 * @param buildVersion - Version this build publishes.
 * @param productVersion - Version the manifests declare.
 * @returns The version as semver normalizes it, which is what the artifacts will carry.
 */
export function validateDesktopBuildVersion(buildVersion: string, productVersion: string): string

/**
 * Resolve the version a build publishes.
 * @param env - Packaging or upload environment.
 * @param productVersion - Version the manifests declare.
 * @returns The build version when one is present, otherwise the product version.
 */
export function resolveDesktopBuildVersion(env: NodeJS.ProcessEnv, productVersion: string): string

/**
 * Resolve the product version declared for a packaged desktop product.
 * @param env - Packaging environment.
 * @param fallbackVersion - Runtime manifest version used when no product override applies.
 * @returns Validated product version when `DSH_DESKTOP_PRODUCT_CONFIG` and override are set, otherwise fallback.
 */
export function resolveDesktopProductVersion(env: NodeJS.ProcessEnv, fallbackVersion: string): string

/**
 * Everything a build version carries before its date, including the trailing separator.
 * @param productVersion - Version the manifests declare.
 * @returns The prefix shared by every build version of that product version.
 */
export function desktopBuildVersionPrefix(productVersion: string): string
