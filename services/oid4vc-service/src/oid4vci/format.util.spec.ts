import { normalizeFormat, wireFormat, internalConfigId, wireConfigId } from './format.util';

describe('format.util', () => {
  describe('normalizeFormat', () => {
    it('maps the legacy SD-JWT name to the internal one', () => {
      expect(normalizeFormat('vc+sd-jwt')).toBe('dc+sd-jwt');
    });

    it('leaves the internal name and every other format alone', () => {
      expect(normalizeFormat('dc+sd-jwt')).toBe('dc+sd-jwt');
      expect(normalizeFormat('ldp_vc')).toBe('ldp_vc');
      expect(normalizeFormat('mso_mdoc')).toBe('mso_mdoc');
      expect(normalizeFormat(undefined)).toBeUndefined();
    });
  });

  describe('wireFormat', () => {
    it('uses the legacy name only in draft-13 mode', () => {
      expect(wireFormat('dc+sd-jwt', true)).toBe('vc+sd-jwt');
      expect(wireFormat('dc+sd-jwt', false)).toBe('dc+sd-jwt');
    });

    it('never touches other formats', () => {
      expect(wireFormat('ldp_vc', true)).toBe('ldp_vc');
      expect(wireFormat('jwt_vc_json', false)).toBe('jwt_vc_json');
    });
  });

  describe('config ids', () => {
    it('maps a legacy suffix to the internal one on input', () => {
      expect(internalConfigId('did:schema:x_vc+sd-jwt')).toBe('did:schema:x_dc+sd-jwt');
    });

    it('leaves ids without an SD-JWT suffix alone', () => {
      expect(internalConfigId('did:schema:x')).toBe('did:schema:x');
      expect(internalConfigId('did:schema:x_ldp_vc')).toBe('did:schema:x_ldp_vc');
      expect(internalConfigId('did:schema:x_dc+sd-jwt')).toBe('did:schema:x_dc+sd-jwt');
    });

    it('only rewrites a trailing suffix, not one inside the id', () => {
      expect(internalConfigId('did:schema:vc+sd-jwt_x')).toBe('did:schema:vc+sd-jwt_x');
    });

    it('publishes the legacy suffix only in draft-13 mode', () => {
      expect(wireConfigId('did:schema:x_dc+sd-jwt', true)).toBe('did:schema:x_vc+sd-jwt');
      expect(wireConfigId('did:schema:x_dc+sd-jwt', false)).toBe('did:schema:x_dc+sd-jwt');
      expect(wireConfigId('did:schema:x', true)).toBe('did:schema:x');
    });
  });
});
