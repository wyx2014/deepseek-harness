/**
 * Fixed first-use Workspace naming, shared by the Host that creates the
 * directory and by browser consumers that label the resulting row. A pure fold
 * with no imports, so client bundles inline it instead of requesting a
 * module-table row this package does not publish.
 * @module @deepseek-ai/dsh-api-workspace-controller/default-workspace
 */

/**
 * Leaf directory name of the first-use Workspace under
 * `<Documents>/<applicationDirectory>`. Language-neutral, so one installation
 * keeps one on-disk path across language switches. The registry derives the
 * initial title from this same segment, which is the title
 * {@link workspaceDisplayTitle} recognizes as automatic.
 */
export const DEFAULT_WORKSPACE_DIRECTORY = 'default-workspace'

/**
 * Stored title assigned to a legacy default Workspace retained after an
 * automatic migration so browser consumers can label it in the reader's
 * language.
 */
export const LEGACY_DEFAULT_WORKSPACE_TITLE = 'legacy-default-workspace'

/**
 * The text one Workspace is labeled with. A Workspace still carrying the
 * automatic first-use title reads as the caller's localized default name; a
 * retained legacy default Workspace reads as `localizedLegacy` when provided;
 * every other title reads verbatim in every language. A title the user typed
 * as exactly {@link DEFAULT_WORKSPACE_DIRECTORY} or
 * {@link LEGACY_DEFAULT_WORKSPACE_TITLE} follows the same display mapping;
 * nothing else depends on the distinction.
 * @param title - stored Workspace title.
 * @param localizedDefault - the default Workspace name in the active language.
 * @param localizedLegacy - the retained legacy default Workspace name in the active language.
 * @returns the title to display.
 */
export function workspaceDisplayTitle(
  title: string,
  localizedDefault: string,
  localizedLegacy?: string,
): string {
  if (title === DEFAULT_WORKSPACE_DIRECTORY) return localizedDefault
  if (title === LEGACY_DEFAULT_WORKSPACE_TITLE && localizedLegacy !== undefined && localizedLegacy.length > 0) {
    return localizedLegacy
  }
  return title
}
