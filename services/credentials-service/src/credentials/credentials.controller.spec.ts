import { Test, TestingModule } from '@nestjs/testing';
import { CredentialsController } from './credentials.controller';
import { CredentialsService } from './credentials.service';
import { GetCredentialsBySubjectOrIssuer } from './dto/getCredentialsBySubjectOrIssuer.dto';
import { IssueCredentialDTO } from './dto/issue-credential.dto';
import { VerifyCredentialDTO } from './dto/verify-credential.dto';
import { Request } from 'express';
import { RENDER_OUTPUT } from './enums/renderOutput.enum';
import { BadRequestException } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';

describe('CredentialsController', () => {
  let controller: CredentialsController;
  let service: CredentialsService;

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      imports: [HttpModule],
      controllers: [CredentialsController],
      providers: [
        {
          provide: CredentialsService,
          useValue: {
            getCredentials: jest.fn(),
            getCredentialsBySubjectOrIssuer: jest.fn(),
            getCredentialById: jest.fn(),
            issueCredential: jest.fn(),
            deleteCredential: jest.fn(),
            revokeCredential: jest.fn(),
            suspendCredential: jest.fn(),
            reinstateCredential: jest.fn(),
            getStatusHistory: jest.fn(),
            getStatusReasons: jest.fn(),
            verifyCredentialById: jest.fn(),
            verifyCredential: jest.fn(),
            getRevocationList: jest.fn(),
            getStatusListCredential: jest.fn(),
            getStatusListCredentialWithMeta: jest.fn(),
            getStatusListToken: jest.fn(),
          },
        },
      ],
    }).compile();

    controller = module.get<CredentialsController>(CredentialsController);
    service = module.get<CredentialsService>(CredentialsService);
  });

  beforeEach(async () => {
    jest.restoreAllMocks();
  })

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  describe('getCredentials', () => {
    it('should return credentials based on tags, page, and limit', async () => {
      const tags = 'tag1,tag2';
      const page = '1';
      const limit = '10';
      const expectedResult = [];

      jest.spyOn(service, 'getCredentials').mockResolvedValue(expectedResult);

      const result = await controller.getCredentials(tags, page, limit);
      expect(result).toBe(expectedResult);
      expect(service.getCredentials).toHaveBeenCalledWith(
        ['tag1', 'tag2'],
        1,
        10
      );
    });
  });

  describe('getCredentialsBySubject', () => {
    it('should return credentials based on subject or issuer', async () => {
      const getCreds: GetCredentialsBySubjectOrIssuer = { subject: { id: 'subject' } };
      const page = '1';
      const limit = '10';
      const expectedResult = [];

      jest.spyOn(service, 'getCredentialsBySubjectOrIssuer').mockResolvedValue(expectedResult);

      const result = await controller.getCredentialsBySubject(getCreds, page, limit);
      expect(result).toBe(expectedResult);
      expect(service.getCredentialsBySubjectOrIssuer).toHaveBeenCalledWith(
        getCreds,
        1,
        10
      );
    });
  });

  describe('getCredentialById', () => {
    it('should return a credential by id', async () => {
      const id = '1';
      const req = { headers: { accept: 'application/json' } } as Request;
      const template = 'abc';
      const requestedTemplateId: string = req.headers['templateid'] as string;
      req.headers['template'] = template;
      const expectedResult = {};

      jest.spyOn(service, 'getCredentialById').mockResolvedValue(expectedResult);

      const result = await controller.getCredentialById(id, req);
      expect(result).toBe(expectedResult);
      expect(service.getCredentialById).toHaveBeenCalledWith(
        id,
        requestedTemplateId,
        template,
        RENDER_OUTPUT.JSON
      );
    });

    it('should throw BadRequestException when template id is missing and accept is not JSON', async () => {
      const id = '1';
      const req = { headers: { accept: 'application/pdf' } } as Request;

      await expect(async () => controller.getCredentialById(id, req)).rejects.toThrow(new BadRequestException("Template id or template is required"));
    });
  });

  describe('issueCredentials', () => {
    it('should issue credentials', async () => {
      const issueRequest: IssueCredentialDTO = {
        credential: undefined,
        credentialSchemaId: '',
        credentialSchemaVersion: '',
        tags: [] /* ... */ };
      const expectedResult = {};

      jest.spyOn(service, 'issueCredential').mockResolvedValue(expectedResult as any);

      const result = await controller.issueCredentials(issueRequest);
      expect(result).toBe(expectedResult);
      expect(service.issueCredential).toHaveBeenCalledWith(issueRequest);
    });
  });

  describe('deleteCredential', () => {
    it('should delete a credential', async () => {
      const id = '1';
      const expectedResult = {};

      jest.spyOn(service, 'deleteCredential').mockResolvedValue(expectedResult as any);

      const result = await controller.deleteCredential(id);
      expect(result).toBe(expectedResult);
      expect(service.deleteCredential).toHaveBeenCalledWith(id);
    });
  });

  describe('status reasons', () => {
    it('GET status-reasons passes the action filter to the service', async () => {
      const out = { SUSPEND: [] };
      const spy = jest.spyOn(service, 'getStatusReasons').mockResolvedValue(out as any);
      expect(await controller.getStatusReasons('suspend')).toBe(out);
      expect(spy).toHaveBeenCalledWith('suspend');
    });
  });

  describe('suspend, reinstate, revoke and history', () => {
    const body = { reasonCode: 'OTHER', note: 'under review' };

    it.each([
      ['suspendCredential', 'suspendCredential'],
      ['reinstateCredential', 'reinstateCredential'],
      ['revokeCredential', 'revokeCredential'],
    ])('%s passes the id and the reason body to the service', async (method, serviceMethod) => {
      const out = { id: 'c1' };
      jest.spyOn(service, serviceMethod as any).mockResolvedValue(out as any);
      expect(await (controller as any)[method]('c1', body)).toBe(out);
      expect((service as any)[serviceMethod]).toHaveBeenCalledWith('c1', body);
    });

    it('status history returns what the service returns', async () => {
      const events = [{ action: 'SUSPEND' }];
      jest.spyOn(service, 'getStatusHistory').mockResolvedValue(events as any);
      expect(await controller.getStatusHistory('c1')).toBe(events);
      expect(service.getStatusHistory).toHaveBeenCalledWith('c1');
    });
  });

  describe('verifyCredentialById', () => {
    it('should verify a credential by id', async () => {
      const id = '1';
      const expectedResult = {};

      jest.spyOn(service, 'verifyCredentialById').mockResolvedValue(expectedResult as any);

      const result = await controller.verifyCredentialById(id);
      expect(result).toBe(expectedResult);
      expect(service.verifyCredentialById).toHaveBeenCalledWith(id);
    });
  });

  describe('verifyCredential', () => {
    it('should verify a credential',
      async () => {
        const verifyRequest: VerifyCredentialDTO = { verifiableCredential: {} } as any;
        const expectedResult = {};

        jest.spyOn(service, 'verifyCredential').mockResolvedValue(expectedResult as any);

        const result = await controller.verifyCredential(verifyRequest);
        expect(result).toBe(expectedResult);
        expect(service.verifyCredential).toHaveBeenCalledWith(
          verifyRequest.verifiableCredential,
          undefined,
          verifyRequest.options,
        );
      });
  });

  describe('getRevocationList', () => {
    it('should return a list of revoked credentials', async () => {
      const issuerId = 'issuer';
      const page = '1';
      const limit = '1000';
      const expectedResult = [];

      jest.spyOn(service, 'getRevocationList').mockResolvedValue(expectedResult);

      const result = await controller.getRevocationList(issuerId, page, limit);
      expect(result).toBe(expectedResult);
      expect(service.getRevocationList).toHaveBeenCalledWith(
        issuerId,
        1,
        1000
      );
    });

    it('should default page to 1 and limit to 1000 when NaN', async () => {
      jest.spyOn(service, 'getRevocationList').mockResolvedValue([]);
      await controller.getRevocationList('issuer', 'abc', 'xyz');
      expect(service.getRevocationList).toHaveBeenCalledWith('issuer', 1, 1000);
    });
  });

  // A reply double with the few methods the controller uses; records headers and status.
  const makeRes = () => {
    const res: any = { headers: {}, statusCode: 200, body: undefined };
    res.header = jest.fn((k: string, v: string) => ((res.headers[k] = v), res));
    res.status = jest.fn((c: number) => ((res.statusCode = c), res));
    res.send = jest.fn((b?: any) => ((res.body = b), res));
    return res;
  };

  describe('getStatusListCredential (public, cacheable)', () => {
    const list = { id: 'list-1', proof: {} };
    const meta = { signed: list, etag: '"abc"', ttlSeconds: 300 };

    it('returns the list with Cache-Control from the ttl and an ETag', async () => {
      jest.spyOn(service, 'getStatusListCredentialWithMeta').mockResolvedValue(meta as any);
      const res = makeRes();
      await controller.getStatusListCredential('list-1', res, { headers: {} } as Request);
      expect(service.getStatusListCredentialWithMeta).toHaveBeenCalledWith('list-1');
      expect(res.headers).toMatchObject({ ETag: '"abc"', 'Cache-Control': 'max-age=300' });
      expect(res.body).toBe(list);
      expect(res.statusCode).toBe(200);
    });

    it('answers 304 with no body when If-None-Match matches (also weak and multi-valued forms)', async () => {
      jest.spyOn(service, 'getStatusListCredentialWithMeta').mockResolvedValue(meta as any);
      for (const header of ['"abc"', 'W/"abc"', '"x", "abc"', '*']) {
        const res = makeRes();
        await controller.getStatusListCredential('list-1', res, { headers: { 'if-none-match': header } } as any);
        expect(res.statusCode).toBe(304);
        expect(res.body).toBeUndefined();
      }
    });

    it('sends the full list when If-None-Match is a different version', async () => {
      jest.spyOn(service, 'getStatusListCredentialWithMeta').mockResolvedValue(meta as any);
      const res = makeRes();
      await controller.getStatusListCredential('list-1', res, { headers: { 'if-none-match': '"old"' } } as any);
      expect(res.statusCode).toBe(200);
      expect(res.body).toBe(list);
    });

    it('sets no cookie or other per-caller header (nothing identifies who fetched)', async () => {
      jest.spyOn(service, 'getStatusListCredentialWithMeta').mockResolvedValue(meta as any);
      const res = makeRes();
      await controller.getStatusListCredential('list-1', res, { headers: { cookie: 'a=b', authorization: 'x' } } as any);
      expect(Object.keys(res.headers).sort()).toEqual(['Cache-Control', 'ETag']);
    });
  });

  describe('getStatusListToken (IETF Token Status List)', () => {
    const meta = { token: 'a.b.c', ttl: 300, etag: '"t1"' };

    it('returns the signed token as application/statuslist+jwt with Cache-Control and ETag', async () => {
      jest.spyOn(service, 'getStatusListToken').mockResolvedValue(meta as any);
      const res = makeRes();
      await controller.getStatusListToken('list-1', res, { headers: {} } as Request);
      expect(service.getStatusListToken).toHaveBeenCalledWith('list-1');
      expect(res.headers).toMatchObject({
        'Content-Type': 'application/statuslist+jwt',
        'Cache-Control': 'max-age=300',
        ETag: '"t1"',
      });
      expect(res.body).toBe('a.b.c');
    });

    it('answers 304 when the verifier already has this version', async () => {
      jest.spyOn(service, 'getStatusListToken').mockResolvedValue(meta as any);
      const res = makeRes();
      await controller.getStatusListToken('list-1', res, { headers: { 'if-none-match': '"t1"' } } as any);
      expect(res.statusCode).toBe(304);
      expect(res.body).toBeUndefined();
    });
  });

  describe('getStatusListToken', () => {
    it('should send the token as application/statuslist+jwt with Cache-Control max-age = ttl', async () => {
      jest
        .spyOn(service, 'getStatusListToken')
        .mockResolvedValue({ token: 'header.payload.signature', ttl: 300 } as any);
      const res: any = {
        header: jest.fn().mockReturnThis(),
        send: jest.fn().mockReturnValue('sent'),
      };

      const result = await controller.getStatusListToken('list-1', res);

      expect(service.getStatusListToken).toHaveBeenCalledWith('list-1');
      expect(res.header).toHaveBeenCalledWith(
        'Content-Type',
        'application/statuslist+jwt'
      );
      expect(res.header).toHaveBeenCalledWith('Cache-Control', 'max-age=300');
      expect(res.send).toHaveBeenCalledWith('header.payload.signature');
      expect(result).toBe('sent');
    });
  });

  describe('getCredentialById — text/html without template', () => {
    it('should throw BadRequestException for text/html without template', async () => {
      const req = { headers: { accept: 'text/html' } } as Request;
      await expect(async () => controller.getCredentialById('1', req)).rejects.toThrow(
        new BadRequestException('Template id or template is required')
      );
    });

    it('should throw BadRequestException for application/pdf without template', async () => {
      const req = { headers: { accept: 'application/pdf' } } as Request;
      await expect(async () => controller.getCredentialById('1', req)).rejects.toThrow(
        new BadRequestException('Template id or template is required')
      );
    });
  });

  describe('getCredentials — defaults', () => {
    it('should default page to 1 and limit to 10 when NaN', async () => {
      jest.spyOn(service, 'getCredentials').mockResolvedValue([]);
      await controller.getCredentials('tag1', 'NaN', 'NaN');
      expect(service.getCredentials).toHaveBeenCalledWith(['tag1'], 1, 10);
    });
  });

  describe('getCredentialsBySubject — defaults', () => {
    it('should default page to 1 and limit to 10 when NaN', async () => {
      jest.spyOn(service, 'getCredentialsBySubjectOrIssuer').mockResolvedValue([]);
      await controller.getCredentialsBySubject({ subject: { id: 'x' } }, 'NaN', 'NaN');
      expect(service.getCredentialsBySubjectOrIssuer).toHaveBeenCalledWith(
        { subject: { id: 'x' } },
        1,
        10
      );
    });
  });
});
