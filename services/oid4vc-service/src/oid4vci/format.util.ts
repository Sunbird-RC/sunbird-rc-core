// SD-JWT VC credential format naming.
//
// OpenID4VCI 1.0 calls the SD-JWT VC format `dc+sd-jwt`; draft-13 wallets call it
// `vc+sd-jwt`. Internally there is ONE name, `dc+sd-jwt`, so no comparison in the
// issuance code has to know about two. The legacy spelling is accepted wherever a
// schema author or wallet may supply it, and produced only on the wire when
// DRAFT13_COMPAT_MODE is on.

export const SD_JWT = 'dc+sd-jwt';
export const SD_JWT_LEGACY = 'vc+sd-jwt';

/** Either spelling in, the internal one out. Anything else is returned untouched. */
export function normalizeFormat<T extends string | undefined>(format: T): T {
  return (format === SD_JWT_LEGACY ? SD_JWT : format) as T;
}

/** The spelling a wallet sees: the legacy name only for draft-13 wallets. */
export function wireFormat(format: string, draft13: boolean): string {
  return draft13 && format === SD_JWT ? SD_JWT_LEGACY : format;
}

/**
 * Multi-format credentials are published as `<schemaId>_<format>`. A wallet quotes
 * that id back, so map the legacy suffix to the internal one when it arrives...
 */
export function internalConfigId(id: string): string {
  return id.replace(/_vc\+sd-jwt$/, `_${SD_JWT}`);
}

/** ...and the internal suffix to the legacy one when publishing for draft-13. */
export function wireConfigId(id: string, draft13: boolean): string {
  return draft13 ? id.replace(/_dc\+sd-jwt$/, `_${SD_JWT_LEGACY}`) : id;
}
