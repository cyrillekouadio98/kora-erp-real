import { Body, Controller, Get, HttpCode, Post, Query, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { ThrottlerGuard } from '@nestjs/throttler';
import { z } from 'zod';
import { Public } from '../../common/decorators';
import { parse } from '../../common/validation';
import { SalesService } from './sales.service';

const Decision = z.object({
  token: z.string().max(300),
  name: z.string().trim().min(2, { message: 'Indiquez vos nom et prénom' }).max(120),
  comment: z.string().trim().max(1000).transform((v) => v || null).nullable().optional(),
}).strict();

/** Consultation d'un document par son destinataire, sans compte, grâce au lien reçu par e-mail. */
@ApiTags('Consultation publique')
@Controller('public')
export class PublicDocumentsController {
  constructor(private readonly sales: SalesService) {}

  @Public() @UseGuards(ThrottlerGuard)
  @Get('document')
  document(@Query('token') token: string) { return this.sales.publicView(String(token ?? '').slice(0, 300)); }

  /** Acceptation (« Bon pour accord ») d'un devis par son destinataire. */
  @Public() @UseGuards(ThrottlerGuard) @HttpCode(200)
  @Post('document/accept')
  accept(@Body() body: unknown) {
    const b = parse(Decision.extend({ consent: z.literal(true, { message: 'Cochez « Bon pour accord » pour accepter le devis' }) }), body);
    return this.sales.publicDecide(b.token, true, { name: b.name, comment: b.comment ?? null });
  }

  @Public() @UseGuards(ThrottlerGuard) @HttpCode(200)
  @Post('document/refuse')
  refuse(@Body() body: unknown) {
    const b = parse(Decision, body);
    return this.sales.publicDecide(b.token, false, { name: b.name, comment: b.comment ?? null });
  }
}

