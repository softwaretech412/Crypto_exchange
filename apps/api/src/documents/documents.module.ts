import { Controller, Get, Inject, Injectable, Module, Param, ParseEnumPipe, ParseUUIDPipe, Post, Req, StreamableFile } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { randomUUID } from 'node:crypto';
import { AuditService } from '../audit/audit.service.js';
import type { OrgPrincipal, Principal } from '../auth/auth.service.js';
import { Allow, Caller, OrgCaller } from '../auth/guard.js';
import { decryptBytes, encryptBytes, sha256 } from '../common/crypto.js';
import { AppError, conflict, invalid, notFound } from '../common/errors.js';
import { ENV, type Env } from '../config/env.js';
import { PrismaService, type Tx } from '../database/prisma.service.js';
import { type Document, DocumentSubject } from '../generated/prisma/client.js';

/** The web server in front passes on at most 10 MB. */
export const MAX_BYTES = 8 * 1024 * 1024;
const MAX_PER_SUBJECT = 10;
/** The content decides the type, not the name or what the browser claims. */
const TYPES: [mimeType: string, start: Buffer][] = [['application/pdf', Buffer.from('%PDF-')], ['image/png', Buffer.from('89504e470d0a1a0a', 'hex')], ['image/jpeg', Buffer.from('ffd8ff', 'hex')]];
const context = (d: Pick<Document, 'id' | 'organizationId'>) => `document:${d.organizationId}:${d.id}`;
const META = { id: true, subject: true, subjectId: true, name: true, mimeType: true, size: true, createdAt: true } as const;

@Injectable()
export class DocumentsService {
  constructor(private readonly db: PrismaService, private readonly audit: AuditService, @Inject(ENV) private readonly env: Env) {}

  list(organizationId?: string) {
    return this.db.document.findMany({ where: { organizationId }, select: META, orderBy: { createdAt: 'asc' } });
  }

  async add(p: OrgPrincipal, subject: DocumentSubject, subjectId: string, name: string, body: Buffer) {
    const mimeType = TYPES.find(([, start]) => body.subarray(0, start.length).equals(start))?.[0];
    if (!mimeType) throw invalid('Only PDF, PNG and JPEG files are accepted', 'UNSUPPORTED_FILE');
    const id = randomUUID();
    const content = new Uint8Array(encryptBytes(body, this.env.MASTER_KEY, context({ id, organizationId: p.organizationId })));
    return this.db.$transaction(async (tx) => {
      await this.requireOpen(tx, p.organizationId, subject, subjectId);
      if ((await tx.document.count({ where: { organizationId: p.organizationId, subject, subjectId } })) >= MAX_PER_SUBJECT) throw conflict('TOO_MANY_FILES', `At most ${MAX_PER_SUBJECT} files can be added here`);
      const d = await tx.document.create({ data: { id, organizationId: p.organizationId, subject, subjectId, name, mimeType, size: body.length, sha256: sha256(body), content, uploadedById: p.userId }, select: META });
      // The file name can hold personal data, so the permanent log gets the fingerprint instead.
      await this.audit.record(tx, { organizationId: p.organizationId, actorId: p.userId, action: 'document.added', entityType: 'Document', entityId: id, data: { subject, subjectId, sha256: sha256(body), size: body.length }, ip: p.ip });
      return d;
    });
  }

  /** Every opening is recorded. Staff openings stay out of the institution's own audit view. */
  async read(p: Principal, id: string): Promise<StreamableFile> {
    const d = await this.db.document.findFirst({ where: { id, ...(p.organizationId && { organizationId: p.organizationId }) } });
    if (!d) throw notFound('Document');
    const body = decryptBytes(Buffer.from(d.content), this.env.MASTER_KEY, context(d));
    if (sha256(body) !== d.sha256) throw new AppError(500, 'DOCUMENT_DAMAGED', 'The stored file does not match its fingerprint');
    await this.db.$transaction((tx) => this.audit.record(tx, { organizationId: p.organizationId, actorId: p.userId, action: 'document.opened', entityType: 'Document', entityId: id, ip: p.ip }));
    // Always a download: a file from outside must never run as a page of this site.
    return new StreamableFile(body, { type: d.mimeType, disposition: `attachment; filename*=UTF-8''${encodeURIComponent(d.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}` });
  }

  /** The row is locked, so a decision cannot be made while its evidence is being added. */
  private async requireOpen(tx: Tx, organizationId: string, subject: DocumentSubject, id: string) {
    if (subject === 'OWNER') {
      const rows = await tx.$queryRaw<unknown[]>`SELECT 1 FROM "BeneficialOwner" WHERE "id" = ${id}::uuid AND "organizationId" = ${organizationId}::uuid FOR UPDATE`;
      if (!rows.length) throw notFound('Owner');
      return;
    }
    const [f] = await tx.$queryRaw<{ status: string }[]>`SELECT "status"::text FROM "SourceOfFunds" WHERE "id" = ${id}::uuid AND "organizationId" = ${organizationId}::uuid FOR UPDATE`;
    if (!f) throw notFound('Declaration');
    if (f.status !== 'PENDING') throw conflict('ALREADY_REVIEWED', 'This declaration was already reviewed. Send a new one with the file.');
  }
}

/** Reads the raw body and stops at the limit, whatever length the caller announced. */
async function readFile(req: Request): Promise<{ name: string; body: Buffer }> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of req as AsyncIterable<Buffer>) {
    size += part.length;
    if (size > MAX_BYTES) throw new AppError(413, 'FILE_TOO_LARGE', `Files can be at most ${MAX_BYTES / 1024 / 1024} MB`);
    parts.push(part);
  }
  let name = '';
  try { name = decodeURIComponent(req.get('x-file-name') ?? ''); } catch { /* Reported below. */ }
  // eslint-disable-next-line no-control-regex
  name = name.replace(/[\u0000-\u001f\u007f\\/]/g, '').trim();
  if (!name || name.length > 200) throw invalid('The file needs a name of at most 200 characters');
  return { name, body: Buffer.concat(parts) };
}

@ApiTags('documents') @ApiBearerAuth()
@Controller()
export class DocumentsController {
  constructor(private readonly svc: DocumentsService) {}
  @Allow('kyb:manage') @Get('documents') list(@OrgCaller() p: OrgPrincipal) { return this.svc.list(p.organizationId); }
  /** The body is the file itself; its name is URI-encoded in the X-File-Name header. */
  @Allow('kyb:manage') @Post('documents/:subject/:subjectId') async add(@OrgCaller() p: OrgPrincipal, @Param('subject', new ParseEnumPipe(DocumentSubject)) subject: DocumentSubject, @Param('subjectId', ParseUUIDPipe) subjectId: string, @Req() req: Request) {
    const { name, body } = await readFile(req);
    return this.svc.add(p, subject, subjectId, name, body);
  }
  @Allow('kyb:manage') @Get('documents/:id') read(@OrgCaller() p: OrgPrincipal, @Param('id', ParseUUIDPipe) id: string) { return this.svc.read(p, id); }
  @Allow('staff:compliance') @Get('staff/documents') all() { return this.svc.list(); }
  @Allow('staff:compliance') @Get('staff/documents/:id') open(@Caller() p: Principal, @Param('id', ParseUUIDPipe) id: string) { return this.svc.read(p, id); }
}

@Module({ controllers: [DocumentsController], providers: [DocumentsService] })
export class DocumentsModule {}
