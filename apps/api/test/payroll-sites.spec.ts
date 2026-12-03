import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { createApp, resetDb, signup, uniqueEmail } from './helpers';

describe('Paie et utilisateur limité à un site', () => {
  let app: INestApplication;
  beforeAll(async () => { await resetDb(); app = await createApp(); });
  afterAll(async () => { await app.close(); });

  it("avec « voir les salaires », il lit toute la paie, employés des autres sites compris", async () => {
    const owner = await signup(app, { companyName: 'Distribution Bonon' });
    await owner.agent.post('/company/subscription/change').send({ planCode: 'premium', billingCycle: 'monthly' });
    const main = (await owner.agent.get('/company/context')).body.sites[0].id;
    const bonon = (await owner.agent.post('/company/sites').send({ name: 'Boutique Bonon' })).body.id;
    const a = (await owner.agent.post('/company/employees').send({ firstName: 'Awa', lastName: 'Siège', hireDate: '2025-01-15', baseSalary: 200_000, siteId: main })).body.id;
    const b = (await owner.agent.post('/company/employees').send({ firstName: 'Brice', lastName: 'Bonon', hireDate: '2025-01-15', baseSalary: 150_000, siteId: bonon })).body.id;
    const period = new Date().toISOString().slice(0, 7);
    const run = (await owner.agent.post('/company/payroll/runs').send({ period })).body;
    expect((await owner.agent.post(`/company/payroll/runs/${run.id}/validate`).send({})).status).toBe(200);

    const roles = (await owner.agent.get('/company/roles')).body;
    const inv = await owner.agent.post('/company/invitations').send({ email: uniqueEmail('drh'), roleIds: [roles.find((r: any) => r.key === 'payroll_manager').id], siteIds: [main] });
    const drh = request.agent(app.getHttpServer());
    await drh.post('/invitations/accept').send({ token: new URL(inv.body.inviteUrl).searchParams.get('token'), fullName: 'DRH Siège', password: 'MotDePasse123' });

    expect((await drh.get('/company/payroll/runs')).body).toHaveLength(1);
    const detail = await drh.get(`/company/payroll/runs/${run.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.payslips.map((p: any) => p.employeeId).sort()).toEqual([a, b].sort());
    expect(detail.body.payslips.every((p: any) => p.leave && p.cumuls)).toBe(true);
    expect((await drh.get('/company/payroll/payslips')).body).toHaveLength(2);
  });
});
