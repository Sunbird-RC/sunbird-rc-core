import { Injectable, InternalServerErrorException, Logger, NotFoundException } from '@nestjs/common';
import { importOnce } from '../utils/esm-import';
import { PrismaService } from '../utils/prisma.service';
import { v4 as uuid } from 'uuid';
import { SigningService } from '../keys/signing.service';
import { SignContext } from '../keys/sign-context';
import { algorithmForVmType, buildVerificationMethod, defaultVmType, isSupportedVmType } from '../keys/verification-method';
import { Identity } from '@prisma/client';
import { GenerateDidDTO } from './dtos/GenerateDidRequest.dto';

const { DIDDocument } = require('did-resolver');
type DIDDocument = typeof DIDDocument;
@Injectable()
export class DidService {
  webDidPrefix: string;
  signingAlgorithm: string;
  didResolver: any;
  constructor(
    private prisma: PrismaService,
    private signing: SigningService,
  ) {
    let baseUrl: string = process.env.WEB_DID_BASE_URL;
    this.webDidPrefix = this.getDidPrefixForBaseUrl(baseUrl);
    this.signingAlgorithm = process.env.SIGNING_ALGORITHM;
    this.init();
  }

  private ready?: Promise<void>;

  // Loads the ESM libraries once; every caller waits on the same load.
  init(): Promise<void> {
    return (this.ready ??= this.load().catch((err) => { this.ready = undefined; throw err; }));
  }

  private async load() {
    const { Resolver } = await importOnce('did-resolver');
    const { getResolver } = await importOnce('web-did-resolver');
    const webResolver = getResolver();
    this.didResolver = new Resolver({
      ...webResolver
        //...you can flatten multiple resolver methods into the Resolver
    });
  }

  getDidPrefixForBaseUrl(baseUrl: string): string {
    if(!baseUrl || typeof baseUrl !== "string") return '';
    baseUrl = baseUrl.split("?")[0]
      .replace("https://", "")
      .replace(/:/g, "%3A")
      .replace(/\//g, ":");
    return `did:web:${baseUrl}:`;
  }

  generateDidUri(method: string, id?: string, webDidBaseUrl?: string): string {
    if(id) return id;
    if (method === 'web') {
      return this.getWebDidIdForId(uuid(), webDidBaseUrl);
    }
    return `did:${(method && method.trim() !== '') ? method.trim() : 'rcw'}:${uuid()}`;
  }

  getWebDidIdForId(id: string, webDidBaseUrl?: string): string {
    if(!this.webDidPrefix && !webDidBaseUrl) throw new NotFoundException("Web did base url not found");
    if(webDidBaseUrl) {
      const webDidBasePrefix = this.getDidPrefixForBaseUrl(webDidBaseUrl);
      return `${webDidBasePrefix}${id}`;
    }
    return `${this.webDidPrefix}${id}`;
  }

  async generateDID(doc: GenerateDidDTO, ctx: SignContext = {}): Promise<DIDDocument> {
    const didUri: string = this.generateDidUri(doc?.method, doc?.id, doc?.webDidBaseUrl);
    const withKey = String(doc?.withKey) !== 'false';
    let keyId: string | undefined;
    let verificationMethod: any;

    // An existing id is refused before any key is created, so its key can never be replaced (v2.1's error).
    if (await this.prisma.identity.findUnique({ where: { id: didUri } })) {
      Logger.error(`Error writing DID to database: ${didUri} already exists`);
      throw new InternalServerErrorException('Error writing DID to database');
    }

    if (withKey) {
      const vmType: string = doc?.keyPairType || defaultVmType(this.signingAlgorithm);
      if (!isSupportedVmType(vmType)) throw new NotFoundException(`Verification Key '${vmType}' not found`);
      keyId = `${didUri}#key-0`;
      const jwk = await this.signing.createKey({
        keyId, did: didUri, algorithm: algorithmForVmType(vmType), authority: ctx.authority,
      });
      verificationMethod = buildVerificationMethod(keyId, didUri, vmType, jwk);
    }

    const document: DIDDocument = {
      '@context': ['https://www.w3.org/ns/did/v1'],
      id: didUri,
      alsoKnownAs: doc.alsoKnownAs,
      service: doc.services,
      ...(withKey
        ? { verificationMethod: [verificationMethod], authentication: [keyId], assertionMethod: [keyId] }
        : {}),
    };

    try {
      await this.prisma.identity.create({ data: { id: didUri, didDoc: JSON.stringify(document) } });
    } catch (err) {
      Logger.error(`Error writing DID to database ${err}`);
      if (keyId) {
        await this.signing.discardKey(keyId).catch((e) => Logger.error(`Could not remove key record ${keyId}: ${e}`));
      }
      throw new InternalServerErrorException('Error writing DID to database');
    }
    return document;
  }

  async resolveDID(id: string): Promise<DIDDocument> {
    let artifact: Identity;
    try {
      artifact = await this.prisma.identity.findUnique({
        where: { id: id?.split("#")[0] },
      });
    } catch (err) {
      Logger.error(`Error fetching DID: ${id} from db, ${err}`);
      throw new InternalServerErrorException(`Error fetching DID: ${id} from db`);
    }

    if(!artifact && id?.startsWith("did:web") && !id?.startsWith(this.webDidPrefix)) {
      try {
        let doc = (await this.didResolver.resolve(id)).didDocument;
        if(!doc) throw new Error("DID document is null");
        return doc;
      } catch (err) {
        Logger.error(`Error fetching DID: ${id} from web, ${err}`);
        throw new InternalServerErrorException(`Error fetching DID: ${id} from web`);
      }
    }

    if (artifact) {
      return JSON.parse(artifact.didDoc as string) as DIDDocument;
    } else {
      throw new NotFoundException(`DID: ${id} not found`);
    }
  }

  async resolveWebDID(id: string): Promise<DIDDocument> {
    const webDidId = this.getWebDidIdForId(id);
    return this.resolveDID(webDidId);
  }
}
