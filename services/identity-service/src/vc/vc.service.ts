import { BadRequestException, HttpException, Injectable, InternalServerErrorException, Logger, NotFoundException } from '@nestjs/common';
import { importOnce } from '../utils/esm-import';
import { PrismaService } from '../utils/prisma.service';
import { DidService } from '../did/did.service';
const { DIDDocument } = require('did-resolver');
type DIDDocument = typeof DIDDocument;
import { SigningService } from '../keys/signing.service';
import { KeyRegistryService } from '../keys/key-registry.service';
import { SignContext } from '../keys/sign-context';
import { Identity } from '@prisma/client';
import * as jsigs from '@digitalcredentials/jsonld-signatures';
import * as jsigs2 from 'jsonld-signatures';
import * as jsonld from 'jsonld';
import { DOCUMENTS } from './documents';
import { RSAKeyPair } from "crypto-ld";
const AssertionProofPurpose = jsigs.purposes.AssertionProofPurpose;
const LEGACY_SUITE_FOR_KEY: Record<string, string> = {
  'Ed25519:Ed25519VerificationKey2020': 'Ed25519Signature2020',
  'Ed25519:Ed25519VerificationKey2018': 'Ed25519Signature2018',
  'RSA:RsaVerificationKey2018': 'RsaSignature2018',
};
@Injectable()
export default class VcService {
  map = {
    Ed25519VerificationKey2020: null,
    JsonWebKey2020: null,
    Ed25519Signature2020: null,
    Ed25519VerificationKey2018: null,
    Ed25519Signature2018: null,
    RsaVerificationKey2018: null,
    RsaSignature2018: null,
    DataIntegrityProof: null,
    ecdsaRdfc2019: null,
    eddsaRdfc2022: null
  };
  documents: object
  constructor(
    private readonly primsa: PrismaService,
    private readonly didService: DidService,
    private readonly signing: SigningService,
    private readonly registry: KeyRegistryService,
  ) {
    this.init();
  }

  private ready?: Promise<void>;

  // Loads the ESM libraries once; every caller waits on the same load.
  init(): Promise<void> {
    return (this.ready ??= this.load().catch((err) => { this.ready = undefined; throw err; }));
  }

  private async load() {
    const {Ed25519VerificationKey2020} = await importOnce('@digitalbazaar/ed25519-verification-key-2020');
    const {Ed25519Signature2020} = await importOnce('@digitalbazaar/ed25519-signature-2020');
    const {Ed25519VerificationKey2018} = await importOnce('@digitalbazaar/ed25519-verification-key-2018');
    const {Ed25519Signature2018} = await importOnce('@digitalbazaar/ed25519-signature-2018');
    this.map.Ed25519VerificationKey2020 = Ed25519VerificationKey2020;
    this.map.JsonWebKey2020 = Ed25519VerificationKey2020;
    this.map.Ed25519Signature2020 = Ed25519Signature2020;
    this.map.Ed25519VerificationKey2018 = Ed25519VerificationKey2018;
    this.map.Ed25519Signature2018 = Ed25519Signature2018;
    this.map.RsaSignature2018 = jsigs2.suites.RsaSignature2018;
    this.map.RsaVerificationKey2018 = RSAKeyPair;
    const {DataIntegrityProof} = await importOnce('@digitalbazaar/data-integrity');
    const {cryptosuite: ecdsaRdfc2019} = await importOnce('@digitalbazaar/ecdsa-rdfc-2019-cryptosuite');
    const {cryptosuite: eddsaRdfc2022} = await importOnce('@digitalbazaar/eddsa-rdfc-2022-cryptosuite');
    this.map.DataIntegrityProof = DataIntegrityProof;
    this.map.ecdsaRdfc2019 = ecdsaRdfc2019;
    this.map.eddsaRdfc2022 = eddsaRdfc2022;
  }

  async sign(signerDID: string, toSign: object, ctx: SignContext = {}) {
    // Anything else reaches the database lookup as a query object (or null) and fails there as a 500.
    if (typeof signerDID !== 'string' || signerDID === '') {
      throw new BadRequestException('DID must be the signer DID, a non-empty string');
    }
    let did: Identity;
    try {
      did = await this.primsa.identity.findUnique({
        where: { id: signerDID },
      });
    } catch (err) {
      Logger.error('Error fetching signerDID:', err);
      throw new InternalServerErrorException(`Error fetching signerDID`);
    }

    if (!did) throw new NotFoundException('Signer DID not found!');

    let didDoc: DIDDocument;
    try {
      didDoc = (JSON.parse(did.didDoc as string) as DIDDocument);
    } catch (err) {
      Logger.error('Error signing the document:', err);
      throw new InternalServerErrorException(`Error signing the document`);
    }
    if (!didDoc.verificationMethod?.length) {
      throw new BadRequestException(`DID '${signerDID}' has no signing key (no verification method)`);
    }
    // The first verification method signs, as in v2.1 (JWT keys are added after it).
    const verificationMethod = didDoc.verificationMethod[0];
    const active = await this.signing.assertCanSign(verificationMethod.id, 'ldp_vc', ctx);
    if (!this.map.DataIntegrityProof) await this.init();

    // The suite canonicalises the document; only the bytes to sign are sent to the key provider.
    const signer = {
      id: verificationMethod.id,
      algorithm: active.algorithm,
      sign: async ({ data }: { data: Uint8Array }) => this.signing.sign(verificationMethod.id, data, 'ldp_vc', ctx),
    };
    // The proof follows the key type, as in v2.1: Ed25519VerificationKey2020/2018 and RsaVerificationKey2018 keys keep
    // their v2.1 proofs, so verifiers of existing issuers see no change. Multikey (Ed25519) and P-256 keys get Data
    // Integrity proofs: eddsa-rdfc-2022 and ecdsa-rdfc-2019.
    const legacySuite = LEGACY_SUITE_FOR_KEY[`${active.algorithm}:${verificationMethod.type}`];
    const suite = legacySuite
      ? new this.map[legacySuite]({ signer, verificationMethod: verificationMethod.id })
      : new this.map.DataIntegrityProof({
          signer,
          cryptosuite: active.algorithm === 'P-256' ? this.map.ecdsaRdfc2019 : this.map.eddsaRdfc2022,
        });
    // RsaSignature2018 comes from the older jsonld-signatures, as in v2.1.
    const signatures = legacySuite === 'RsaSignature2018' ? jsigs2 : jsigs;
    try {
      return await signatures.sign({...toSign}, {
        purpose: new AssertionProofPurpose(),
        suite,
        documentLoader: this.getDocumentLoader(didDoc),
        addSuiteContext: true,
        compactProof: false
      });
    } catch (err) {
      if (err instanceof HttpException) throw err;
      // JSON-LD rejects the document itself (undefined term, protected term redefinition, bad
      // @context): the caller sent something that cannot be signed. Failing to load a context
      // (jsonld.LoadDocumentError, jsonld.InvalidUrl) can be our own network problem, so it stays a 500.
      if (err?.name === 'jsonld.SyntaxError' || err?.name === 'jsonld.ValidationError') {
        Logger.warn(`Rejected a document that cannot be signed: ${err.message}`);
        throw new BadRequestException(`The document cannot be signed: ${err.message}`);
      }
      Logger.error('Error signing the document:', err);
      throw new InternalServerErrorException(`Error signing the document`);
    }
  }

  async verify(signerDID: string, signedDoc: any): Promise<boolean> {
    let didDocument: DIDDocument;
    try {
      didDocument = await this.didService.resolveDID(signerDID);
    } catch (err) {
      Logger.error(`Error resolving signer did: `, err);
      throw new InternalServerErrorException(`Error resolving signer did`);
    }

    try {
      const verificationMethods = didDocument.verificationMethod || [];
      const named = verificationMethods.find((vm: any) => vm.id === signedDoc?.proof?.verificationMethod);
      // A DataIntegrityProof suite trusts whatever key the proof names, so that key must be one of the signer DID's.
      // The older suites are built from this key and reject proofs naming any other.
      const verificationMethod = signedDoc?.proof?.type === 'DataIntegrityProof' ? named : named ?? verificationMethods[0];
      if (!verificationMethod) {
        Logger.warn(`Proof key '${signedDoc?.proof?.verificationMethod}' is not a verification method of ${signerDID}`);
        return false;
      }
      const suite = await this.getSuite(verificationMethod, signedDoc?.proof?.type, signedDoc?.proof?.cryptosuite);
      const signatures = verificationMethod.type === "RsaVerificationKey2018" ? jsigs2: jsigs;
      const results = await signatures.verify(signedDoc, {
        purpose: new AssertionProofPurpose(),
        suite: [suite],
        documentLoader: this.getDocumentLoader(didDocument),
        compactProof: false
      });
      return !!results?.verified;
    } catch (e) {
      Logger.error(e);
      return false;
    }
  }

  async getSuite(verificationMethod, signatureType: string, cryptosuite?: string) {
    const supportedSignatures = {
      "Ed25519Signature2020": ["Ed25519VerificationKey2020", "JsonWebKey2020", "Ed25519VerificationKey2018"],
      "Ed25519Signature2018": ["Ed25519VerificationKey2018"],
      "RsaSignature2018": ["RsaVerificationKey2018"],
      "DataIntegrityProof": ["Multikey", "JsonWebKey2020", "Ed25519VerificationKey2020", "Ed25519VerificationKey2018"],
    };
    if(!(signatureType in supportedSignatures)) {
      throw new NotFoundException("Suite for signature type not found");
    }
    if(!supportedSignatures[signatureType].includes(verificationMethod?.type)) {
      throw new NotFoundException("Suite for verification type not found");
    }
    if(!supportedSignatures[signatureType]) await this.init();
    if(signatureType === "DataIntegrityProof") {
      // The verifier reads the public key from the verification method itself (via the document loader).
      if(!this.map.DataIntegrityProof) await this.init();
      const suites = {"ecdsa-rdfc-2019": this.map.ecdsaRdfc2019, "eddsa-rdfc-2022": this.map.eddsaRdfc2022};
      if(!suites[cryptosuite]) throw new NotFoundException(`Cryptosuite '${cryptosuite}' not supported`);
      return new this.map.DataIntegrityProof({cryptosuite: suites[cryptosuite]});
    }
    let keyPair = await this.map[verificationMethod?.type].from(verificationMethod);
    return new this.map[signatureType]({key: keyPair});
  }

  getDocumentLoader(didDoc: DIDDocument) {
    return jsigs.extendContextLoader(async url => {
      if(url === didDoc?.id) {
        return {
          contextUrl: null,
          documentUrl: url,
          document: didDoc
        };
      }
      // Verification-method URLs (did:...#key-0); DataIntegrityProof loads these directly.
      const vm = url.includes('#') && (didDoc?.verificationMethod || []).find((v: any) => v.id === url);
      if(vm) {
        return {
          contextUrl: null,
          documentUrl: url,
          document: { '@context': didDoc['@context'], ...vm }
        };
      }
      if(DOCUMENTS[url]) {
        return {
          contextUrl: null,
          documentUrl: url,
          document: DOCUMENTS[url]
        }
      }
      return await jsonld.documentLoaders.node()(url);
    })
  }
}
