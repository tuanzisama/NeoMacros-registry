/**
 * Constants that carry no rule logic — separated so both the publish
 * pipeline and the test helpers can import them without pulling validators.
 */

/** Manifest file name inside a package archive (mod ManifestParser.FILE_NAME). */
export const MANIFEST_FILE = 'neomacro.json';

/** package_id grammar `<author>.<name>` (MacroManifest.PACKAGE_ID_PATTERN). */
export const PACKAGE_ID_PATTERN = /^[a-z0-9_]{1,64}\.[a-z0-9_]{1,64}$/;

/** Slug grammar for the author/name segments (MacroManifest.SLUG_PATTERN). */
export const SLUG_PATTERN = /^[a-z0-9_]{1,64}$/;

/** S3 key layout (§6.2): tarballs/<package_id>/<version>.tar.gz. */
export function tarballKey(packageId: string, version: string): string {
  return `tarballs/${packageId}/${version}.tar.gz`;
}

/** Tarball download path (§7.1 GET /packages/:id/-/:file.tar.gz). */
export function tarballFileName(packageId: string, version: string): string {
  return `${packageId}-${version}.tar.gz`;
}

/** Publish quota (§8.1): 20 publishes per user per UTC day. */
export const PUBLISH_DAILY_LIMIT = 20;
